import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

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

function stripAnsi(str) {
  if (typeof str !== "string" || !str.includes("\x1b")) return str;
  return stripVTControlCharacters(str);
}

function previewValue(val, maxLen = 56) {
  if (val === undefined || val === null) return "";
  const flat = String(val).replace(/\r?\n/g, "\\n").trim();
  return flat.length > maxLen ? flat.slice(0, maxLen - 1) + "…" : flat;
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
  let end = maxBytes;
  // Walk back over UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte character
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  // Check if leading byte at `end` starts a multi-byte sequence that exceeds `maxBytes`
  if (end > 0) {
    const lead = buf[end - 1];
    if (lead >= 0xc0) {
      end--;
    }
  }
  return {
    text: buf.subarray(0, end).toString("utf8"),
    truncated: true,
    totalBytes: buf.length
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

  // Fast prefix/suffix trim for compact hunk generation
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

export class TransactionJournal {
  constructor({ workspaceRoot, dryRun = false }) {
    this.workspaceRoot = workspaceRoot;
    this.dryRun = Boolean(dryRun);
    this.snapshots = new Map(); // absPath -> { existed, buffer, text, mode }
    this.overlay = new Map(); // absPath -> string | null (used when dryRun === true, or tracks latest text)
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
        // Skip rollback if an external writer modified the file after our write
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
    const rawPath = opts.path ?? opts.AbsolutePath ?? opts.file_path ?? opts.TargetFile;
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

    if (ifModified && fileCache && !journal.hasVirtualFile(absPath)) {
      try {
        const st = await fsp.stat(absPath);
        const prev = fileCache.get(absPath);
        if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
          activity.cacheHits++;
          return {
            path: rel,
            absolutePath: absPath,
            unchanged: true,
            totalLines: prev.totalLines,
            sliced: false,
            truncated: false
          };
        }
      } catch {
        // proceed to full read
      }
    }

    const raw = await journal.readUtf8(absPath);
    activity.sandboxBytes += Buffer.byteLength(raw, "utf8");

    const allLines = raw.split(/\r?\n/);
    const totalLines = allLines.length;

    if (fileCache && !journal.hasVirtualFile(absPath)) {
      try {
        const st = await fsp.stat(absPath);
        fileCache.set(absPath, { mtimeMs: st.mtimeMs, size: st.size, totalLines });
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

    return {
      path: rel,
      absolutePath: absPath,
      content,
      text: content,
      totalLines,
      sliced,
      truncated
    };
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

  async function write(input) {
    const opts = input || {};
    const rawPath = opts.path ?? opts.TargetFile ?? opts.file_path;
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
      absolutePath: absPath,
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

    // Pass 2 & 3: Line-based fuzzy fallback (trailing whitespace & leading indentation normalization)
    const srcLines = sourceText.split(/\r?\n/);
    const needleLines = oldStr.split(/\r?\n/);
    const replLines = replacement.split(/\r?\n/);

    if (needleLines.length >= 1 && needleLines.some((l) => l.trim().length > 0)) {
      // Pass 2: Ignore trailing whitespace per line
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

      // Pass 3: Indent-insensitive block match (requires >= 2 lines or >= 18 non-space chars)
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

  async function edit(input) {
    const opts = input || {};
    const rawPath = opts.path ?? opts.TargetFile ?? opts.file_path;
    const oldString = opts.oldString ?? opts.TargetContent ?? opts.old_string;
    const newString = opts.newString ?? opts.ReplacementContent ?? opts.new_string ?? "";
    const replaceAll = Boolean(opts.replaceAll ?? opts.AllowMultiple ?? opts.replace_all ?? false);

    const absPath = resolveTargetPath(rawPath, workspaceRoot, {
      allowOutsideWorkspace,
      mustStayInside: true
    });
    const label = relDisplay(absPath, workspaceRoot);

    emitTrace("edit", { path: label, oldString });
    notifyProgress(`${dryRun ? "[dryRun] " : ""}edit ${label}`);

    const original = await journal.readUtf8(absPath);
    activity.sandboxBytes += Buffer.byteLength(original, "utf8");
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
      absolutePath: absPath,
      replacements,
      matchMode,
      dryRun
    };
  }

  async function multiEdit(input) {
    const opts = input || {};
    const rawPath = opts.path ?? opts.TargetFile ?? opts.file_path;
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
    activity.sandboxBytes += Buffer.byteLength(working, "utf8");
    let totalReplacements = 0;

    for (let idx = 0; idx < chunks.length; idx++) {
      const ch = chunks[idx] || {};
      const oldString = ch.oldString ?? ch.TargetContent ?? ch.old_string;
      const newString = ch.newString ?? ch.ReplacementContent ?? ch.new_string ?? "";
      const replaceAll = Boolean(ch.replaceAll ?? ch.AllowMultiple ?? ch.replace_all ?? false);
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
      absolutePath: absPath,
      replacements: totalReplacements,
      dryRun
    };
  }

  async function outline(input) {
    const opts = typeof input === "string" ? { path: input } : input || {};
    const rawPath = opts.path ?? opts.AbsolutePath ?? opts.file_path;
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

    const patterns =
      ext === ".py"
        ? [
            { kind: "class", re: /^([ \t]*)class\s+([A-Za-z_]\w*)/ },
            { kind: "function", re: /^([ \t]*)(?:async\s+)?def\s+([A-Za-z_]\w*)/ }
          ]
        : ext === ".go"
          ? [
              { kind: "type", re: /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, nameIdx: 1 },
              { kind: "func", re: /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)/, nameIdx: 1 }
            ]
          : ext === ".rs"
            ? [
                { kind: "struct", re: /^[ \t]*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/, nameIdx: 1 },
                { kind: "fn", re: /^[ \t]*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, nameIdx: 1 }
              ]
            : ext === ".md" || ext === ".mdx"
              ? [{ kind: "heading", re: /^(#{1,4})\s+(.+)$/, nameIdx: 2 }]
              : [
                  { kind: "class", re: /^[ \t]*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, nameIdx: 1 },
                  { kind: "interface", re: /^[ \t]*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, nameIdx: 1 },
                  { kind: "type", re: /^[ \t]*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, nameIdx: 1 },
                  { kind: "function", re: /^[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, nameIdx: 1 },
                  { kind: "const", re: /^[ \t]*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)/, nameIdx: 1 }
                ];

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (!line.trim() || line.trim().startsWith("//")) continue;
      for (const p of patterns) {
        const m = p.re.exec(line);
        if (m) {
          const name = m[p.nameIdx ?? 2] || m[1];
          symbols.push({
            kind: p.kind,
            name: name.trim(),
            line: idx + 1,
            signature: line.trim().replace(/\s*\{$/, "").slice(0, 140)
          });
          break;
        }
      }
      if (symbols.length >= 400) break;
    }

    return {
      path: rel,
      totalLines: lines.length,
      count: symbols.length,
      symbols
    };
  }

  async function list(input = {}) {
    const opts = typeof input === "string" ? { path: input } : input || {};
    const rawPath = opts.path ?? opts.DirectoryPath ?? ".";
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
    const rawDir = opts.path ?? opts.SearchDirectory ?? ".";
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

    // Include newly staged virtual files in dryRun mode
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
    const rawPath = opts.path ?? opts.SearchPath ?? ".";
    const isRegex = Boolean(opts.isRegex ?? opts.IsRegex ?? true);
    const caseInsensitive = Boolean(opts.caseInsensitive ?? opts.CaseInsensitive ?? false);
    const includes = opts.includes ?? opts.Includes;
    const maxResults = Math.min(1000, Number(opts.maxResults ?? 200));

    const absTarget = resolveTargetPath(rawPath, workspaceRoot, { allowOutsideWorkspace });
    const relTarget = relDisplay(absTarget, workspaceRoot);
    emitTrace("grep", { query, path: relTarget });
    notifyProgress(`grep "${previewValue(query, 32)}" in ${relTarget}`);
    activity.searches.push(`grep:${previewValue(query, 28)}`);

    // Use fast ripgrep (`rg`) when not running against unsaved virtual dryRun overlays
    if (!dryRun || journal.overlay.size === 0) {
      const rgRes = await tryRipgrep({
        query,
        absTarget,
        workspaceRoot,
        isRegex,
        caseInsensitive,
        includes,
        maxResults,
        onBytes: (n) => {
          activity.sandboxBytes += n;
        }
      });
      if (rgRes) {
        return rgRes;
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
    const visitedAbs = new Set();

    async function searchFile(filePath) {
      if (matches.length >= maxResults) return;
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
        activity.sandboxBytes += buf.length;
        textContent = buf.toString("utf8");
      }
      const lines = textContent.split(/\r?\n/);
      const relFile = relDisplay(filePath, workspaceRoot).replace(/\\/g, "/");
      for (let idx = 0; idx < lines.length; idx++) {
        if (regex.test(lines[idx])) {
          matches.push({
            file: relFile,
            line: idx + 1,
            text: lines[idx].slice(0, 400)
          });
          if (matches.length >= maxResults) break;
        }
      }
    }

    async function walk(curr) {
      if (matches.length >= maxResults) return;
      let dirents;
      try {
        dirents = await fsp.readdir(curr, { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirents) {
        if (matches.length >= maxResults) break;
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

    if (dryRun) {
      for (const vAbs of journal.overlay.keys()) {
        if (!visitedAbs.has(vAbs) && vAbs.startsWith(absTarget)) {
          await searchFile(vAbs);
        }
      }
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
      const sliced = utf8SafeSlice(res.stdout, 128_000);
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
      const child = spawn(
        isWin ? "cmd.exe" : "bash",
        isWin ? ["/d", "/s", "/c", command] : ["--noprofile", "--norc", "-c", command],
        {
          cwd,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"]
        }
      );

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
          "User-Agent": "Antigravity-CodeMode/1.4",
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
      return {
        status: res.status,
        ok: res.ok,
        headers: Object.fromEntries(res.headers.entries()),
        text: sliced.text,
        json,
        truncated: sliced.truncated
      };
    } finally {
      clearTimeout(timer);
    }
  }

  const canonical = {
    read,
    readMany,
    write,
    edit,
    multiEdit,
    outline,
    list,
    glob,
    grep,
    shell,
    bash: shell,
    fetch: fetchTool,
    gitStatus: git.status,
    gitDiff: git.diff,
    gitLog: git.log
  };

  // Antigravity native & Claude Code aliases for zero-friction compatibility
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
  maxResults,
  onBytes
}) {
  return new Promise((resolve) => {
    const args = ["--line-number", "--no-heading", "--color", "never", "--max-columns", "400"];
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
    path: "tools.read",
    namespace: "builtin",
    description:
      "Read a UTF-8 file or line range (optional `withLineNumbers: true` and `ifModified: true` mtime cache).",
    signature:
      "read(input: string | { path: string; startLine?: number; endLine?: number; withLineNumbers?: boolean; ifModified?: boolean }): Promise<{ path: string; content?: string; unchanged?: boolean; totalLines: number; truncated: boolean }>"
  },
  {
    path: "tools.readMany",
    namespace: "builtin",
    description: "Read multiple files concurrently in batches.",
    signature:
      "readMany(input: string[] | { paths: string[]; withLineNumbers?: boolean; ifModified?: boolean }): Promise<{ files: Array<{ path: string; content?: string; totalLines?: number; error?: string }>; count: number }>"
  },
  {
    path: "tools.outline",
    namespace: "builtin",
    description:
      "Extract structural symbol definitions (classes, functions, interfaces, headings) with line numbers without loading an external LSP.",
    signature:
      "outline(input: string | { path: string }): Promise<{ path: string; totalLines: number; count: number; symbols: Array<{ kind: string; name: string; line: number; signature: string }> }>"
  },
  {
    path: "tools.write",
    namespace: "builtin",
    description: "Atomically create or overwrite a file in the workspace (transactional).",
    signature:
      "write(input: { path: string; content: string; overwrite?: boolean }): Promise<{ path: string; bytesWritten: number; dryRun: boolean }>"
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
    path: "tools.list",
    namespace: "builtin",
    description: "List directory contents (shallow or recursive).",
    signature:
      "list(input?: string | { path?: string; recursive?: boolean; maxDepth?: number }): Promise<{ path: string; entries: Array<{ name: string; path: string; type: string }> }>"
  },
  {
    path: "tools.glob",
    namespace: "builtin",
    description: "Find files matching a glob pattern inside the workspace.",
    signature:
      "glob(input: string | { pattern: string; path?: string; excludes?: string[]; extensions?: string[]; maxResults?: number }): Promise<{ matches: string[]; count: number; truncated: boolean }>"
  },
  {
    path: "tools.grep",
    namespace: "builtin",
    description: "Search file contents by regex or literal string (ripgrep accelerated).",
    signature:
      "grep(input: string | { query: string; path?: string; isRegex?: boolean; caseInsensitive?: boolean; includes?: string; maxResults?: number }): Promise<{ matches: Array<{ file: string; line: number; text: string }>; count: number; truncated: boolean }>"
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
    description: "Execute a shell command inside the workspace.",
    signature:
      "shell(input: string | { command: string; cwd?: string; timeoutMs?: number; env?: Record<string, string>; allowInDryRun?: boolean }): Promise<{ ok: boolean; exitCode: number; timedOut: boolean; stdout: string; stderr: string }>"
  },
  {
    path: "tools.fetch",
    namespace: "builtin",
    description: "Perform an HTTP/HTTPS request and return status, headers, text, and parsed JSON.",
    signature:
      "fetch(input: string | { url: string; method?: string; headers?: Record<string, string>; body?: unknown; maxBytes?: number }): Promise<{ status: number; ok: boolean; text: string; json: unknown; truncated: boolean }>"
  }
];
