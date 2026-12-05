import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import vm from "node:vm";
import { stripTypeScript } from "./ts-strip.mjs";

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "target"
]);

const RESERVED_METHOD_WORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "function",
  "return",
  "throw",
  "try",
  "else",
  "do",
  "with",
  "new",
  "typeof",
  "delete",
  "await",
  "yield",
  "import",
  "export",
  "super"
]);

function stripAnsi(str) {
  if (typeof str !== "string" || !str.includes("\x1b")) return str;
  return stripVTControlCharacters(str);
}

function previewValue(val, maxLen = 56) {
  if (val === undefined || val === null) return "";
  const flat = String(val).replace(/\r?\n/g, "\\n").trim();
  return flat.length > maxLen ? flat.slice(0, maxLen - 1) + "…" : flat;
}

function pickPath(opts, fallback = undefined) {
  const o = opts || {};
  const val =
    o.path ??
    o.file ??
    o.filePath ??
    o.filename ??
    o.AbsolutePath ??
    o.TargetFile ??
    o.file_path ??
    o.dir ??
    o.directory ??
    o.DirectoryPath ??
    o.SearchDirectory ??
    o.SearchPath;
  if (typeof val === "string" && val.trim().length > 0) {
    return val;
  }
  return fallback;
}

function resolveTargetPath(
  rawPath,
  workspaceRoot,
  { allowOutsideWorkspace = false, mustStayInside = false } = {}
) {
  if (!rawPath || typeof rawPath !== "string") {
    throw new Error("File/directory path must be a non-empty string.");
  }
  const expanded = rawPath.startsWith("~/")
    ? path.join(os.homedir(), rawPath.slice(2))
    : rawPath;
  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(workspaceRoot, expanded);

  if (mustStayInside && !allowOutsideWorkspace) {
    const realRoot = safeRealpath(workspaceRoot);
    const realTargetParent = findExistingRealParent(resolved);
    const tmpRoot = safeRealpath(os.tmpdir());
    const insideWorkspace =
      realTargetParent === realRoot || realTargetParent.startsWith(realRoot + path.sep);
    const insideTmp =
      realTargetParent === tmpRoot || realTargetParent.startsWith(tmpRoot + path.sep);
    if (!insideWorkspace && !insideTmp) {
      throw new Error(
        `Path "${rawPath}" resolves outside workspace root "${workspaceRoot}". Set allowOutsideWorkspace=true via configure if intentional.`
      );
    }
  }

  return resolved;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function findExistingRealParent(targetPath) {
  let curr = path.resolve(targetPath);
  const suffixParts = [];
  while (!fs.existsSync(curr)) {
    const parent = path.dirname(curr);
    if (parent === curr) break;
    suffixParts.unshift(path.basename(curr));
    curr = parent;
  }
  const realBase = safeRealpath(curr);
  return suffixParts.length > 0 ? path.join(realBase, ...suffixParts) : realBase;
}

export function relDisplay(absPath, workspaceRoot) {
  const rel = path.relative(workspaceRoot, absPath);
  if (!rel || rel === "") return ".";
  return rel.startsWith("..") ? absPath : rel.replace(/\\/g, "/");
}

export function utf8SafeSlice(str, maxBytes) {
  const buf = Buffer.from(String(str), "utf8");
  if (buf.length <= maxBytes) {
    return { text: String(str), truncated: false, totalBytes: buf.length };
  }
  let end = Math.max(0, maxBytes);
  // Walk back over UTF-8 continuation bytes (10xxxxxx) so `end` lands on a clean codepoint boundary
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return {
    text: buf.subarray(0, end).toString("utf8"),
    truncated: true,
    totalBytes: buf.length
  };
}

/**
 * Slices UTF-8 text preserving BOTH head context and tail error stack traces (middle elision),
 * without ever splitting multi-byte UTF-8 characters on either side of the cut.
 */
export function utf8HeadTailSlice(str, maxBytes, headRatio = 0.35) {
  const s = String(str);
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) {
    return { text: s, truncated: false, totalBytes: buf.length, omittedBytes: 0 };
  }
  if (maxBytes < 256) {
    const headOnly = utf8SafeSlice(s, maxBytes);
    return { ...headOnly, omittedBytes: Math.max(0, buf.length - Buffer.byteLength(headOnly.text, "utf8")) };
  }

  const approxOmitted = Math.max(1, buf.length - maxBytes);
  const markerTemplate = `\n...[elided ~${approxOmitted} bytes; filter/slice in JS for exact fields]...\n`;
  const markerBytes = Buffer.byteLength(markerTemplate, "utf8");
  const usable = Math.max(128, maxBytes - markerBytes);
  let headEnd = Math.max(48, Math.floor(usable * headRatio));
  while (headEnd > 0 && (buf[headEnd] & 0xc0) === 0x80) {
    headEnd--;
  }

  const tailBudget = Math.max(48, usable - headEnd);
  let tailStart = Math.max(headEnd, buf.length - tailBudget);
  while (tailStart < buf.length && (buf[tailStart] & 0xc0) === 0x80) {
    tailStart++;
  }

  const omittedBytes = Math.max(0, tailStart - headEnd);
  const marker = `\n...[elided ${omittedBytes} bytes; filter/slice in JS]...\n`;
  const text = buf.subarray(0, headEnd).toString("utf8") + marker + buf.subarray(tailStart).toString("utf8");
  return {
    text,
    truncated: true,
    totalBytes: buf.length,
    omittedBytes
  };
}

function globToRegExp(globPattern) {
  let pat = globPattern.replace(/\\/g, "/");
  let re = "^";
  let i = 0;
  while (i < pat.length) {
    const ch = pat[i];
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i++;
    } else if (ch === "{") {
      const close = pat.indexOf("}", i + 1);
      if (close !== -1) {
        const opts = pat
          .slice(i + 1, close)
          .split(",")
          .map((s) => s.replace(/[.+^$()|[\]\\]/g, "\\$&"));
        re += `(?:${opts.join("|")})`;
        i = close + 1;
      } else {
        re += "\\{";
        i++;
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      re += "\\" + ch;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += "$";
  return new RegExp(re);
}

async function writeAtomic(absPath, strContent, mode) {
  const dir = path.dirname(absPath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpName = `.cm-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    await fsp.writeFile(tmpPath, strContent, { encoding: "utf8", mode });
    await fsp.rename(tmpPath, absPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) await fsp.unlink(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function buildCompactUnifiedDiff(relPath, beforeText, afterText, contextLines = 2) {
  const a = beforeText === null ? [] : beforeText.split(/\r?\n/);
  const b = afterText === null ? [] : afterText.split(/\r?\n/);
  const header = [
    `--- ${beforeText === null ? "/dev/null" : "a/" + relPath}`,
    `+++ ${afterText === null ? "/dev/null" : "b/" + relPath}`
  ];

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  if (start === a.length && start === b.length) return null;

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const ctxStart = Math.max(0, start - contextLines);
  const ctxEndA = Math.min(a.length - 1, endA + contextLines);
  const ctxEndB = Math.min(b.length - 1, endB + contextLines);

  const hunkLines = [];
  for (let i = ctxStart; i < start; i++) hunkLines.push(` ${a[i]}`);
  for (let i = start; i <= endA; i++) hunkLines.push(`-${a[i]}`);
  for (let i = start; i <= endB; i++) hunkLines.push(`+${b[i]}`);
  for (let i = endA + 1; i <= ctxEndA; i++) hunkLines.push(` ${a[i]}`);

  const countA = Math.max(0, ctxEndA - ctxStart + 1);
  const countB = Math.max(0, ctxEndB - ctxStart + 1);
  const cappedHunk =
    hunkLines.length > 80
      ? [...hunkLines.slice(0, 80), ` ... (+${hunkLines.length - 80} diff lines)`]
      : hunkLines;

  return [...header, `@@ -${ctxStart + 1},${countA} +${ctxStart + 1},${countB} @@`, ...cappedHunk].join(
    "\n"
  );
}

function stripCommonIndent(lines) {
  let minIndent = Infinity;
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = /^[ \t]*/.exec(l);
    if (m && m[0].length < minIndent) minIndent = m[0].length;
  }
  if (!Number.isFinite(minIndent) || minIndent === 0) return { minIndent: 0, stripped: lines };
  return {
    minIndent,
    stripped: lines.map((l) => (l.trim() ? l.slice(minIndent) : ""))
  };
}

function findNearMissLines(sourceLines, needle) {
  const firstNonEmpty = needle
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstNonEmpty) return "";

  const tokens = firstNonEmpty
    .split(/[^A-Za-z0-9_$А-Яа-яЁё]+/)
    .filter((t) => t.length >= 3)
    .slice(0, 6);
  if (tokens.length === 0) return "";

  const scored = [];
  for (let i = 0; i < sourceLines.length; i++) {
    const line = sourceLines[i];
    let hits = 0;
    for (const tok of tokens) {
      if (line.includes(tok)) hits++;
    }
    if (hits > 0) {
      scored.push({ idx: i, hits });
    }
  }
  scored.sort((a, b) => b.hits - a.hits || a.idx - b.idx);
  if (scored.length === 0) return "";

  const bestIdx = scored[0].idx;
  const from = Math.max(0, bestIdx - 1);
  const to = Math.min(sourceLines.length - 1, bestIdx + 3);
  const snippet = [];
  for (let i = from; i <= to; i++) {
    snippet.push(`  L${i + 1}: ${sourceLines[i].slice(0, 140)}`);
  }
  return `\nClosest match in file:\n${snippet.join("\n")}`;
}

/**
 * Computes net `{` minus `}` delta on a single source line while ignoring comments and string literals.
 */
function countLineBraces(line, state) {
  let delta = 0;
  let opened = false;
  const n = line.length;
  let i = 0;
  while (i < n) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (state.quote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === state.quote) {
        state.quote = null;
      }
      i++;
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      state.quote = ch;
      i++;
      continue;
    }
    if (ch === "{") {
      delta++;
      opened = true;
    } else if (ch === "}") {
      delta--;
    }
    i++;
  }
  return { delta, opened };
}

function computeBraceSymbolEndLine(lines, startIdx) {
  const scanState = { inBlockComment: false, quote: null };
  let depth = 0;
  let sawOpen = false;
  const limit = Math.min(lines.length, startIdx + 2000);
  for (let i = startIdx; i < limit; i++) {
    const { delta, opened } = countLineBraces(lines[i], scanState);
    if (opened) sawOpen = true;
    depth += delta;
    if (sawOpen && depth <= 0) {
      return i + 1;
    }
    if (!sawOpen && lines[i].includes(";")) {
      return i + 1;
    }
  }
  return Math.min(lines.length, startIdx + 1);
}

function parseDiagnosticsFromOutput(combinedText) {
  const lines = combinedText.split(/\r?\n/);
  const diagnostics = [];
  const seen = new Set();

  const pushDiag = (entry) => {
    const key = `${entry.file || ""}:${entry.line || 0}:${entry.message}`;
    if (seen.has(key) || diagnostics.length >= 20) return;
    seen.add(key);
    diagnostics.push(entry);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // TypeScript / GCC / Rust / Go / ESLint: path/file.ts(12,4): error TS... OR path/file.ts:12:4: error: ...
    const parenMatch = /^([^\s:(]+\.[A-Za-z0-9]+)\((\d+),(\d+)\):\s*(.+)$/.exec(line);
    if (parenMatch) {
      pushDiag({
        file: parenMatch[1],
        line: Number(parenMatch[2]),
        col: Number(parenMatch[3]),
        message: parenMatch[4].slice(0, 200)
      });
      continue;
    }

    const colonMatch = /^([^\s:]+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?:\s*(?:error|warning|ERR|FAIL)?[:\s]*(.+)$/i.exec(
      line
    );
    if (colonMatch && !line.startsWith("http://") && !line.startsWith("https://")) {
      pushDiag({
        file: colonMatch[1],
        line: Number(colonMatch[2]),
        ...(colonMatch[3] ? { col: Number(colonMatch[3]) } : {}),
        message: colonMatch[4].slice(0, 200)
      });
      continue;
    }

    // Vitest / Jest / Pytest FAIL header
    const failSuite = /^(?:FAIL|FAILED|ERROR)\s+(.+)$/.exec(line);
    if (failSuite) {
      pushDiag({ message: line.slice(0, 200) });
      continue;
    }

    // JS/Python runtime error headline
    if (/^(?:AssertionError|TypeError|ReferenceError|SyntaxError|Error|E\s+AssertionError)[:\s]/.test(line)) {
      pushDiag({ message: line.slice(0, 200) });
    }
  }

  return diagnostics;
}

function detectDefaultCheckCommand(workspaceRoot) {
  const pkgPath = path.join(workspaceRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg?.scripts?.test && !pkg.scripts.test.includes("no test specified")) {
        return "npm test";
      }
      if (pkg?.scripts?.typecheck) return "npm run typecheck";
      if (pkg?.scripts?.check) return "npm run check";
      if (pkg?.scripts?.build) return "npm run build";
    } catch {
      // ignore invalid package.json
    }
  }
  if (fs.existsSync(path.join(workspaceRoot, "Cargo.toml"))) return "cargo check";
  if (fs.existsSync(path.join(workspaceRoot, "go.mod"))) return "go test ./...";
  if (
    fs.existsSync(path.join(workspaceRoot, "pyproject.toml")) ||
    fs.existsSync(path.join(workspaceRoot, "pytest.ini"))
  ) {
    return "pytest -q";
  }
  return null;
}

export class TransactionJournal {
  constructor({ workspaceRoot, dryRun = false }) {
    this.workspaceRoot = workspaceRoot;
    this.dryRun = Boolean(dryRun);
    this.snapshots = new Map(); // absPath -> { existed, buffer, text, mode }
    this.overlay = new Map(); // absPath -> string | null
    this.writtenBuffers = new Map(); // absPath -> Buffer last written by this journal
    this.aborted = false;
  }

  async captureBeforeWrite(absPath) {
    if (this.snapshots.has(absPath)) return;
    try {
      const st = await fsp.stat(absPath);
      const buf = await fsp.readFile(absPath);
      this.snapshots.set(absPath, {
        existed: true,
        buffer: buf,
        text: buf.toString("utf8"),
        mode: st.mode
      });
    } catch (err) {
      if (err && err.code === "ENOENT") {
        this.snapshots.set(absPath, {
          existed: false,
          buffer: null,
          text: null,
          mode: undefined
        });
        return;
      }
      throw err;
    }
  }

  hasVirtualFile(absPath) {
    return this.dryRun && this.overlay.has(absPath) && this.overlay.get(absPath) !== null;
  }

  async readUtf8(absPath) {
    if (this.dryRun && this.overlay.has(absPath)) {
      const val = this.overlay.get(absPath);
      if (val === null) {
        const err = new Error(`ENOENT: no such file or directory, open '${absPath}'`);
        err.code = "ENOENT";
        throw err;
      }
      return val;
    }
    return await fsp.readFile(absPath, "utf8");
  }

  async writeUtf8(absPath, strContent) {
    if (this.aborted) {
      throw new Error("Transaction aborted; write rejected.");
    }
    await this.captureBeforeWrite(absPath);
    if (this.aborted) {
      throw new Error("Transaction aborted; write rejected.");
    }
    this.overlay.set(absPath, strContent);
    if (this.dryRun) {
      return;
    }
    const snap = this.snapshots.get(absPath);
    const buf = Buffer.from(strContent, "utf8");
    await writeAtomic(absPath, buf, snap?.mode);
    this.writtenBuffers.set(absPath, buf);
  }

  async rollback() {
    if (this.dryRun || this.writtenBuffers.size === 0) return [];
    const rolledBack = [];
    const entries = [...this.writtenBuffers.entries()].reverse();
    for (const [absPath, writtenBuf] of entries) {
      const snap = this.snapshots.get(absPath);
      if (!snap) continue;
      try {
        if (fs.existsSync(absPath)) {
          const currentBuf = await fsp.readFile(absPath);
          if (!currentBuf.equals(writtenBuf)) {
            rolledBack.push(`[conflict: ${relDisplay(absPath, this.workspaceRoot)}]`);
            continue;
          }
        }
        if (snap.existed && snap.buffer !== null) {
          await writeAtomic(absPath, snap.buffer, snap.mode);
        } else if (!snap.existed && fs.existsSync(absPath)) {
          await fsp.unlink(absPath);
        }
        rolledBack.push(relDisplay(absPath, this.workspaceRoot));
      } catch {
        // best-effort rollback
      }
    }
    return rolledBack;
  }

  buildDiffPreview() {
    const diffs = [];
    for (const [absPath, snap] of this.snapshots.entries()) {
      const afterText = this.overlay.has(absPath) ? this.overlay.get(absPath) : snap.text;
      const rel = relDisplay(absPath, this.workspaceRoot);
      const patch = buildCompactUnifiedDiff(rel, snap.text, afterText);
      if (patch) diffs.push(patch);
    }
    return diffs;
  }
}

function attachReadCompatibilityGetters(obj, absPath) {
  if (obj && typeof obj === "object") {
    if ("content" in obj && !("text" in obj)) {
      Object.defineProperty(obj, "text", {
        get() {
          return this.content;
        },
        enumerable: false,
        configurable: true
      });
    }
    if (absPath && !("absolutePath" in obj)) {
      Object.defineProperty(obj, "absolutePath", {
        value: absPath,
        enumerable: false,
        configurable: true
      });
    }
  }
  return obj;
}

export function createBuiltinTools({
  workspaceRoot,
  allowOutsideWorkspace = false,
  dryRun = false,
  fileCache = null,
  onTrace,
  onProgress
}) {
  const journal = new TransactionJournal({ workspaceRoot, dryRun });

  const activity = {
    readFiles: new Set(),
    writtenFiles: new Set(),
    editedFiles: new Set(),
    searches: [],
    commands: [],
    mcpCalls: [],
    fuzzyMatches: 0,
    cacheHits: 0,
    sandboxBytes: 0
  };

  const emitTrace = (label, fields) => {
    if (typeof onTrace === "function") {
      const pairs = Object.entries(fields)
        .filter(([, v]) => v !== undefined && v !== null && v !== "")
        .map(([k, v]) => `${k}=${previewValue(v)}`)
        .join(", ");
      onTrace(`${label}${pairs ? ` [${pairs}]` : ""}`);
    }
  };

  const notifyProgress = (message) => {
    if (typeof onProgress === "function" && message) {
      onProgress(message);
    }
  };

  async function read(input) {
    const opts = typeof input === "string" ? { path: input } : input || {};
    const rawPath = pickPath(opts);
    const absPath = resolveTargetPath(rawPath, workspaceRoot, { allowOutsideWorkspace });
    const rel = relDisplay(absPath, workspaceRoot);
    const startLine = opts.startLine ?? opts.StartLine ?? opts.offset;
    const endLine =
      opts.endLine ??
      opts.EndLine ??
      (typeof startLine === "number" && typeof opts.limit === "number"
        ? startLine + opts.limit - 1
        : undefined);
    const withLineNumbers = Boolean(opts.withLineNumbers ?? opts.numbers ?? false);
    const ifModified = Boolean(opts.ifModified ?? opts.cache ?? false);

    emitTrace("read", { path: rel, startLine, endLine });
    notifyProgress(`read ${rel}`);
    activity.readFiles.add(rel);

    let cachedRaw = null;
    if (fileCache && !journal.hasVirtualFile(absPath)) {
      try {
        const st = await fsp.stat(absPath);
        const prev = fileCache.get(absPath);
        if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
          activity.cacheHits++;
          if (ifModified) {
            return attachReadCompatibilityGetters(
              {
                path: rel,
                unchanged: true,
                totalLines: prev.totalLines,
                sliced: false,
                truncated: false
              },
              absPath
            );
          }
          if (typeof prev.raw === "string") {
            cachedRaw = prev.raw;
          }
        }
      } catch {
        // proceed to full read
      }
    }

    const raw = cachedRaw !== null ? cachedRaw : await journal.readUtf8(absPath);
    const allLines = raw.split(/\r?\n/);
    const totalLines = allLines.length;

    if (cachedRaw === null && fileCache && !journal.hasVirtualFile(absPath)) {
      try {
        const st = await fsp.stat(absPath);
        fileCache.set(absPath, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          totalLines,
          raw: raw.length <= 262_144 ? raw : undefined
        });
      } catch {
        // ignore stat errors
      }
    }

    let s = 1;
    let e = totalLines;
    let sliced = false;
    if (typeof startLine === "number" || typeof endLine === "number") {
      s = Math.max(1, Number(startLine || 1));
      e = Math.min(totalLines, Number(endLine || totalLines));
      sliced = true;
    }

    const selectedLines = sliced ? allLines.slice(s - 1, e) : allLines;
    let content = withLineNumbers
      ? selectedLines.map((line, idx) => `${s + idx}: ${line}`).join("\n")
      : selectedLines.join("\n");

    const maxChars = 512_000;
    let truncated = false;
    if (content.length > maxChars) {
      content = content.slice(0, maxChars);
      truncated = true;
    }

    activity.sandboxBytes += Buffer.byteLength(sliced ? content : raw, "utf8");

    const out = {
      path: rel,
      content,
      totalLines,
      ...(sliced ? { startLine: s, endLine: e } : {}),
      sliced,
      truncated
    };
    return attachReadCompatibilityGetters(out, absPath);
  }

  async function readMany(input) {
    const pathsArr = Array.isArray(input)
      ? input
      : Array.isArray(input?.paths)
        ? input.paths
        : [];
    const sharedOpts = !Array.isArray(input) && input && typeof input === "object" ? input : {};
    const concurrency = 16;
    const results = new Array(pathsArr.length);

    for (let i = 0; i < pathsArr.length; i += concurrency) {
      const batch = pathsArr.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (item, idx) => {
          const itemOpts =
            typeof item === "string"
              ? { ...sharedOpts, path: item }
              : { ...sharedOpts, ...(item || {}) };
          try {
            results[i + idx] = await read(itemOpts);
          } catch (err) {
            results[i + idx] = {
              path: String(itemOpts.path || ""),
              error: err?.message || String(err)
            };
          }
        })
      );
    }

    return {
      files: results,
      count: results.length
    };
  }

  async function outline(input) {
    const opts = typeof input === "string" ? { path: input } : input || {};
    const rawPath = pickPath(opts);
    const kindFilter = typeof opts.kind === "string" ? opts.kind.toLowerCase() : null;
    const absPath = resolveTargetPath(rawPath, workspaceRoot, { allowOutsideWorkspace });
    const rel = relDisplay(absPath, workspaceRoot);

    emitTrace("outline", { path: rel });
    notifyProgress(`outline ${rel}`);
    activity.readFiles.add(rel);

    const raw = await journal.readUtf8(absPath);
    activity.sandboxBytes += Buffer.byteLength(raw, "utf8");
    const lines = raw.split(/\r?\n/);
    const ext = path.extname(absPath).toLowerCase();
    const symbols = [];

    if (ext === ".py") {
      const pyPatterns = [
        { kind: "class", re: /^([ \t]*)class\s+([A-Za-z_]\w*)/ },
        { kind: "function", re: /^([ \t]*)(?:async\s+)?def\s+([A-Za-z_]\w*)/ }
      ];
      const rawSyms = [];
      let currentClass = null;
      let currentClassIndent = -1;
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const indent = /^[ \t]*/.exec(line)?.[0]?.length ?? 0;
        if (currentClass && indent <= currentClassIndent) {
          currentClass = null;
          currentClassIndent = -1;
        }
        for (const p of pyPatterns) {
          const m = p.re.exec(line);
          if (m) {
            const symKind = p.kind === "function" && currentClass && indent > currentClassIndent ? "method" : p.kind;
            const sym = {
              kind: symKind,
              name: m[2].trim(),
              ...(symKind === "method" && currentClass ? { container: currentClass } : {}),
              line: idx + 1,
              _indent: indent,
              signature: trimmed.replace(/:$/, "").slice(0, 140)
            };
            if (p.kind === "class") {
              currentClass = sym.name;
              currentClassIndent = indent;
            }
            rawSyms.push(sym);
            break;
          }
        }
        if (rawSyms.length >= 400) break;
      }
      for (let sIdx = 0; sIdx < rawSyms.length; sIdx++) {
        const s = rawSyms[sIdx];
        let endLine = lines.length;
        for (let k = s.line; k < lines.length; k++) {
          const l = lines[k];
          const tr = l.trim();
          if (!tr || tr.startsWith("#")) continue;
          const ind = /^[ \t]*/.exec(l)?.[0]?.length ?? 0;
          if (ind <= s._indent) {
            endLine = k;
            break;
          }
        }
        while (endLine > s.line && !lines[endLine - 1].trim()) endLine--;
        const { _indent, ...clean } = s;
        symbols.push({ ...clean, endLine });
      }
    } else if (ext === ".md" || ext === ".mdx") {
      const rawHeadings = [];
      for (let idx = 0; idx < lines.length; idx++) {
        const m = /^(#{1,4})\s+(.+)$/.exec(lines[idx]);
        if (m) {
          rawHeadings.push({
            kind: "heading",
            name: m[2].trim(),
            line: idx + 1,
            _level: m[1].length,
            signature: lines[idx].trim().slice(0, 140)
          });
        }
      }
      for (let i = 0; i < rawHeadings.length; i++) {
        const h = rawHeadings[i];
        let endLine = lines.length;
        for (let k = i + 1; k < rawHeadings.length; k++) {
          if (rawHeadings[k]._level <= h._level) {
            endLine = rawHeadings[k].line - 1;
            break;
          }
        }
        const { _level, ...clean } = h;
        symbols.push({ ...clean, endLine });
      }
    } else if (ext === ".go" || ext === ".rs") {
      const patterns =
        ext === ".go"
          ? [
              { kind: "type", re: /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, nameIdx: 1 },
              { kind: "func", re: /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)/, nameIdx: 1 }
            ]
          : [
              { kind: "struct", re: /^[ \t]*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/, nameIdx: 1 },
              { kind: "fn", re: /^[ \t]*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, nameIdx: 1 }
            ];
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const tr = line.trim();
        if (!tr || tr.startsWith("//")) continue;
        for (const p of patterns) {
          const m = p.re.exec(line);
          if (m) {
            symbols.push({
              kind: p.kind,
              name: m[p.nameIdx].trim(),
              line: idx + 1,
              endLine: computeBraceSymbolEndLine(lines, idx),
              signature: tr.replace(/\s*\{$/, "").slice(0, 140)
            });
            break;
          }
        }
        if (symbols.length >= 400) break;
      }
    } else {
      // JS / TS / JSX / TSX / C-like brace languages with class-method & arrow-function support
      const topPatterns = [
        { kind: "class", re: /^[ \t]*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
        { kind: "interface", re: /^[ \t]*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/ },
        { kind: "enum", re: /^[ \t]*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/ },
        { kind: "type", re: /^[ \t]*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/ },
        { kind: "function", re: /^[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/ },
        {
          kind: "function",
          re: /^[ \t]*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/
        },
        { kind: "const", re: /^[ \t]*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)/ }
      ];
      const methodRe =
        /^[ \t]+(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*(\*?[A-Za-z_$#][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::[^{;]+)?\{/;

      const braceState = { inBlockComment: false, quote: null };
      let braceDepth = 0;
      const activeClasses = []; // { name, depthAtEntry }

      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const tr = line.trim();
        const depthBefore = braceDepth;

        if (tr && !tr.startsWith("//") && !braceState.inBlockComment && !braceState.quote) {
          let matched = false;
          for (const p of topPatterns) {
            const m = p.re.exec(line);
            if (m) {
              const name = m[1].trim();
              const endLine = computeBraceSymbolEndLine(lines, idx);
              symbols.push({
                kind: p.kind,
                name,
                line: idx + 1,
                endLine,
                signature: tr.replace(/\s*\{$/, "").slice(0, 140)
              });
              if (p.kind === "class") {
                activeClasses.push({ name, depthAtEntry: depthBefore });
              }
              matched = true;
              break;
            }
          }

          if (!matched && activeClasses.length > 0) {
            const currentCls = activeClasses[activeClasses.length - 1];
            if (depthBefore === currentCls.depthAtEntry + 1) {
              const mm = methodRe.exec(line);
              if (mm) {
                const rawMethodName = mm[1].replace(/^\*/, "").trim();
                if (!RESERVED_METHOD_WORDS.has(rawMethodName)) {
                  symbols.push({
                    kind: "method",
                    name: rawMethodName,
                    container: currentCls.name,
                    line: idx + 1,
                    endLine: computeBraceSymbolEndLine(lines, idx),
                    signature: tr.replace(/\s*\{$/, "").slice(0, 140)
                  });
                }
              }
            }
          }
        }

        const { delta } = countLineBraces(line, braceState);
        braceDepth = Math.max(0, braceDepth + delta);
        while (
          activeClasses.length > 0 &&
          braceDepth <= activeClasses[activeClasses.length - 1].depthAtEntry
        ) {
          activeClasses.pop();
        }
        if (symbols.length >= 400) break;
      }
    }

    const finalSymbols = kindFilter
      ? symbols.filter((s) => s.kind.toLowerCase() === kindFilter)
      : symbols;

    return {
      path: rel,
      totalLines: lines.length,
      count: finalSymbols.length,
      symbols: finalSymbols
    };
  }

  async function readSymbol(input, symbolArg, extraOpts) {
    const opts =
      typeof input === "string"
        ? { ...(extraOpts || {}), path: input, symbol: symbolArg }
        : input || {};
    const rawPath = pickPath(opts);
    const querySymbol = String(opts.symbol ?? opts.name ?? symbolArg ?? "").trim();
    if (!querySymbol) {
      throw new Error("readSymbol requires a non-empty `symbol` name (e.g. readSymbol('src/a.ts', 'MyClass.myMethod')).");
    }

    const contextLines = Math.min(30, Math.max(0, Number(opts.contextLines ?? 1)));
    const withLineNumbers = opts.withLineNumbers ?? true;
    const map = await outline({ path: rawPath });

    const qualified = (s) => (s.container ? `${s.container}.${s.name}` : s.name);
    const qLower = querySymbol.toLowerCase();

    const target =
      map.symbols.find((s) => qualified(s) === querySymbol) ||
      map.symbols.find((s) => s.name === querySymbol) ||
      map.symbols.find((s) => qualified(s).toLowerCase() === qLower) ||
      map.symbols.find((s) => s.name.toLowerCase() === qLower) ||
      map.symbols.find((s) => qualified(s).toLowerCase().includes(qLower));

    if (!target) {
      const available = map.symbols
        .slice(0, 20)
        .map((s) => `${qualified(s)} (L${s.line})`)
        .join(", ");
      throw new Error(
        `Symbol "${querySymbol}" not found in "${map.path}". Available symbols: ${
          available || "(none detected)"
        }`
      );
    }

    const startLine = Math.max(1, target.line - contextLines);
    const endLine = Math.min(map.totalLines, (target.endLine || target.line + 25) + contextLines);
    const slice = await read({
      path: rawPath,
      startLine,
      endLine,
      withLineNumbers
    });

    const res = {
      path: map.path,
      symbol: qualified(target),
      kind: target.kind,
      startLine,
      endLine,
      totalLines: map.totalLines,
      content: slice.content
    };
    return attachReadCompatibilityGetters(res, slice.absolutePath);
  }

  async function write(input) {
    const opts = input || {};
    const rawPath = pickPath(opts);
    const content = opts.content ?? opts.CodeContent ?? "";
    const overwrite = opts.overwrite ?? opts.Overwrite ?? true;
    const absPath = resolveTargetPath(rawPath, workspaceRoot, {
      allowOutsideWorkspace,
      mustStayInside: true
    });
    const rel = relDisplay(absPath, workspaceRoot);

    emitTrace("write", {
      path: rel,
      content: String(content).slice(0, 44)
    });
    notifyProgress(`${dryRun ? "[dryRun] " : ""}write ${rel}`);

    const existsNow = journal.hasVirtualFile(absPath) || fs.existsSync(absPath);
    if (!overwrite && existsNow) {
      throw new Error(`Target file "${rel}" already exists and overwrite=false.`);
    }

    const strContent = String(content);
    await journal.writeUtf8(absPath, strContent);
    activity.writtenFiles.add(rel);
    if (fileCache) fileCache.delete(absPath);

    return {
      path: rel,
      bytesWritten: Buffer.byteLength(strContent, "utf8"),
      dryRun
    };
  }

  function applySingleReplacement(sourceText, oldStr, newStr, replaceAll, fileLabel) {
    if (typeof oldStr !== "string" || oldStr.length === 0) {
      throw new Error(`oldString must be a non-empty string when editing "${fileLabel}".`);
    }
    const usesCrlf = sourceText.includes("\r\n");
    const eol = usesCrlf ? "\r\n" : "\n";
    let needle = oldStr;
    let replacement = String(newStr ?? "");

    if (!sourceText.includes(needle) && usesCrlf && !needle.includes("\r\n")) {
      const crlfNeedle = needle.replace(/\n/g, "\r\n");
      if (sourceText.includes(crlfNeedle)) {
        needle = crlfNeedle;
        replacement = replacement.replace(/\r?\n/g, "\r\n");
      }
    }

    // Pass 1: Exact substring match
    const exactParts = sourceText.split(needle);
    const exactOccurrences = exactParts.length - 1;
    if (exactOccurrences === 1 || (exactOccurrences > 1 && replaceAll)) {
      const updated = replaceAll
        ? exactParts.join(replacement)
        : exactParts[0] + replacement + exactParts.slice(1).join(needle);
      return { updated, replacements: replaceAll ? exactOccurrences : 1, matchMode: "exact" };
    }
    if (exactOccurrences > 1 && !replaceAll) {
      throw new Error(
        `oldString matched ${exactOccurrences} locations in "${fileLabel}". Provide more surrounding context or pass replaceAll: true.`
      );
    }

    // Pass 2 & 3: Line-based fuzzy fallback
    const srcLines = sourceText.split(/\r?\n/);
    const needleLines = oldStr.split(/\r?\n/);
    const replLines = replacement.split(/\r?\n/);

    if (needleLines.length >= 1 && needleLines.some((l) => l.trim().length > 0)) {
      const trimmedNeedle = needleLines.map((l) => l.trimEnd());
      const trailingMatches = [];
      for (let i = 0; i <= srcLines.length - needleLines.length; i++) {
        let ok = true;
        for (let k = 0; k < needleLines.length; k++) {
          if (srcLines[i + k].trimEnd() !== trimmedNeedle[k]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          trailingMatches.push(i);
          i += Math.max(0, needleLines.length - 1);
        }
      }

      if (trailingMatches.length === 1 || (trailingMatches.length > 1 && replaceAll)) {
        const nextLines = [...srcLines];
        for (let mIdx = trailingMatches.length - 1; mIdx >= 0; mIdx--) {
          const start = trailingMatches[mIdx];
          nextLines.splice(start, needleLines.length, ...replLines);
          if (!replaceAll) break;
        }
        activity.fuzzyMatches++;
        return {
          updated: nextLines.join(eol),
          replacements: replaceAll ? trailingMatches.length : 1,
          matchMode: "trimmed"
        };
      }

      const nonWsLen = oldStr.replace(/\s+/g, "").length;
      if (needleLines.length >= 2 || nonWsLen >= 18) {
        const { stripped: strippedNeedle } = stripCommonIndent(
          needleLines.map((l) => l.trimEnd())
        );
        const { stripped: strippedRepl } = stripCommonIndent(replLines);
        const indentMatches = [];

        for (let i = 0; i <= srcLines.length - needleLines.length; i++) {
          const windowLines = srcLines
            .slice(i, i + needleLines.length)
            .map((l) => l.trimEnd());
          const { minIndent: winIndent, stripped: strippedWin } = stripCommonIndent(windowLines);
          let ok = true;
          for (let k = 0; k < strippedNeedle.length; k++) {
            if (strippedWin[k] !== strippedNeedle[k]) {
              ok = false;
              break;
            }
          }
          if (ok) {
            const firstContentLine = srcLines.slice(i, i + needleLines.length).find((l) => l.trim());
            const indentPrefix = firstContentLine
              ? (/^[ \t]*/.exec(firstContentLine)?.[0] ?? "").slice(0, winIndent)
              : "";
            indentMatches.push({ start: i, indentPrefix });
          }
        }

        if (indentMatches.length === 1 || (indentMatches.length > 1 && replaceAll)) {
          const nextLines = [...srcLines];
          for (let mIdx = indentMatches.length - 1; mIdx >= 0; mIdx--) {
            const { start, indentPrefix } = indentMatches[mIdx];
            const reindented = strippedRepl.map((l) => (l.trim() ? indentPrefix + l : ""));
            nextLines.splice(start, needleLines.length, ...reindented);
            if (!replaceAll) break;
          }
          activity.fuzzyMatches++;
          return {
            updated: nextLines.join(eol),
            replacements: replaceAll ? indentMatches.length : 1,
            matchMode: "indent-fuzzy"
          };
        }

        if (indentMatches.length > 1 && !replaceAll) {
          const locs = indentMatches.slice(0, 5).map((m) => `L${m.start + 1}`).join(", ");
          throw new Error(
            `oldString matched ${indentMatches.length} locations (${locs}) in "${fileLabel}". Add surrounding context or pass replaceAll: true.`
          );
        }
      }
    }

    const hint = findNearMissLines(srcLines, oldStr);
    throw new Error(
      `oldString not found in "${fileLabel}". Read the target lines or adjust oldString.${hint}`
    );
  }

  function normalizeEditChunk(ch) {
    const item = ch || {};
    const oldString =
      item.oldString ?? item.TargetContent ?? item.old_string ?? item.target ?? item.old ?? item.find ?? item.oldText;
    const newString =
      item.newString ?? item.ReplacementContent ?? item.new_string ?? item.replacement ?? item.new ?? item.replace ?? item.newText;
    if (newString === undefined) {
      throw new Error(
        "Edit requires `newString` (or `replacement` / `new`). Pass '' explicitly to delete text."
      );
    }
    const replaceAll = Boolean(item.replaceAll ?? item.AllowMultiple ?? item.replace_all ?? false);
    return { oldString, newString, replaceAll };
  }

  async function edit(input) {
    const opts = input || {};
    const rawPath = pickPath(opts);
    const { oldString, newString, replaceAll } = normalizeEditChunk(opts);

    const absPath = resolveTargetPath(rawPath, workspaceRoot, {
      allowOutsideWorkspace,
      mustStayInside: true
    });
    const label = relDisplay(absPath, workspaceRoot);

    emitTrace("edit", { path: label, oldString });
    notifyProgress(`${dryRun ? "[dryRun] " : ""}edit ${label}`);

    const original = await journal.readUtf8(absPath);
    const { updated, replacements, matchMode } = applySingleReplacement(
      original,
      oldString,
      newString,
      replaceAll,
      label
    );

    await journal.writeUtf8(absPath, updated);
    activity.editedFiles.add(label);
    if (fileCache) fileCache.delete(absPath);

    return {
      path: label,
      replacements,
      matchMode,
      dryRun
    };
  }

  async function multiEdit(input) {
    const opts = input || {};
    const rawPath = pickPath(opts);
    const chunks = opts.edits ?? opts.ReplacementChunks ?? [];
    if (!Array.isArray(chunks) || chunks.length === 0) {
      throw new Error("multiEdit requires a non-empty `edits` array.");
    }

    const absPath = resolveTargetPath(rawPath, workspaceRoot, {
      allowOutsideWorkspace,
      mustStayInside: true
    });
    const label = relDisplay(absPath, workspaceRoot);

    emitTrace("multiEdit", { path: label, chunks: chunks.length });
    notifyProgress(`${dryRun ? "[dryRun] " : ""}multiEdit ${label} (${chunks.length} chunks)`);

    let working = await journal.readUtf8(absPath);
    let totalReplacements = 0;

    for (let idx = 0; idx < chunks.length; idx++) {
      const { oldString, newString, replaceAll } = normalizeEditChunk(chunks[idx]);
      const res = applySingleReplacement(
        working,
        oldString,
        newString,
        replaceAll,
        `${label} (chunk #${idx + 1})`
      );
      working = res.updated;
      totalReplacements += res.replacements;
    }

    await journal.writeUtf8(absPath, working);
    activity.editedFiles.add(label);
    if (fileCache) fileCache.delete(absPath);

    return {
      path: label,
      replacements: totalReplacements,
      dryRun
    };
  }

  /**
   * Declarative multi-file atomic editor: groups edits by target file, applies all chunks
   * sequentially per file, and commits atomically with a compact summary digest.
   */
  async function batchEdit(input) {
    const list = Array.isArray(input)
      ? input
      : Array.isArray(input?.edits)
        ? input.edits
        : [];
    if (list.length === 0) {
      throw new Error("batchEdit requires a non-empty array of `{ path, oldString, newString, replaceAll? }` edits.");
    }

    const byFile = new Map();
    for (let i = 0; i < list.length; i++) {
      const item = list[i] || {};
      const rawPath = pickPath(item);
      const absPath = resolveTargetPath(rawPath, workspaceRoot, {
        allowOutsideWorkspace,
        mustStayInside: true
      });
      if (!byFile.has(absPath)) byFile.set(absPath, []);
      if (Array.isArray(item.edits)) {
        byFile.get(absPath).push(...item.edits);
      } else {
        byFile.get(absPath).push(item);
      }
    }

    emitTrace("batchEdit", { files: byFile.size, edits: list.length });
    notifyProgress(`${dryRun ? "[dryRun] " : ""}batchEdit (${byFile.size} files)`);

    // Preflight-validate all edits across all files in memory before writing anything to disk
    const prepared = [];
    const preflightErrors = [];

    for (const [absPath, fileEdits] of byFile.entries()) {
      const label = relDisplay(absPath, workspaceRoot);
      let working;
      try {
        working = await journal.readUtf8(absPath);
      } catch (err) {
        preflightErrors.push(`${label}: ${err?.message || String(err)}`);
        continue;
      }
      let fileReplacements = 0;
      const modes = new Set();
      let fileFailed = false;

      for (let idx = 0; idx < fileEdits.length; idx++) {
        try {
          const { oldString, newString, replaceAll } = normalizeEditChunk(fileEdits[idx]);
          const res = applySingleReplacement(
            working,
            oldString,
            newString,
            replaceAll,
            `${label} (edit #${idx + 1})`
          );
          working = res.updated;
          fileReplacements += res.replacements;
          modes.add(res.matchMode);
        } catch (err) {
          preflightErrors.push(err?.message || String(err));
          fileFailed = true;
          break;
        }
      }

      if (!fileFailed) {
        prepared.push({ absPath, label, working, fileReplacements, modes });
      }
    }

    if (preflightErrors.length > 0) {
      throw new Error(
        `batchEdit preflight failed (${preflightErrors.length} error${preflightErrors.length === 1 ? "" : "s"}, 0 files modified):\n${preflightErrors.join("\n")}`
      );
    }

    const summaryFiles = [];
    let totalReplacements = 0;
    for (const item of prepared) {
      await journal.writeUtf8(item.absPath, item.working);
      activity.editedFiles.add(item.label);
      if (fileCache) fileCache.delete(item.absPath);
      totalReplacements += item.fileReplacements;
      summaryFiles.push({
        path: item.label,
        replacements: item.fileReplacements,
        matchMode: item.modes.size === 1 ? [...item.modes][0] : [...item.modes].join("+")
      });
    }

    return {
      filesEdited: summaryFiles.length,
      totalReplacements,
      files: summaryFiles,
      dryRun
    };
  }

  async function checkSyntax(input) {
    let targetAbsPaths = [];
    if (!input) {
      const touched = new Set([
        ...journal.snapshots.keys(),
        ...journal.overlay.keys()
      ]);
      targetAbsPaths = [...touched];
    } else {
      const rawArr = Array.isArray(input)
        ? input
        : typeof input === "string"
          ? [input]
          : Array.isArray(input?.paths)
            ? input.paths
            : input?.path
              ? [input.path]
              : [];
      targetAbsPaths = rawArr.map((p) =>
        resolveTargetPath(p, workspaceRoot, { allowOutsideWorkspace })
      );
    }

    const errors = [];
    let checkedCount = 0;

    for (const absPath of targetAbsPaths) {
      const ext = path.extname(absPath).toLowerCase();
      if (![".json", ".js", ".mjs", ".cjs", ".ts"].includes(ext)) continue;
      let src;
      try {
        src = await journal.readUtf8(absPath);
      } catch {
        continue;
      }
      checkedCount++;
      const rel = relDisplay(absPath, workspaceRoot);

      try {
        if (ext === ".json") {
          JSON.parse(src);
        } else {
          const jsSource = ext === ".ts" ? stripTypeScript(src) : src;
          // Transform ES module syntax lightly so vm.Script validates body syntax cleanly
          const normalized = jsSource
            .replace(/^\s*import\s+[\s\S]*?from\s+["'`][^"'`]+["'`]\s*;?/gm, "")
            .replace(/^\s*import\s+["'`][^"'`]+["'`]\s*;?/gm, "")
            .replace(/^\s*export\s+default\s+/gm, "")
            .replace(/^\s*export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, "")
            .replace(/^\s*export\s*\{[^}]*\}(?:\s*from\s*["'`][^"'`]+["'`])?\s*;?/gm, "");
          new vm.Script(`(async function() {\n${normalized}\n})`, { filename: rel });
        }
      } catch (err) {
        errors.push({
          path: rel,
          message: (err?.message || String(err)).slice(0, 240)
        });
      }
    }

    return {
      ok: errors.length === 0,
      checkedCount,
      errors
    };
  }

  async function list(input = {}) {
    const opts = typeof input === "string" ? { path: input } : input || {};
    const rawPath = pickPath(opts, ".");
    const recursive = Boolean(opts.recursive ?? false);
    const maxDepth = Number(opts.maxDepth ?? (recursive ? 4 : 1));
    const absDir = resolveTargetPath(rawPath, workspaceRoot, { allowOutsideWorkspace });
    const relDir = relDisplay(absDir, workspaceRoot);

    emitTrace("list", { path: relDir, recursive: recursive || undefined });
    notifyProgress(`list ${relDir}`);

    const entries = [];
    async function walk(currDir, depth) {
      if (depth > maxDepth || entries.length >= 1000) return;
      const dirents = await fsp.readdir(currDir, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirents) {
        if (entries.length >= 1000) break;
        const full = path.join(currDir, d.name);
        const rel = relDisplay(full, absDir);
        const type = d.isDirectory() ? "dir" : d.isSymbolicLink() ? "symlink" : "file";
        entries.push({ name: d.name, path: rel, type });
        if (recursive && d.isDirectory() && !DEFAULT_IGNORED_DIRS.has(d.name)) {
          await walk(full, depth + 1);
        }
      }
    }

    await walk(absDir, 1);
    return {
      path: relDir,
      entries
    };
  }

  async function glob(input) {
    const opts = typeof input === "string" ? { pattern: input } : input || {};
    const pattern = opts.pattern ?? opts.Pattern ?? "**/*";
    const rawDir = pickPath(opts, ".");
    const maxResults = Math.min(2000, Number(opts.maxResults ?? 500));
    const maxDepth = Number(opts.maxDepth ?? opts.MaxDepth ?? 16);
    const excludes = Array.isArray(opts.excludes ?? opts.Excludes)
      ? opts.excludes ?? opts.Excludes
      : [];
    const extensions = Array.isArray(opts.extensions ?? opts.Extensions)
      ? (opts.extensions ?? opts.Extensions).map((e) => (e.startsWith(".") ? e : `.${e}`))
      : null;

    const absDir = resolveTargetPath(rawDir, workspaceRoot, { allowOutsideWorkspace });
    const relDir = relDisplay(absDir, workspaceRoot);
    emitTrace("glob", { pattern, path: relDir });
    notifyProgress(`glob ${pattern}`);
    activity.searches.push(`glob:${pattern}`);

    const matcher = globToRegExp(pattern.includes("/") ? pattern : `**/${pattern}`);
    const excludeMatchers = excludes.map((ex) => globToRegExp(ex));
    const matches = [];

    async function walk(currDir, depth) {
      if (depth > maxDepth || matches.length >= maxResults) return;
      let dirents;
      try {
        dirents = await fsp.readdir(currDir, { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirents) {
        if (matches.length >= maxResults) break;
        if (d.isDirectory() && DEFAULT_IGNORED_DIRS.has(d.name)) continue;
        const full = path.join(currDir, d.name);
        const relToSearch = path.relative(absDir, full).replace(/\\/g, "/");
        if (excludeMatchers.some((m) => m.test(relToSearch) || m.test(d.name))) {
          continue;
        }
        if (d.isDirectory()) {
          await walk(full, depth + 1);
        } else {
          if (extensions && !extensions.some((ext) => d.name.endsWith(ext))) {
            continue;
          }
          if (matcher.test(relToSearch) || matcher.test(d.name)) {
            matches.push(relDisplay(full, workspaceRoot).replace(/\\/g, "/"));
          }
        }
      }
    }

    await walk(absDir, 1);

    if (dryRun) {
      for (const [vAbs, vVal] of journal.overlay.entries()) {
        if (vVal === null) continue;
        const vRelSearch = path.relative(absDir, vAbs).replace(/\\/g, "/");
        if (vRelSearch.startsWith("..")) continue;
        const vRelWs = relDisplay(vAbs, workspaceRoot).replace(/\\/g, "/");
        if (!matches.includes(vRelWs) && (matcher.test(vRelSearch) || matcher.test(path.basename(vAbs)))) {
          matches.push(vRelWs);
        }
      }
      matches.sort();
    }

    return {
      matches,
      count: matches.length,
      truncated: matches.length >= maxResults
    };
  }

  async function grep(input) {
    const opts = typeof input === "string" ? { query: input } : input || {};
    const query = opts.query ?? opts.Query ?? opts.pattern;
    if (!query || typeof query !== "string") {
      throw new Error("grep requires a non-empty `query` string.");
    }
    const rawPath = pickPath(opts, ".");
    const isRegex = Boolean(opts.isRegex ?? opts.IsRegex ?? true);
    const caseInsensitive = Boolean(opts.caseInsensitive ?? opts.CaseInsensitive ?? false);
    const includes = opts.includes ?? opts.Includes;
    const filesOnly = Boolean(opts.filesOnly ?? false);
    const contextLines = Math.min(10, Math.max(0, Number(opts.contextLines ?? 0)));
    const maxResults = Math.min(1000, Number(opts.maxResults ?? 40));

    const absTarget = resolveTargetPath(rawPath, workspaceRoot, { allowOutsideWorkspace });
    const relTarget = relDisplay(absTarget, workspaceRoot);
    emitTrace("grep", {
      query,
      path: relTarget,
      ...(filesOnly ? { filesOnly: true } : {}),
      ...(contextLines > 0 ? { contextLines } : {})
    });
    notifyProgress(`grep "${previewValue(query, 32)}" in ${relTarget}`);
    activity.searches.push(`grep:${previewValue(query, 28)}`);

    // Fast ripgrep path when not reading virtual dryRun overlays
    let candidateFilesFromRg = null;
    if (!dryRun || journal.overlay.size === 0) {
      const rgRes = await tryRipgrep({
        query,
        absTarget,
        workspaceRoot,
        isRegex,
        caseInsensitive,
        includes,
        filesOnly: filesOnly || contextLines > 0,
        maxResults,
        onBytes: (n) => {
          activity.sandboxBytes += n;
        }
      });
      if (rgRes) {
        if (contextLines === 0 || filesOnly) {
          return rgRes;
        }
        candidateFilesFromRg = rgRes.files.map((rel) => path.resolve(workspaceRoot, rel));
      }
    }

    const flags = caseInsensitive ? "i" : "";
    const regex = isRegex
      ? new RegExp(query, flags)
      : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
    const includeGlob =
      typeof includes === "string" && includes.trim()
        ? globToRegExp(includes.includes("/") ? includes : `**/${includes}`)
        : null;

    const matches = [];
    const matchedFiles = [];
    const visitedAbs = new Set();

    async function searchFile(filePath) {
      const limitReached = filesOnly ? matchedFiles.length >= maxResults : matches.length >= maxResults;
      if (limitReached) return;
      visitedAbs.add(filePath);
      let textContent;
      if (journal.hasVirtualFile(filePath)) {
        textContent = await journal.readUtf8(filePath);
      } else {
        let buf;
        try {
          buf = await fsp.readFile(filePath);
        } catch {
          return;
        }
        const probeLen = Math.min(buf.length, 4096);
        for (let i = 0; i < probeLen; i++) {
          if (buf[i] === 0) return;
        }
        textContent = buf.toString("utf8");
      }
      const lines = textContent.split(/\r?\n/);
      const relFile = relDisplay(filePath, workspaceRoot).replace(/\\/g, "/");
      for (let idx = 0; idx < lines.length; idx++) {
        if (regex.test(lines[idx])) {
          if (idx === 0 || !visitedAbs.has(filePath + ":counted")) {
            visitedAbs.add(filePath + ":counted");
            activity.sandboxBytes += Buffer.byteLength(textContent, "utf8");
          }
          if (filesOnly) {
            matchedFiles.push(relFile);
            return;
          }
          const entry = {
            file: relFile,
            line: idx + 1,
            text: lines[idx].slice(0, 400)
          };
          if (contextLines > 0) {
            const cFrom = Math.max(0, idx - contextLines);
            const cTo = Math.min(lines.length - 1, idx + contextLines);
            const ctx = [];
            for (let k = cFrom; k <= cTo; k++) {
              ctx.push(`${k + 1}: ${lines[k].slice(0, 240)}`);
            }
            entry.context = ctx.join("\n");
          }
          matches.push(entry);
          if (matches.length >= maxResults) break;
        }
      }
    }

    async function walk(curr) {
      const limitReached = filesOnly ? matchedFiles.length >= maxResults : matches.length >= maxResults;
      if (limitReached) return;
      let dirents;
      try {
        dirents = await fsp.readdir(curr, { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirents) {
        const capped = filesOnly ? matchedFiles.length >= maxResults : matches.length >= maxResults;
        if (capped) break;
        if (d.isDirectory()) {
          if (!DEFAULT_IGNORED_DIRS.has(d.name)) {
            await walk(path.join(curr, d.name));
          }
        } else if (d.isFile()) {
          const full = path.join(curr, d.name);
          const rel = path.relative(absTarget, full).replace(/\\/g, "/");
          if (includeGlob && !includeGlob.test(rel) && !includeGlob.test(d.name)) {
            continue;
          }
          await searchFile(full);
        }
      }
    }

    if (candidateFilesFromRg) {
      for (const fileAbs of candidateFilesFromRg) {
        const capped = filesOnly ? matchedFiles.length >= maxResults : matches.length >= maxResults;
        if (capped) break;
        await searchFile(fileAbs);
      }
    } else {
      try {
        const stat = await fsp.stat(absTarget);
        if (stat.isFile()) {
          await searchFile(absTarget);
        } else {
          await walk(absTarget);
        }
      } catch {
        // target might exist only in virtual overlay during dryRun
      }
    }

    if (dryRun) {
      for (const vAbs of journal.overlay.keys()) {
        if (!visitedAbs.has(vAbs) && vAbs.startsWith(absTarget)) {
          await searchFile(vAbs);
        }
      }
    }

    if (filesOnly) {
      return {
        files: matchedFiles,
        count: matchedFiles.length,
        truncated: matchedFiles.length >= maxResults
      };
    }

    return {
      matches,
      count: matches.length,
      truncated: matches.length >= maxResults
    };
  }

  async function runGitArgs(gitArgs, cwd = workspaceRoot) {
    return await new Promise((resolve, reject) => {
      const child = spawn("git", gitArgs, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (ch) => {
        if (stdout.length < 512_000) stdout += ch.toString("utf8");
      });
      child.stderr.on("data", (ch) => {
        if (stderr.length < 128_000) stderr += ch.toString("utf8");
      });
      child.on("error", (err) => reject(err));
      child.on("close", (code) => {
        activity.sandboxBytes += Buffer.byteLength(stdout + stderr, "utf8");
        resolve({ ok: code === 0, exitCode: code ?? 1, stdout, stderr });
      });
    });
  }

  const git = {
    async status() {
      emitTrace("git.status", {});
      notifyProgress("git status");
      const res = await runGitArgs(["status", "--porcelain=v1", "-b"]);
      if (!res.ok) {
        return { ok: false, error: res.stderr.trim() || "git status failed" };
      }
      const lines = res.stdout.split(/\r?\n/).filter(Boolean);
      let branch = "HEAD";
      const staged = [];
      const modified = [];
      const untracked = [];
      for (const l of lines) {
        if (l.startsWith("## ")) {
          branch = l.slice(3).split("...")[0].trim();
          continue;
        }
        const x = l[0];
        const y = l[1];
        const file = l.slice(3).trim();
        if (x === "?" && y === "?") {
          untracked.push(file);
        } else {
          if (x !== " " && x !== "?") staged.push(file);
          if (y !== " " && y !== "?") modified.push(file);
        }
      }
      return {
        ok: true,
        branch,
        clean: staged.length === 0 && modified.length === 0 && untracked.length === 0,
        staged,
        modified,
        untracked
      };
    },

    async diff(opts = {}) {
      const o = typeof opts === "string" ? { path: opts } : opts || {};
      const args = ["diff", `--unified=${Number(o.contextLines ?? 3)}`];
      if (o.staged) args.push("--staged");
      if (o.stat) args.push("--stat");
      if (o.path) args.push("--", o.path);
      emitTrace("git.diff", { path: o.path, staged: o.staged || undefined });
      notifyProgress(`git diff${o.path ? " " + o.path : ""}`);
      const res = await runGitArgs(args);
      const sliced = utf8HeadTailSlice(res.stdout, 64_000, 0.4);
      return { ok: res.ok, diff: sliced.text, truncated: sliced.truncated };
    },

    async log(opts = {}) {
      const limit = Math.min(100, Math.max(1, Number(opts?.limit ?? 10)));
      const args = ["log", `-n`, String(limit), "--pretty=format:%h\t%an\t%ad\t%s", "--date=short"];
      if (opts?.path) args.push("--", opts.path);
      emitTrace("git.log", { limit, path: opts?.path });
      notifyProgress(`git log -n ${limit}`);
      const res = await runGitArgs(args);
      if (!res.ok) return { ok: false, commits: [], error: res.stderr.trim() };
      const commits = res.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [hash, author, date, ...rest] = line.split("\t");
          return { hash, author, date, subject: rest.join("\t") };
        });
      return { ok: true, commits };
    }
  };

  async function shell(input) {
    const opts = typeof input === "string" ? { command: input } : input || {};
    const command = opts.command ?? opts.CommandLine;
    if (!command || typeof command !== "string") {
      throw new Error("shell requires a non-empty `command` string.");
    }
    const rawCwd = opts.cwd ?? opts.Cwd;
    const cwd = rawCwd
      ? resolveTargetPath(rawCwd, workspaceRoot, { allowOutsideWorkspace, mustStayInside: true })
      : workspaceRoot;
    const timeoutMs = Math.min(180_000, Math.max(500, Number(opts.timeoutMs ?? 30_000)));

    emitTrace("shell", {
      command,
      cwd: cwd !== workspaceRoot ? relDisplay(cwd, workspaceRoot) : undefined
    });
    notifyProgress(`shell: ${previewValue(command, 42)}`);

    if (dryRun) {
      activity.commands.push(`[skipped dryRun] ${previewValue(command, 36)}`);
      return {
        ok: true,
        skippedInDryRun: true,
        exitCode: 0,
        timedOut: false,
        stdout: "[dryRun] Shell command skipped to guarantee zero side effects.",
        stderr: ""
      };
    }

    return await new Promise((resolve) => {
      const isWin = process.platform === "win32";
      const childEnv = {
        ...process.env,
        PWD: cwd,
        ...(opts.env && typeof opts.env === "object" ? opts.env : {})
      };
      delete childEnv.BASH_ENV;
      delete childEnv.ENV;
      const child = isWin
        ? spawn(process.env.comspec || "cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
            cwd,
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"],
            windowsVerbatimArguments: true,
            windowsHide: true
          })
        : spawn("bash", ["--noprofile", "--norc", "-c", command], {
            cwd,
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"]
          });

      const maxCapture = 256_000;
      let stdout = "";
      let stderr = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 1500).unref();
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        if (stdout.length < maxCapture) {
          stdout += chunk.toString("utf8").slice(0, maxCapture - stdout.length);
        }
      });
      child.stderr.on("data", (chunk) => {
        if (stderr.length < maxCapture) {
          stderr += chunk.toString("utf8").slice(0, maxCapture - stderr.length);
        }
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        activity.commands.push(`${previewValue(command, 32)} (error)`);
        resolve({
          ok: false,
          exitCode: -1,
          timedOut,
          stdout,
          stderr: stderr ? `${stderr}\n${err.message}` : err.message
        });
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        const exitCode = typeof code === "number" ? code : timedOut ? 124 : 1;
        const cleanOut = opts.rawAnsi ? stdout : stripAnsi(stdout);
        const cleanErr = opts.rawAnsi ? stderr : stripAnsi(stderr);
        activity.sandboxBytes += Buffer.byteLength(cleanOut + cleanErr, "utf8");
        activity.commands.push(`${previewValue(command, 32)} (exit ${exitCode})`);
        resolve({
          ok: exitCode === 0 && !timedOut,
          exitCode,
          timedOut,
          stdout: cleanOut,
          stderr: cleanErr
        });
      });
    });
  }

  /**
   * Token-hygienic test / typecheck / linter runner:
   * - On success (`ok: true`), strips passing test spam and returns a 1-line summary.
   * - On failure (`ok: false`), extracts structured `{ file, line, message }` diagnostics + tail lines.
   */
  async function check(input = {}) {
    const opts = typeof input === "string" ? { command: input } : input || {};
    const command = opts.command ?? detectDefaultCheckCommand(workspaceRoot);
    if (!command) {
      throw new Error(
        "check() could not auto-detect a test/check command in this workspace. Pass an explicit command, e.g. check('npm test')."
      );
    }
    const tailLinesCount = Math.min(80, Math.max(8, Number(opts.tailLines ?? 25)));
    const t0 = Date.now();
    const res = await shell({
      command,
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs ?? 60_000,
      env: opts.env
    });
    const durationMs = Date.now() - t0;

    if (res.skippedInDryRun) {
      return {
        ok: true,
        skippedInDryRun: true,
        command,
        summary: "[dryRun] Check command skipped."
      };
    }

    const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
    const nonEmptyLines = combined.split(/\r?\n/).filter((l) => l.trim().length > 0);

    if (res.ok) {
      const summaryLine =
        nonEmptyLines
          .slice()
          .reverse()
          .find((l) => /(?:pass|passed|ok|built|success|checked|\d+\s+tests?)/i.test(l)) ||
        nonEmptyLines[nonEmptyLines.length - 1] ||
        "ok";
      return {
        ok: true,
        exitCode: 0,
        command,
        durationMs,
        totalLines: nonEmptyLines.length,
        summary: summaryLine.trim().slice(0, 200)
      };
    }

    const diagnostics = parseDiagnosticsFromOutput(combined);
    const tail = nonEmptyLines.slice(-tailLinesCount).join("\n");
    const slicedTail = utf8HeadTailSlice(tail, 2000, 0.25);

    return {
      ok: false,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      command,
      durationMs,
      diagnostics,
      tail: slicedTail.text
    };
  }

  async function fetchTool(input) {
    const opts = typeof input === "string" ? { url: input } : input || {};
    const url = opts.url ?? opts.Url;
    if (!url || typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      throw new Error("fetch requires an http:// or https:// `url`.");
    }
    const method = (opts.method || "GET").toUpperCase();
    const maxBytes = Math.min(1_048_576, Number(opts.maxBytes ?? 262_144));

    emitTrace("fetch", { method: method !== "GET" ? method : undefined, url });
    notifyProgress(`fetch ${method} ${previewValue(url, 40)}`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(opts.timeoutMs ?? 20_000));
    try {
      const res = await globalThis.fetch(url, {
        method,
        headers: {
          "User-Agent": "Antigravity-CodeMode/2.0",
          ...(opts.headers || {})
        },
        body:
          opts.body !== undefined
            ? typeof opts.body === "string"
              ? opts.body
              : JSON.stringify(opts.body)
            : undefined,
        signal: controller.signal
      });
      const buf = Buffer.from(await res.arrayBuffer());
      activity.sandboxBytes += buf.length;
      const sliced = utf8SafeSlice(buf.toString("utf8"), maxBytes);
      let json = null;
      try {
        json = JSON.parse(sliced.text);
      } catch {
        // non-JSON response
      }
      const out = {
        status: res.status,
        ok: res.ok,
        headers: Object.fromEntries(res.headers.entries()),
        truncated: sliced.truncated
      };
      if (json !== null) {
        out.json = json;
        Object.defineProperty(out, "text", {
          get() {
            return sliced.text;
          },
          enumerable: false,
          configurable: true
        });
      } else {
        out.text = sliced.text;
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  }

  const canonical = {
    read,
    readMany,
    readSymbol,
    write,
    edit,
    multiEdit,
    batchEdit,
    checkSyntax,
    outline,
    list,
    glob,
    grep,
    shell,
    check,
    bash: shell,
    fetch: fetchTool,
    gitStatus: git.status,
    gitDiff: git.diff,
    gitLog: git.log
  };

  const aliases = {
    view_file: read,
    write_to_file: write,
    write_file: write,
    replace_file_content: edit,
    edit_file: edit,
    multi_replace_file_content: multiEdit,
    list_dir: list,
    find_by_name: glob,
    grep_search: grep,
    run_command: shell,
    read_url_content: fetchTool,
    Read: read,
    Write: write,
    Edit: edit,
    MultiEdit: multiEdit,
    LS: list,
    Glob: glob,
    Grep: grep,
    Bash: shell,
    WebFetch: fetchTool
  };

  return {
    canonical,
    all: { ...canonical, ...aliases },
    gitNamespace: ["status", "diff", "log"],
    journal,
    activity,
    catalog: BUILTIN_CATALOG
  };
}

function tryRipgrep({
  query,
  absTarget,
  workspaceRoot,
  isRegex,
  caseInsensitive,
  includes,
  filesOnly = false,
  maxResults,
  onBytes
}) {
  return new Promise((resolve) => {
    const args = filesOnly
      ? ["--files-with-matches", "--color", "never"]
      : ["--line-number", "--with-filename", "--no-heading", "--color", "never", "--max-columns", "400"];
    if (!isRegex) args.push("--fixed-strings");
    if (caseInsensitive) args.push("--ignore-case");
    if (typeof includes === "string" && includes.trim()) {
      args.push("--glob", includes.trim());
    }
    args.push("--", query, absTarget);

    let child;
    try {
      child = spawn("rg", args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve(null);
      return;
    }

    let out = "";
    let errored = false;

    child.on("error", () => {
      errored = true;
      resolve(null);
    });

    child.stdout.on("data", (chunk) => {
      if (out.length < 512_000) {
        out += chunk.toString("utf8");
      }
    });

    child.on("close", (code) => {
      if (errored) return;
      if (code !== 0 && code !== 1) {
        resolve(null);
        return;
      }
      if (typeof onBytes === "function") {
        onBytes(Buffer.byteLength(out, "utf8"));
      }
      if (filesOnly) {
        const files = [];
        if (code === 0 && out) {
          for (const line of out.split(/\r?\n/)) {
            if (!line.trim()) continue;
            files.push(relDisplay(path.resolve(line.trim()), workspaceRoot).replace(/\\/g, "/"));
            if (files.length >= maxResults) break;
          }
        }
        resolve({
          files,
          count: files.length,
          truncated: files.length >= maxResults
        });
        return;
      }
      const matches = [];
      if (code === 0 && out) {
        const lines = out.split(/\r?\n/);
        for (const line of lines) {
          if (!line) continue;
          const match = /^(.+?):(\d+):(.*)$/.exec(line);
          if (!match) continue;
          const fileAbs = path.resolve(match[1]);
          matches.push({
            file: relDisplay(fileAbs, workspaceRoot).replace(/\\/g, "/"),
            line: Number(match[2]),
            text: match[3]
          });
          if (matches.length >= maxResults) break;
        }
      }
      resolve({
        matches,
        count: matches.length,
        truncated: matches.length >= maxResults
      });
    });
  });
}

export const BUILTIN_CATALOG = [
  {
    path: "tools.outline",
    namespace: "builtin",
    description:
      "Extract structural symbols (classes, class methods, functions, arrow functions, interfaces, headings) with exact `line` and `endLine` boundaries.",
    signature:
      "outline(input: string | { path: string; kind?: string }): Promise<{ path: string; totalLines: number; count: number; symbols: Array<{ kind: string; name: string; container?: string; line: number; endLine: number; signature: string }> }>"
  },
  {
    path: "tools.readSymbol",
    namespace: "builtin",
    description:
      "Read only a specific function, class, or `Class.method` body by symbol name (line-numbered, zero whole-file dump).",
    signature:
      "readSymbol(pathOrOpts: string | { path: string; symbol: string; contextLines?: number; withLineNumbers?: boolean }, symbol?: string, opts?: { contextLines?: number; withLineNumbers?: boolean }): Promise<{ path: string; symbol: string; kind: string; startLine: number; endLine: number; content: string }>"
  },
  {
    path: "tools.read",
    namespace: "builtin",
    description:
      "Read a UTF-8 file or line range (supports 2-arg `read(path, opts)`, `withLineNumbers: true`, and `ifModified: true` mtime cache).",
    signature:
      "read(input: string | { path: string; startLine?: number; endLine?: number; withLineNumbers?: boolean; ifModified?: boolean }): Promise<{ path: string; content?: string; unchanged?: boolean; totalLines: number; truncated: boolean }>"
  },
  {
    path: "tools.readMany",
    namespace: "builtin",
    description: "Read multiple files or slices concurrently in batches.",
    signature:
      "readMany(input: string[] | { paths: string[]; withLineNumbers?: boolean; ifModified?: boolean }): Promise<{ files: Array<{ path: string; content?: string; totalLines?: number; error?: string }>; count: number }>"
  },
  {
    path: "tools.grep",
    namespace: "builtin",
    description:
      "Search file contents by regex or literal string (`filesOnly: true` for compact file lists; `contextLines` for surrounding lines without a second read).",
    signature:
      "grep(input: string | { query: string; path?: string; isRegex?: boolean; caseInsensitive?: boolean; includes?: string; filesOnly?: boolean; contextLines?: number; maxResults?: number }): Promise<{ matches?: Array<{ file: string; line: number; text: string; context?: string }>; files?: string[]; count: number; truncated: boolean }>"
  },
  {
    path: "tools.glob",
    namespace: "builtin",
    description: "Find files matching a glob pattern inside the workspace.",
    signature:
      "glob(input: string | { pattern: string; path?: string; excludes?: string[]; extensions?: string[]; maxResults?: number }): Promise<{ matches: string[]; count: number; truncated: boolean }>"
  },
  {
    path: "tools.list",
    namespace: "builtin",
    description: "List directory contents (shallow or recursive).",
    signature:
      "list(input?: string | { path?: string; recursive?: boolean; maxDepth?: number }): Promise<{ path: string; entries: Array<{ name: string; path: string; type: string }> }>"
  },
  {
    path: "tools.batchEdit",
    namespace: "builtin",
    description:
      "Apply atomic fuzzy-aware edits across multiple files in one call and return a compact replacement summary.",
    signature:
      "batchEdit(edits: Array<{ path: string; oldString: string; newString: string; replaceAll?: boolean }> | { edits: Array<{ path: string; oldString: string; newString: string; replaceAll?: boolean }> }): Promise<{ filesEdited: number; totalReplacements: number; files: Array<{ path: string; replacements: number; matchMode: string }>; dryRun: boolean }>"
  },
  {
    path: "tools.edit",
    namespace: "builtin",
    description:
      "Replace text in a file with automatic trailing-whitespace & indentation fuzzy fallback plus near-miss line hints.",
    signature:
      "edit(input: { path: string; oldString: string; newString: string; replaceAll?: boolean }): Promise<{ path: string; replacements: number; matchMode: string; dryRun: boolean }>"
  },
  {
    path: "tools.multiEdit",
    namespace: "builtin",
    description: "Apply multiple sequential replacements atomically to a single file.",
    signature:
      "multiEdit(input: { path: string; edits: Array<{ oldString: string; newString: string; replaceAll?: boolean }> }): Promise<{ path: string; replacements: number; dryRun: boolean }>"
  },
  {
    path: "tools.write",
    namespace: "builtin",
    description: "Atomically create or overwrite a file in the workspace (transactional).",
    signature:
      "write(input: { path: string; content: string; overwrite?: boolean }): Promise<{ path: string; bytesWritten: number; dryRun: boolean }>"
  },
  {
    path: "tools.check",
    namespace: "builtin",
    description:
      "Run tests, typechecks, or linters with passing-noise stripping on success and structured `{ file, line, message }` diagnostics + tail on failure.",
    signature:
      "check(input?: string | { command?: string; cwd?: string; timeoutMs?: number; tailLines?: number }): Promise<{ ok: boolean; exitCode?: number; command: string; summary?: string; diagnostics?: Array<{ file?: string; line?: number; message: string }>; tail?: string }>"
  },
  {
    path: "tools.checkSyntax",
    namespace: "builtin",
    description: "Fast in-memory syntax validator for modified or specified `.json`, `.js`, `.mjs`, `.cjs`, and `.ts` files.",
    signature:
      "checkSyntax(paths?: string | string[] | { paths: string[] }): Promise<{ ok: boolean; checkedCount: number; errors: Array<{ path: string; message: string }> }>"
  },
  {
    path: "git",
    namespace: "builtin",
    description: "Structured Git workspace inspection (`git.status()`, `git.diff()`, `git.log()`).",
    signature:
      "git: { status(): Promise<{ ok: boolean; branch: string; clean: boolean; staged: string[]; modified: string[]; untracked: string[] }>; diff(opts?: string | { path?: string; staged?: boolean; stat?: boolean }): Promise<{ ok: boolean; diff: string }>; log(opts?: { limit?: number; path?: string }): Promise<{ ok: boolean; commits: Array<{ hash: string; author: string; date: string; subject: string }> }> }"
  },
  {
    path: "tools.shell",
    namespace: "builtin",
    description: "Execute a shell command inside the workspace (strips ANSI/OSC codes by default).",
    signature:
      "shell(input: string | { command: string; cwd?: string; timeoutMs?: number; env?: Record<string, string>; rawAnsi?: boolean }): Promise<{ ok: boolean; exitCode: number; timedOut: boolean; stdout: string; stderr: string }>"
  },
  {
    path: "tools.fetch",
    namespace: "builtin",
    description: "Perform an HTTP/HTTPS request and return status, headers, and parsed JSON or text (zero 2x duplication).",
    signature:
      "fetch(input: string | { url: string; method?: string; headers?: Record<string, string>; body?: unknown; maxBytes?: number }): Promise<{ status: number; ok: boolean; json?: unknown; text: string; truncated: boolean }>"
  }
];
