import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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

function previewValue(val, maxLen = 56) {
  if (val === undefined || val === null) return "";
  const flat = String(val).replace(/\r?\n/g, "\\n").trim();
  return flat.length > maxLen ? flat.slice(0, maxLen - 1) + "…" : flat;
}

function resolveTargetPath(rawPath, workspaceRoot, { allowOutsideWorkspace = false, mustStayInside = false } = {}) {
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

function relDisplay(absPath, workspaceRoot) {
  const rel = path.relative(workspaceRoot, absPath);
  if (!rel || rel === "") return ".";
  return rel.startsWith("..") ? absPath : rel;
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

export function createBuiltinTools({ workspaceRoot, allowOutsideWorkspace = false, onTrace }) {
  const readSet = new Set();

  const emitTrace = (label, fields) => {
    if (typeof onTrace !== "function") return;
    const pairs = Object.entries(fields)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => `${k}=${previewValue(v)}`)
      .join(", ");
    onTrace(`${label}${pairs ? ` [${pairs}]` : ""}`);
  };

  async function read(input) {
    const opts = typeof input === "string" ? { path: input } : input || {};
    const rawPath = opts.path ?? opts.AbsolutePath ?? opts.file_path ?? opts.TargetFile;
    const absPath = resolveTargetPath(rawPath, workspaceRoot, { allowOutsideWorkspace });
    const startLine = opts.startLine ?? opts.StartLine ?? opts.offset;
    const endLine =
      opts.endLine ??
      opts.EndLine ??
      (typeof startLine === "number" && typeof opts.limit === "number"
        ? startLine + opts.limit - 1
        : undefined);

    emitTrace("read", {
      path: relDisplay(absPath, workspaceRoot),
      startLine,
      endLine
    });

    const raw = await fsp.readFile(absPath, "utf8");
    readSet.add(absPath);

    const allLines = raw.split(/\r?\n/);
    const totalLines = allLines.length;
    let content = raw;
    let sliced = false;

    if (typeof startLine === "number" || typeof endLine === "number") {
      const s = Math.max(1, Number(startLine || 1));
      const e = Math.min(totalLines, Number(endLine || totalLines));
      content = allLines.slice(s - 1, e).join("\n");
      sliced = true;
    }

    const maxChars = 512_000;
    let truncated = false;
    if (content.length > maxChars) {
      content = content.slice(0, maxChars);
      truncated = true;
    }

    return {
      path: relDisplay(absPath, workspaceRoot),
      absolutePath: absPath,
      content,
      text: content,
      totalLines,
      sliced,
      truncated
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

    emitTrace("write", {
      path: relDisplay(absPath, workspaceRoot),
      content: String(content).slice(0, 44)
    });

    if (!overwrite && fs.existsSync(absPath)) {
      throw new Error(`Target file "${relDisplay(absPath, workspaceRoot)}" already exists and overwrite=false.`);
    }

    await fsp.mkdir(path.dirname(absPath), { recursive: true });
    const strContent = String(content);
    await fsp.writeFile(absPath, strContent, "utf8");
    readSet.add(absPath);

    return {
      path: relDisplay(absPath, workspaceRoot),
      absolutePath: absPath,
      bytesWritten: Buffer.byteLength(strContent, "utf8")
    };
  }

  function applySingleReplacement(sourceText, oldStr, newStr, replaceAll, fileLabel) {
    if (typeof oldStr !== "string" || oldStr.length === 0) {
      throw new Error(`oldString must be a non-empty string when editing "${fileLabel}".`);
    }
    const usesCrlf = sourceText.includes("\r\n");
    let needle = oldStr;
    let replacement = String(newStr ?? "");

    if (!sourceText.includes(needle) && usesCrlf && !needle.includes("\r\n")) {
      const crlfNeedle = needle.replace(/\n/g, "\r\n");
      if (sourceText.includes(crlfNeedle)) {
        needle = crlfNeedle;
        replacement = replacement.replace(/\r?\n/g, "\r\n");
      }
    }

    const parts = sourceText.split(needle);
    const occurrences = parts.length - 1;
    if (occurrences === 0) {
      throw new Error(`oldString not found in "${fileLabel}". Read the current file content before editing.`);
    }
    if (occurrences > 1 && !replaceAll) {
      throw new Error(
        `oldString matched ${occurrences} locations in "${fileLabel}". Provide more surrounding context or pass replaceAll: true.`
      );
    }

    const updated = replaceAll
      ? parts.join(replacement)
      : parts[0] + replacement + parts.slice(1).join(needle);

    return { updated, replacements: replaceAll ? occurrences : 1 };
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

    emitTrace("edit", {
      path: label,
      oldString
    });

    const original = await fsp.readFile(absPath, "utf8");
    const { updated, replacements } = applySingleReplacement(
      original,
      oldString,
      newString,
      replaceAll,
      label
    );

    await fsp.writeFile(absPath, updated, "utf8");
    readSet.add(absPath);

    return {
      path: label,
      absolutePath: absPath,
      replacements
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

    emitTrace("multiEdit", {
      path: label,
      chunks: chunks.length
    });

    let working = await fsp.readFile(absPath, "utf8");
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

    await fsp.writeFile(absPath, working, "utf8");
    readSet.add(absPath);

    return {
      path: label,
      absolutePath: absPath,
      replacements: totalReplacements
    };
  }

  async function list(input = {}) {
    const opts = typeof input === "string" ? { path: input } : input || {};
    const rawPath = opts.path ?? opts.DirectoryPath ?? ".";
    const recursive = Boolean(opts.recursive ?? false);
    const maxDepth = Number(opts.maxDepth ?? (recursive ? 4 : 1));
    const absDir = resolveTargetPath(rawPath, workspaceRoot, { allowOutsideWorkspace });

    emitTrace("list", {
      path: relDisplay(absDir, workspaceRoot),
      recursive: recursive || undefined
    });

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
      path: relDisplay(absDir, workspaceRoot),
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
    emitTrace("glob", {
      pattern,
      path: relDisplay(absDir, workspaceRoot)
    });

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
    emitTrace("grep", {
      query,
      path: relDisplay(absTarget, workspaceRoot)
    });

    // Try fast ripgrep (`rg`) first if available on PATH
    const rgRes = await tryRipgrep({
      query,
      absTarget,
      workspaceRoot,
      isRegex,
      caseInsensitive,
      includes,
      maxResults
    });
    if (rgRes) {
      return rgRes;
    }

    // Pure Node.js fallback when `rg` is not installed
    const flags = caseInsensitive ? "i" : "";
    const regex = isRegex
      ? new RegExp(query, flags)
      : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
    const includeGlob =
      typeof includes === "string" && includes.trim()
        ? globToRegExp(includes.includes("/") ? includes : `**/${includes}`)
        : null;

    const matches = [];
    const stat = await fsp.stat(absTarget);

    async function searchFile(filePath) {
      if (matches.length >= maxResults) return;
      let buf;
      try {
        buf = await fsp.readFile(filePath);
      } catch {
        return;
      }
      // Skip binary files containing null bytes in first 4KB
      const probeLen = Math.min(buf.length, 4096);
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) return;
      }
      const lines = buf.toString("utf8").split(/\r?\n/);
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

    if (stat.isFile()) {
      await searchFile(absTarget);
    } else {
      await walk(absTarget);
    }

    return {
      matches,
      count: matches.length,
      truncated: matches.length >= maxResults
    };
  }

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
        resolve({
          ok: exitCode === 0 && !timedOut,
          exitCode,
          timedOut,
          stdout,
          stderr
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

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(opts.timeoutMs ?? 20_000));
    try {
      const res = await globalThis.fetch(url, {
        method,
        headers: {
          "User-Agent": "Antigravity-CodeMode/1.0",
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
      const sliced = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
      const text = sliced.toString("utf8");
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // non-JSON response
      }
      return {
        status: res.status,
        ok: res.ok,
        headers: Object.fromEntries(res.headers.entries()),
        text,
        json,
        truncated: buf.length > maxBytes
      };
    } finally {
      clearTimeout(timer);
    }
  }

  const canonical = {
    read,
    write,
    edit,
    multiEdit,
    list,
    glob,
    grep,
    shell,
    bash: shell,
    fetch: fetchTool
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
    catalog: BUILTIN_CATALOG
  };
}

function tryRipgrep({ query, absTarget, workspaceRoot, isRegex, caseInsensitive, includes, maxResults }) {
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
    description: "Read a UTF-8 file or line range from the workspace.",
    signature:
      "read(input: string | { path: string; startLine?: number; endLine?: number }): Promise<{ path: string; content: string; totalLines: number; truncated: boolean }>"
  },
  {
    path: "tools.write",
    namespace: "builtin",
    description: "Create or overwrite a file in the workspace.",
    signature:
      "write(input: { path: string; content: string; overwrite?: boolean }): Promise<{ path: string; bytesWritten: number }>"
  },
  {
    path: "tools.edit",
    namespace: "builtin",
    description: "Replace an exact string block in a file (preserves CRLF/LF and checks uniqueness).",
    signature:
      "edit(input: { path: string; oldString: string; newString: string; replaceAll?: boolean }): Promise<{ path: string; replacements: number }>"
  },
  {
    path: "tools.multiEdit",
    namespace: "builtin",
    description: "Apply multiple atomic string replacements to a single file.",
    signature:
      "multiEdit(input: { path: string; edits: Array<{ oldString: string; newString: string; replaceAll?: boolean }> }): Promise<{ path: string; replacements: number }>"
  },
  {
    path: "tools.list",
    namespace: "builtin",
    description: "List files and directories at a workspace path.",
    signature:
      "list(input?: string | { path?: string; recursive?: boolean; maxDepth?: number }): Promise<{ path: string; entries: Array<{ name: string; path: string; type: 'file' | 'dir' | 'symlink' }> }>"
  },
  {
    path: "tools.glob",
    namespace: "builtin",
    description: "Find files matching a glob pattern across the workspace.",
    signature:
      "glob(input: string | { pattern: string; path?: string; excludes?: string[]; extensions?: string[]; maxResults?: number }): Promise<{ matches: string[]; count: number; truncated: boolean }>"
  },
  {
    path: "tools.grep",
    namespace: "builtin",
    description: "Search file contents by regex or fixed string (uses ripgrep when available).",
    signature:
      "grep(input: string | { query: string; path?: string; isRegex?: boolean; caseInsensitive?: boolean; includes?: string; maxResults?: number }): Promise<{ matches: Array<{ file: string; line: number; text: string }>; count: number }>"
  },
  {
    path: "tools.shell",
    namespace: "builtin",
    description: "Execute a shell command in the workspace and capture exitCode, stdout, and stderr.",
    signature:
      "shell(input: string | { command: string; cwd?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }>"
  },
  {
    path: "tools.fetch",
    namespace: "builtin",
    description: "Perform an HTTP/HTTPS request and return status, headers, text, and parsed JSON.",
    signature:
      "fetch(input: string | { url: string; method?: string; headers?: Record<string, string>; body?: unknown; maxBytes?: number }): Promise<{ status: number; ok: boolean; text: string; json: unknown }>"
  }
];
