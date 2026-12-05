import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { getDefaultPluginDataDir, loadConfig, readLastSessionHint } from "./config.mjs";
import { createBuiltinTools, utf8HeadTailSlice } from "./tools-builtin.mjs";
import { stripTypeScript } from "./ts-strip.mjs";

const GUEST_BOOTSTRAP_SOURCE = `
(function(__hostInvoke, __hostLog, __initialStateJson, __builtinNames, __hostBuffer) {
  "use strict";

  const state = JSON.parse(__initialStateJson);

  function cloneToHost(val) {
    if (val === undefined) return undefined;
    return JSON.parse(JSON.stringify(val));
  }

  function hydrateReadLike(obj) {
    if (obj && typeof obj === "object") {
      if ("content" in obj) {
        if (!("text" in obj)) {
          Object.defineProperty(obj, "text", {
            get() { return this.content; },
            enumerable: false,
            configurable: true
          });
        }
        if (!("lines" in obj)) {
          Object.defineProperty(obj, "lines", {
            get() { return typeof this.content === "string" ? this.content.split(String.fromCharCode(10)) : []; },
            enumerable: false,
            configurable: true
          });
        }
      }
      if (typeof obj.content === "string") {
        for (const m of ["trim", "split", "includes", "slice", "match", "matchAll", "replace", "replaceAll", "startsWith", "endsWith", "indexOf", "lastIndexOf", "toLowerCase", "toUpperCase", "substring", "search", "trimStart", "trimEnd", "at", "charAt", "padStart", "padEnd", "localeCompare", "normalize", "repeat", "concat"]) {
          if (!(m in obj)) {
            Object.defineProperty(obj, m, {
              value: function (...a) { return String.prototype[m].apply(this.content, a); },
              enumerable: false,
              configurable: true
            });
          }
        }
        Object.defineProperty(obj, "toString", { value() { return this.content; }, enumerable: false, configurable: true });
        Object.defineProperty(obj, Symbol.toPrimitive, { value() { return this.content; }, enumerable: false, configurable: true });
      }
      if (Array.isArray(obj.files)) {
        for (let i = 0; i < obj.files.length; i++) {
          hydrateReadLike(obj.files[i]);
        }
      }
    }
    return obj;
  }

  function hydrateGlobLike(val) {
    const globList = val && typeof val === "object" && !Array.isArray(val) ? (Array.isArray(val.matches) ? val.matches : Array.isArray(val.files) ? val.files : Array.isArray(val.paths) ? val.paths : null) : null;
    if (globList) {
      const arr = [...globList];
      Object.defineProperty(arr, "matches", {
        get() { return this; },
        enumerable: false,
        configurable: true
      });
      Object.defineProperty(arr, "files", {
        get() { return this; },
        enumerable: false,
        configurable: true
      });
      Object.defineProperty(arr, "count", {
        value: Number.isFinite(val.count) ? val.count : arr.length,
        enumerable: false,
        configurable: true
      });
      Object.defineProperty(arr, "truncated", {
        value: Boolean(val.truncated),
        enumerable: false,
        configurable: true
      });
      return arr;
    }
    return val;
  }

  function hydrateGrepLike(val) {
    if (val && typeof val === "object" && !Array.isArray(val) && Array.isArray(val.matches)) {
      // Models treat grep() as an array (.map/.slice/.length); keep object fields as non-enumerable props.
      const arr = [...val.matches];
      for (const [k, v] of Object.entries(val)) {
        if (k === "matches") continue;
        Object.defineProperty(arr, k, { value: v, enumerable: false, configurable: true });
      }
      Object.defineProperty(arr, "matches", { get() { return this; }, enumerable: false, configurable: true });
      if (!("files" in val)) {
        Object.defineProperty(arr, "files", {
          get() {
            const out = [];
            const seen = new Set();
            for (const m of this) {
              const p = typeof m === "string" ? m : (m?.file ?? m?.path);
              if (p && !seen.has(p)) { seen.add(p); out.push(p); }
            }
            return out;
          },
          enumerable: false,
          configurable: true
        });
      }
      return arr;
    }
    if (val && typeof val === "object" && Array.isArray(val.matches) && !("files" in val)) {
      Object.defineProperty(val, "files", {
        get() {
          const out = [];
          const seen = new Set();
          for (const m of this.matches) {
            const p = typeof m === "string" ? m : (m?.file ?? m?.path);
            if (p && !seen.has(p)) {
              seen.add(p);
              out.push(p);
            }
          }
          return out;
        },
        enumerable: false,
        configurable: true
      });
    }
    return val;
  }

  function hydrateMcpLike(obj) {
    if (obj && typeof obj === "object" && "structured" in obj && !("text" in obj)) {
      Object.defineProperty(obj, "text", {
        get() { return JSON.stringify(this.structured); },
        enumerable: false,
        configurable: true
      });
    }
    return obj;
  }

  async function invokeBuiltin(name, input) {
    const rawJson = await __hostInvoke("builtin", name, cloneToHost(input));
    const res = JSON.parse(rawJson);
    if (res && res.__cmError) {
      throw new Error(res.__cmError);
    }
    const val = res.value;
    if (name === "read" || name === "readFile" || name === "readMany" || name === "readSymbol" || name === "view_file" || name === "Read") {
      return hydrateReadLike(val);
    }
    if ((name === "list" || name === "listDir") && val && typeof val === "object" && !Array.isArray(val) && Array.isArray(val.entries)) {
      const arr = [...val.entries];
      Object.defineProperty(arr, "entries", { get() { return this; }, enumerable: false, configurable: true });
      Object.defineProperty(arr, "path", { value: val.path, enumerable: false, configurable: true });
      return arr;
    }
    if (name === "glob" || name === "findFiles" || name === "find_by_name" || name === "Glob") {
      return hydrateGlobLike(val);
    }
    if (name === "grep" || name === "searchFiles" || name === "grep_search" || name === "Grep") {
      return hydrateGrepLike(val);
    }
    if ((name === "fetch" || name === "read_url_content" || name === "WebFetch") && val && "json" in val && !("text" in val)) {
      Object.defineProperty(val, "text", {
        get() { return JSON.stringify(this.json); },
        enumerable: false,
        configurable: true
      });
    }
    return val;
  }

  async function mcpCall(server, tool, args) {
    const rawJson = await __hostInvoke("mcp", String(server) + "::" + String(tool), cloneToHost(args || {}));
    const res = JSON.parse(rawJson);
    if (res && res.__cmError) {
      throw new Error(res.__cmError);
    }
    return hydrateMcpLike(res.value);
  }

  async function search(options) {
    const opts = typeof options === "string" ? { query: options } : (options || {});
    const rawJson = await __hostInvoke("meta", "search", cloneToHost(opts));
    const res = JSON.parse(rawJson);
    if (res && res.__cmError) {
      throw new Error(res.__cmError);
    }
    return res.value;
  }

  async function describe(toolPath) {
    const rawJson = await __hostInvoke("meta", "describe", { path: String(toolPath || "") });
    const res = JSON.parse(rawJson);
    if (res && res.__cmError) {
      throw new Error(res.__cmError);
    }
    return res.value;
  }

  function sleep(ms) {
    const clamped = Math.min(10000, Math.max(0, Number(ms || 0)));
    return __hostInvoke("meta", "sleep", { ms: clamped }).then(() => undefined);
  }

  const STR_KEY_MAP = {
    grep: "query",
    glob: "pattern",
    shell: "command",
    check: "command",
    bash: "command",
    fetch: "url"
  };
  const tools = Object.create(null);
  for (const name of __builtinNames) {
    const fn = (input, second, third, fourth) => {
      if (name === "readSymbol" && typeof input === "string" && typeof second === "string") {
        return invokeBuiltin("readSymbol", { ...(third || {}), path: input, symbol: second });
      }
      if (name === "write" && typeof input === "string" && typeof second === "string") {
        return invokeBuiltin("write", { ...(third && typeof third === "object" ? third : {}), path: input, content: second });
      }
      if (name === "edit" && typeof input === "string" && typeof second === "string") {
        const optsObj = fourth && typeof fourth === "object" ? fourth : (third && typeof third === "object" ? third : {});
        const newStr = typeof third === "string" ? third : optsObj.newString;
        return invokeBuiltin("edit", { ...optsObj, path: input, oldString: second, ...(newStr !== undefined ? { newString: newStr } : {}) });
      }
      if (second && typeof second === "object" && typeof input === "string") {
        const key = STR_KEY_MAP[name] || "path";
        return invokeBuiltin(name, { ...second, [key]: input });
      }
      return invokeBuiltin(name, input);
    };
    tools[name] = fn;
  }

  const git = Object.freeze({
    status: (opts) => invokeBuiltin("gitStatus", opts),
    diff: (opts) => invokeBuiltin("gitDiff", opts),
    log: (opts) => invokeBuiltin("gitLog", opts)
  });

  const mcp = new Proxy(Object.create(null), {
    get(_target, serverProp) {
      if (typeof serverProp !== "string" || serverProp === "then") return undefined;
      return new Proxy(Object.create(null), {
        get(_srvTarget, toolProp) {
          if (typeof toolProp !== "string" || toolProp === "then") return undefined;
          return (args) => mcpCall(serverProp, toolProp, args);
        }
      });
    }
  });

  tools.git = git;
  tools.mcp = mcp;
  tools.mcpCall = mcpCall;
  tools.search = search;
  tools.describe = describe;

  const formatLogArg = (v) => {
    if (typeof v === "string") return v;
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  };

  const guestConsole = Object.freeze({
    log: (...args) => __hostLog("log", args.map(formatLogArg).join(" ")),
    info: (...args) => __hostLog("info", args.map(formatLogArg).join(" ")),
    warn: (...args) => __hostLog("warn", args.map(formatLogArg).join(" ")),
    error: (...args) => __hostLog("error", args.map(formatLogArg).join(" "))
  });

  Object.assign(globalThis, {
    tools,
    codemode: tools,
    mcp,
    mcpCall,
    search,
    describe,
    state,
    sleep,
    git,
    console: guestConsole,
    read: tools.read,
    readFile: tools.read,
    readMany: tools.readMany,
    readSymbol: tools.readSymbol,
    outline: tools.outline,
    write: tools.write,
    writeFile: tools.write,
    edit: tools.edit,
    editFile: tools.edit,
    multiEdit: tools.multiEdit,
    batchEdit: tools.batchEdit,
    checkSyntax: tools.checkSyntax,
    list: tools.list,
    listDir: tools.list,
    glob: tools.glob,
    findFiles: tools.glob,
    grep: tools.grep,
    searchFiles: tools.grep,
    shell: tools.shell,
    check: tools.check,
    bash: tools.shell,
    fetch: tools.fetch,
    Buffer: __hostBuffer,
    require: (mod) => {
      throw new Error("require(" + JSON.stringify(String(mod)) + ") is not available in CodeMode. Use built-ins instead: read/readMany/glob/grep/edit/batchEdit/write/shell/check/git.");
    }
  });

  return () => JSON.stringify(state);
})
`;

function sanitizeSessionId(rawId) {
  const cleaned = String(rawId || "default").replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned.slice(0, 64) || "default";
}

function formatBytesShort(bytes) {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

function summarizeList(items, maxShow = 4) {
  const arr = [...items];
  if (arr.length === 0) return "";
  if (arr.length <= maxShow) return arr.join(", ");
  return `${arr.slice(0, maxShow).join(", ")} (+${arr.length - maxShow} more)`;
}

export function buildDesktopActivityBanner({ title, kind, declaredFiles, activity, dryRun, rolledBackFiles }) {
  const parts = [];
  if (dryRun) parts.push("DRY-RUN");
  if (rolledBackFiles && rolledBackFiles.length > 0) {
    parts.push(`Rolled back (${rolledBackFiles.length}): ${summarizeList(rolledBackFiles, 3)}`);
  }
  if (activity.editedFiles.size > 0) {
    parts.push(`Edited (${activity.editedFiles.size}): ${summarizeList(activity.editedFiles)}`);
  }
  if (activity.writtenFiles.size > 0) {
    parts.push(`Written (${activity.writtenFiles.size}): ${summarizeList(activity.writtenFiles)}`);
  }
  if (activity.readFiles.size > 0) {
    parts.push(`Read (${activity.readFiles.size}): ${summarizeList(activity.readFiles)}`);
  }
  if (
    parts.length === 0 &&
    Array.isArray(declaredFiles) &&
    declaredFiles.length > 0
  ) {
    parts.push(`Files: ${summarizeList(declaredFiles)}`);
  }
  if (activity.searches.length > 0) {
    parts.push(`Search: ${summarizeList(activity.searches, 3)}`);
  }
  if (activity.commands.length > 0) {
    parts.push(`Shell: ${summarizeList(activity.commands, 2)}`);
  }
  if (activity.mcpCalls.length > 0) {
    parts.push(`MCP: ${summarizeList(activity.mcpCalls, 3)}`);
  }

  const cleanTitle = typeof title === "string" ? title.trim() : "";
  const kindBadge = typeof kind === "string" && kind.trim() && !cleanTitle ? kind.trim() : "";
  if (!cleanTitle && !kindBadge && parts.length === 0) return "";
  const head = cleanTitle
    ? `[CodeMode · ${cleanTitle}]`
    : kindBadge
      ? `[CodeMode · ${kindBadge}]`
      : "[CodeMode]";
  return parts.length > 0 ? `${head} ${parts.join(" · ")}` : head;
}

export function compressTraceLines(trace) {
  if (trace.length <= 2) return trace;
  const out = [];
  let i = 0;
  while (i < trace.length) {
    const toolMatch = /^([A-Za-z0-9_.]+)\s*(?:\[(.*)\])?$/.exec(trace[i]);
    if (!toolMatch) {
      out.push(trace[i]);
      i++;
      continue;
    }
    const toolName = toolMatch[1];
    let j = i + 1;
    const argsSamples = [toolMatch[2] || ""];
    while (j < trace.length) {
      const m2 = /^([A-Za-z0-9_.]+)\s*(?:\[(.*)\])?$/.exec(trace[j]);
      if (!m2 || m2[1] !== toolName) break;
      if (argsSamples.length < 3 && m2[2]) argsSamples.push(m2[2]);
      j++;
    }
    const runLen = j - i;
    if (runLen >= 3) {
      const preview = argsSamples.filter(Boolean).join("; ");
      out.push(`${toolName} ×${runLen}${preview ? ` [${preview}; ...]` : ""}`);
      i = j;
    } else {
      for (let k = i; k < j; k++) out.push(trace[k]);
      i = j;
    }
  }
  return out;
}

function serializeSmartResult(val, compactOutput) {
  if (typeof val === "string") return val;
  if (!compactOutput) {
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  }
  try {
    if (
      Array.isArray(val) &&
      val.length > 1 &&
      val.every((item) => item && typeof item === "object" && !Array.isArray(item))
    ) {
      const rows = val.map((item) => `  ${JSON.stringify(item)}`);
      return `[\n${rows.join(",\n")}\n]`;
    }
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const entries = Object.entries(val);
      const formattedProps = entries.map(([k, v]) => {
        if (
          Array.isArray(v) &&
          v.length > 2 &&
          v.every((x) => typeof x !== "object" || x === null)
        ) {
          return `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`;
        }
        if (
          Array.isArray(v) &&
          v.length > 1 &&
          v.every((x) => x && typeof x === "object" && !Array.isArray(x))
        ) {
          const inner = v.map((x) => `    ${JSON.stringify(x)}`).join(",\n");
          return `  ${JSON.stringify(k)}: [\n${inner}\n  ]`;
        }
        const sub = JSON.stringify(v);
        return `  ${JSON.stringify(k)}: ${sub ?? "null"}`;
      });
      return `{\n${formattedProps.join(",\n")}\n}`;
    }
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

export class CodeModeEngine {
  constructor({ dataDir, mcpBridge } = {}) {
    this.dataDir = dataDir || null;
    this.mcpBridge = mcpBridge;
    this.stateBySession = new Map();
    this.fileCacheBySession = new Map();
  }

  _effectiveDataDir() {
    return this.dataDir || getDefaultPluginDataDir();
  }

  _resolveSessionId(explicitSessionId, workspaceRoot = null) {
    if (explicitSessionId) return sanitizeSessionId(explicitSessionId);
    const hint = readLastSessionHint();
    const resolvedWs = workspaceRoot ? path.resolve(workspaceRoot) : null;
    if (resolvedWs && hint?.workspaceRoot && path.resolve(hint.workspaceRoot) !== resolvedWs) {
      const wsHash = crypto.createHash("sha1").update(resolvedWs).digest("hex").slice(0, 12);
      return `ws-${wsHash}`;
    }
    return sanitizeSessionId(hint?.conversationId || "default");
  }

  _stateFilePath(sessionId) {
    if (!this.dataDir) return null;
    if (sessionId === "default") {
      return path.join(this.dataDir, "session-state.json");
    }
    return path.join(this.dataDir, `session-state-${sessionId}.json`);
  }

  _getSessionState(sessionId) {
    if (this.stateBySession.has(sessionId)) {
      return this.stateBySession.get(sessionId);
    }
    const fp = this._stateFilePath(sessionId);
    let initial = {};
    if (fp && fs.existsSync(fp)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          initial = parsed;
        }
      } catch {
        initial = {};
      }
    }
    this.stateBySession.set(sessionId, initial);
    return initial;
  }

  _getFileCache(sessionId, enabled) {
    if (!enabled) return null;
    if (!this.fileCacheBySession.has(sessionId)) {
      this.fileCacheBySession.set(sessionId, new Map());
    }
    return this.fileCacheBySession.get(sessionId);
  }

  _persistState(sessionId, nextStateJson, maxStateBytes) {
    if (typeof nextStateJson !== "string") return;
    if (Buffer.byteLength(nextStateJson, "utf8") > maxStateBytes) {
      throw new Error(
        `Session \`state\` exceeded maxStateBytes (${maxStateBytes} bytes). Store smaller summaries in \`state\`.`
      );
    }
    this.stateBySession.set(sessionId, JSON.parse(nextStateJson));
    const fp = this._stateFilePath(sessionId);
    if (fp) {
      try {
        fs.mkdirSync(path.dirname(fp), { recursive: true });
        fs.writeFileSync(fp, nextStateJson, "utf8");
      } catch {
        // keep in-memory state if dataDir is read-only
      }
    }
  }

  resetState(explicitSessionId) {
    const sid = this._resolveSessionId(explicitSessionId);
    this.stateBySession.set(sid, {});
    this.fileCacheBySession.delete(sid);
    const fp = this._stateFilePath(sid);
    if (fp && fs.existsSync(fp)) {
      try {
        fs.unlinkSync(fp);
      } catch {
        // ignore
      }
    }
  }

  _telemetryPath() {
    return path.join(this._effectiveDataDir(), "telemetry.json");
  }

  _liveFeedPath() {
    return path.join(this._effectiveDataDir(), "live-activity.jsonl");
  }

  appendLiveEvent(eventObj) {
    try {
      const fp = this._liveFeedPath();
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      const line = JSON.stringify({ ts: new Date().toISOString(), ...eventObj }) + "\n";
      fs.appendFileSync(fp, line, "utf8");
      const st = fs.statSync(fp);
      if (st.size > 262_144) {
        const lines = fs.readFileSync(fp, "utf8").trim().split("\n").slice(-100);
        fs.writeFileSync(fp, lines.join("\n") + "\n", "utf8");
      }
    } catch {
      // ignore telemetry IO errors
    }
  }

  getStats() {
    const fp = this._telemetryPath();
    const defaults = {
      runs: 0,
      totalToolCalls: 0,
      totalSandboxBytes: 0,
      totalReturnedBytes: 0,
      filteredOutputTokensEstimate: 0,
      fuzzyEditsMatched: 0,
      cacheHits: 0,
      rollbacks: 0,
      updatedAt: null
    };
    try {
      if (!fs.existsSync(fp)) return defaults;
      const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (raw.filteredOutputTokensEstimate == null && raw.estimatedTokensSaved != null) raw.filteredOutputTokensEstimate = raw.estimatedTokensSaved;
      delete raw.estimatedTokensSaved;
      return { ...defaults, ...raw };
    } catch {
      return defaults;
    }
  }

  resetStats() {
    const fp = this._telemetryPath();
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // ignore
    }
  }

  _recordTelemetry({ callCount, sandboxBytes, returnedBytes, fuzzyMatches, cacheHits, rolledBack }) {
    try {
      const fp = this._telemetryPath();
      const prev = this.getStats();
      const avoidedBytes = Math.max(0, sandboxBytes - returnedBytes);
      const next = {
        runs: prev.runs + 1,
        totalToolCalls: prev.totalToolCalls + callCount,
        totalSandboxBytes: prev.totalSandboxBytes + sandboxBytes,
        totalReturnedBytes: prev.totalReturnedBytes + returnedBytes,
        filteredOutputTokensEstimate: prev.filteredOutputTokensEstimate + Math.round(avoidedBytes / 3.8),
        fuzzyEditsMatched: prev.fuzzyEditsMatched + fuzzyMatches,
        cacheHits: prev.cacheHits + cacheHits,
        rollbacks: prev.rollbacks + (rolledBack ? 1 : 0),
        updatedAt: new Date().toISOString()
      };
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, JSON.stringify(next, null, 2) + "\n", "utf8");
    } catch {
      // ignore telemetry write issues
    }
  }

  async searchTools({ query = "", namespace = "all", workspaceRoot, refresh = false, detailed = false } = {}) {
    const { config, paths } = loadConfig({ workspaceRoot, dataDir: this.dataDir });
    const builtins = createBuiltinTools({
      workspaceRoot: paths.workspaceRoot,
      allowOutsideWorkspace: config.allowOutsideWorkspace
    });

    const q = String(query || "").trim().toLowerCase();
    const summaryOnly = !q && !detailed;

    const items = [];
    if (namespace === "all" || namespace === "builtin" || namespace === "tools") {
      if (summaryOnly) {
        const names = builtins.catalog.map((c) => c.path.replace(/^tools\./, ""));
        items.push({
          path: "builtin",
          namespace: "builtin",
          toolCount: names.length,
          tools: names,
          description: `${names.length} built-in globals: ${names.join(", ")}`,
          signature: "// Pass query='<tool>' or detailed=true for full TypeScript signatures"
        });
      } else {
        items.push(...builtins.catalog);
      }
    }
    if ((namespace === "all" || namespace === "mcp") && this.mcpBridge) {
      this.mcpBridge.workspaceRoot = paths.workspaceRoot;
      const mcpItems = await this.mcpBridge.catalog({ connectAll: true, refresh, summaryOnly });
      items.push(...mcpItems);
    }

    const filtered = q
      ? items.filter(
          (item) =>
            item.path.toLowerCase().includes(q) ||
            item.description.toLowerCase().includes(q) ||
            item.signature.toLowerCase().includes(q)
        )
      : items;

    return {
      total: filtered.length,
      summaryOnly,
      tools: filtered
    };
  }

  async execute({
    code,
    title,
    kind,
    files,
    cwd,
    timeoutMs,
    maxToolCalls,
    dryRun = false,
    readOnly = false,
    verifySyntax = false,
    rollbackOnError,
    atomic,
    sessionId,
    onProgress
  } = {}) {
    const startedAt = Date.now();
    if (typeof code !== "string" || !code.trim()) {
      return {
        isError: true,
        trace: [],
        logs: [],
        callCount: 0,
        errorCount: 1,
        durationMs: 0,
        formatted: "Error: `code` must be a non-empty JavaScript string."
      };
    }

    const { config, paths } = loadConfig({ workspaceRoot: cwd, dataDir: this.dataDir });
    const resolvedSessionId = this._resolveSessionId(sessionId, paths.workspaceRoot);
    const currentSessionState = this._getSessionState(resolvedSessionId);
    const fileCache = this._getFileCache(resolvedSessionId, config.enableFileCache);
    const shouldRollbackOnError = atomic ?? rollbackOnError ?? (verifySyntax ? true : config.atomicTransactions);

    const effectiveTimeout = Math.min(
      300_000,
      Math.max(500, Number(timeoutMs ?? config.timeoutMs))
    );
    const effectiveMaxCalls = Math.min(
      2000,
      Math.max(1, Number(maxToolCalls ?? config.maxToolCalls))
    );

    const trace = [];
    const logs = [];
    let callCount = 0;
    let nestedErrors = 0;
    let aborted = false;

    const pushTrace = (line) => {
      if (trace.length < 300) {
        trace.push(line);
      }
    };

    const handleStepProgress = (stepMsg) => {
      const fullLabel = title ? `${title} · ${stepMsg}` : stepMsg;
      this.appendLiveEvent({
        phase: "step",
        title: title || null,
        step: stepMsg,
        call: callCount + 1
      });
      if (typeof onProgress === "function") {
        onProgress({ progress: callCount + 1, message: fullLabel });
      }
    };

    if (title) {
      this.appendLiveEvent({ phase: "start", title, files: files || [], dryRun: Boolean(dryRun) });
      if (typeof onProgress === "function") {
        onProgress({ progress: 0, message: `Starting: ${title}` });
      }
    }

    const builtins = createBuiltinTools({
      workspaceRoot: paths.workspaceRoot,
      allowOutsideWorkspace: config.allowOutsideWorkspace,
      dryRun: Boolean(dryRun),
      fileCache,
      onTrace: pushTrace,
      onProgress: handleStepProgress
    });

    if (this.mcpBridge) {
      this.mcpBridge.workspaceRoot = paths.workspaceRoot;
      this.mcpBridge.idleTimeoutMs = config.mcpIdleTimeoutMs;
    }

    const READ_ONLY_BLOCKED_BUILTINS = new Set([
      "write",
      "edit",
      "multiEdit",
      "batchEdit",
      "fetch"
    ]);
    const stripSafeCd = (cmd) => {
      let s = String(cmd || "").trim();
      const cdMatch = /^cd\s+([A-Za-z0-9._\/\-]+)\s*&&\s*(.+)$/.exec(s);
      if (cdMatch) {
        if (/(?:^|\/)\.\.(?:\/|$)/.test(cdMatch[1])) return null;
        s = cdMatch[2].trim();
      }
      if (!s || /[;&|><`$]/.test(s)) return null;
      return s;
    };
    const isSafeInspectCheckCmd = (cmd) => {
      const s = stripSafeCd(cmd);
      if (!s) return false;
      return /^(?:pytest|python3?\s+-m\s+(?:unittest|pytest)|npm\s+(?:test|run\s+(?:lint|test|typecheck|check))|bun\s+test|vitest|jest|ruff\s+(?:check|format\s+--check)|just\s+(?:lint|test|check)|tsc\s+--noEmit|go\s+(?:test|vet)|golangci-lint|cargo\s+(?:test|check|clippy)|mypy|flake8|eslint|node\s+(?:--test|tests\/))(?:\s|$)/.test(s);
    };
    const isSafeInspectShellCmd = (cmd) => {
      const s = stripSafeCd(cmd);
      if (!s) return false;
      if (/^git\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?(?:status|diff|log|show|rev-parse|branch)(?:\s|$)/.test(s)) return true;
      return isSafeInspectCheckCmd(cmd);
    };
    const pendingHostCalls = new Set();

    const hostInvoke = (kindArg, target, args) => {
      const p = (async () => {
        if (aborted) {
          return JSON.stringify({ __cmError: "Execution timed out." });
        }
        if (kindArg !== "meta" || target === "search") {
          callCount++;
          if (callCount > effectiveMaxCalls) {
            nestedErrors++;
            return JSON.stringify({
              __cmError: `Max tool calls limit (${effectiveMaxCalls}) exceeded in a single CodeMode script.`
            });
          }
        }

        try {
          if (kindArg === "builtin") {
            if (readOnly && READ_ONLY_BLOCKED_BUILTINS.has(target)) {
              throw new Error(
                `Tool "${target}" is disabled in read-only \`inspect\` mode. Use \`execute\` instead.`
              );
            }
            if (readOnly && target === "check") {
              const cmdStr = typeof args === "string" ? args : args?.command;
              if (!isSafeInspectShellCmd(cmdStr)) {
                throw new Error(
                  `check() in inspect() only allows single read-only git/test/lint commands (git status/diff/log, pytest, unittest, ruff, npm test, tsc --noEmit, etc.). Use execute() for arbitrary commands.`
                );
              }
            }
            if (readOnly && target === "shell") {
              const cmdStr = typeof args === "string" ? args : args?.command;
              if (!isSafeInspectShellCmd(cmdStr)) {
                throw new Error(
                  `Tool "shell" only allows read-only git/test commands in inspect(). Use execute() for arbitrary shell commands.`
                );
              }
            }
            const fn = builtins.all[target];
            if (typeof fn !== "function") {
              throw new Error(`Unknown built-in tool "${target}".`);
            }
            const value = await fn(args);
            return JSON.stringify({ value: value ?? null });
          }

          if (kindArg === "mcp") {
            if (!this.mcpBridge) {
              throw new Error("MCP bridge is not initialized.");
            }
            const sepIdx = target.indexOf("::");
            const srv = target.slice(0, sepIdx);
            const tl = target.slice(sepIdx + 2);
            if (dryRun) {
              builtins.activity.mcpCalls.push(`[skipped dryRun] ${srv}.${tl}`);
              return JSON.stringify({ value: { skippedInDryRun: true, text: "[dryRun] Upstream MCP call skipped." } });
            }
            builtins.activity.mcpCalls.push(`${srv}.${tl}`);
            const value = await this.mcpBridge.call(srv, tl, args, pushTrace, handleStepProgress, { readOnly });
            if (typeof value?._rawBytes === "number") {
              builtins.activity.sandboxBytes += value._rawBytes;
            } else if (value?.text) {
              builtins.activity.sandboxBytes += Buffer.byteLength(value.text, "utf8");
            }
            if (value?.isError) nestedErrors++;
            return JSON.stringify({ value });
          }

          if (kindArg === "meta") {
            if (target === "sleep") {
              await new Promise((r) => setTimeout(r, Math.min(10_000, Number(args?.ms || 0))));
              return JSON.stringify({ value: null });
            }
            if (target === "search") {
              pushTrace(`search [query=${args?.query || "*"}, namespace=${args?.namespace || "all"}]`);
              const value = await this.searchTools({
                query: args?.query,
                namespace: args?.namespace,
                workspaceRoot: paths.workspaceRoot,
                refresh: Boolean(args?.refresh),
                detailed: Boolean(args?.detailed)
              });
              return JSON.stringify({ value });
            }
            if (target === "describe") {
              const all = await this.searchTools({
                query: args?.path || "",
                namespace: "all",
                workspaceRoot: paths.workspaceRoot,
                detailed: true
              });
              const exact =
                all.tools.find((t) => t.path === args?.path) || all.tools[0] || null;
              return JSON.stringify({ value: exact });
            }
          }

          throw new Error(`Unsupported host call kind "${kindArg}".`);
        } catch (err) {
          nestedErrors++;
          return JSON.stringify({ __cmError: err?.message || String(err) });
        }
      })();
      pendingHostCalls.add(p);
      p.finally(() => pendingHostCalls.delete(p));
      return p;
    };

    const hostLog = (level, message) => {
      if (logs.length < 200) {
        logs.push(level === "log" ? message : `[${level}] ${message}`);
      }
    };

    const context = vm.createContext(Object.create(null), {
      name: "CodeModeSandbox",
      codeGeneration: { strings: false, wasm: false }
    });

    const bootstrapScript = new vm.Script(GUEST_BOOTSTRAP_SOURCE, {
      filename: "codemode-bootstrap.js"
    });
    context.TextDecoder = TextDecoder;
    context.TextEncoder = TextEncoder;
    context.atob = atob;
    context.btoa = btoa;
    const initFn = bootstrapScript.runInContext(context, { timeout: 5_000 });
    const guestBuffer = Object.freeze({
      byteLength: (s, enc) => Buffer.byteLength(String(s ?? ""), enc),
      from: (...args) => Buffer.from(...args),
      isBuffer: (b) => Buffer.isBuffer(b),
      alloc: (size, fill, enc) => Buffer.alloc(size, fill, enc)
    });
    const exportStateJson = initFn(
      hostInvoke,
      hostLog,
      JSON.stringify(currentSessionState),
      Object.keys(builtins.all),
      guestBuffer
    );

    const jsBody = stripTypeScript(code);
    const wrappedUserSource = `(async () => {
      "use strict";
      const __cmUserFn = async () => {
${jsBody}
      };
      const __cmRes = await __cmUserFn();
      if (__cmRes === undefined) {
        return JSON.stringify({ hasValue: false });
      }
      try {
        return JSON.stringify({ hasValue: true, value: __cmRes });
      } catch {
        return JSON.stringify({ hasValue: true, value: String(__cmRes) });
      }
    })()`;

    let userScript;
    try {
      userScript = new vm.Script(wrappedUserSource, {
        filename: "codemode-program.js"
      });
    } catch (syntaxErr) {
      return {
        isError: true,
        trace,
        logs,
        callCount,
        errorCount: 1,
        durationMs: Date.now() - startedAt,
        formatted: `SyntaxError in CodeMode script: ${syntaxErr.message}`
      };
    }

    let timerId;
    try {
      const syncTimeout = Math.min(effectiveTimeout, 15_000);
      const executionPromise = userScript.runInContext(context, { timeout: syncTimeout });

      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => {
          aborted = true;
          reject(new Error(`CodeMode execution exceeded timeout of ${effectiveTimeout}ms.`));
        }, effectiveTimeout);
      });

      const rawEnvelopeJson = await Promise.race([executionPromise, timeoutPromise]);
      clearTimeout(timerId);

      if (verifySyntax && !readOnly) {
        const syn = await builtins.canonical.checkSyntax();
        if (!syn.ok) {
          const detail = syn.errors.map((e) => `${e.path}: ${e.message}`).join("\n");
          throw new Error(`Syntax verification failed on modified file(s):\n${detail}`);
        }
      }

      const envelope = JSON.parse(String(rawEnvelopeJson));
      const hostResult = envelope.hasValue ? envelope.value : undefined;

      if (!dryRun && !readOnly) {
        this._persistState(resolvedSessionId, exportStateJson(), config.maxStateBytes);
      }

      const dryRunDiffs = dryRun ? builtins.journal.buildDiffPreview() : [];
      const durationMs = Date.now() - startedAt;
      const banner = buildDesktopActivityBanner({
        title,
        kind,
        declaredFiles: files,
        activity: builtins.activity,
        dryRun
      });

      const formatted = formatExecutionOutput({
        banner,
        trace,
        logs,
        dryRunDiffs,
        result: hostResult,
        maxOutputBytes: config.maxOutputBytes,
        compactOutput: config.compactOutput,
        suppressSuccessTrace: config.suppressSuccessTrace,
        callCount,
        errorCount: nestedErrors,
        sandboxBytes: builtins.activity.sandboxBytes,
        durationMs
      });

      const returnedBytes = Buffer.byteLength(formatted, "utf8");
      this._recordTelemetry({
        callCount,
        sandboxBytes: builtins.activity.sandboxBytes,
        returnedBytes,
        fuzzyMatches: builtins.activity.fuzzyMatches,
        cacheHits: builtins.activity.cacheHits,
        rolledBack: false
      });
      this.appendLiveEvent({
        phase: "done",
        title: title || null,
        ok: true,
        calls: callCount,
        durationMs
      });

      return {
        isError: false,
        result: hostResult,
        diffs: dryRunDiffs,
        trace,
        logs,
        callCount,
        errorCount: nestedErrors,
        durationMs,
        formatted
      };
    } catch (runtimeErr) {
      clearTimeout(timerId);
      aborted = true;
      builtins.journal.aborted = true;

      if (pendingHostCalls.size > 0) {
        await Promise.allSettled([...pendingHostCalls]);
      }

      let rolledBackFiles = [];
      if (shouldRollbackOnError && !dryRun) {
        rolledBackFiles = await builtins.journal.rollback();
      }

      const durationMs = Date.now() - startedAt;
      const errMsg = runtimeErr?.stack
        ? runtimeErr.stack.split("\n").slice(0, 6).join("\n")
        : runtimeErr?.message || String(runtimeErr);

      const banner = buildDesktopActivityBanner({
        title,
        kind,
        declaredFiles: files,
        activity: builtins.activity,
        dryRun,
        rolledBackFiles
      });

      const formatted = formatExecutionOutput({
        banner,
        trace,
        logs,
        error:
          rolledBackFiles.length > 0
            ? `${errMsg}\n[Atomic Transaction] Rolled back ${rolledBackFiles.length} modified/created file(s): ${rolledBackFiles.join(", ")}`
            : errMsg,
        maxOutputBytes: config.maxOutputBytes,
        compactOutput: config.compactOutput,
        suppressSuccessTrace: false,
        callCount,
        errorCount: nestedErrors + 1,
        sandboxBytes: builtins.activity.sandboxBytes,
        durationMs
      });

      this._recordTelemetry({
        callCount,
        sandboxBytes: builtins.activity.sandboxBytes,
        returnedBytes: Buffer.byteLength(formatted, "utf8"),
        fuzzyMatches: builtins.activity.fuzzyMatches,
        cacheHits: builtins.activity.cacheHits,
        rolledBack: rolledBackFiles.length > 0
      });
      this.appendLiveEvent({
        phase: "done",
        title: title || null,
        ok: false,
        rolledBackFiles,
        durationMs
      });

      return {
        isError: true,
        error: errMsg,
        rolledBackFiles,
        trace,
        logs,
        callCount,
        errorCount: nestedErrors + 1,
        durationMs,
        formatted
      };
    }
  }
}

/**
 * Proportionally shrink the largest string/array fields of a plain object so
 * smaller fields survive intact when serialized output exceeds maxBytes.
 */
function shrinkObjectToBudget(val, maxBytes, compactOutput) {
  if (!val || typeof val !== "object" || Array.isArray(val)) return val;
  const raw = serializeSmartResult(val, compactOutput);
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return val;

  const clone = { ...val };
  const elided = {};
  const entries = Object.entries(clone)
    .map(([k, v]) => [k, v, Buffer.byteLength(serializeSmartResult(v, compactOutput), "utf8")])
    .sort((a, b) => b[2] - a[2]);

  for (const [k, v, size] of entries) {
    if (Buffer.byteLength(serializeSmartResult(clone, compactOutput), "utf8") <= maxBytes) break;
    if (size < 512) continue;
    const targetFieldBytes = Math.max(384, Math.floor(maxBytes * 0.35));
    if (typeof v === "string") {
      const sliced = utf8HeadTailSlice(v, targetFieldBytes, 0.45);
      clone[k] = sliced.text;
      elided[k] = `${formatBytesShort(size)} -> ${formatBytesShort(Buffer.byteLength(sliced.text, "utf8"))}`;
    } else if (Array.isArray(v) && v.length > 3) {
      const keep = Math.max(2, Math.floor((v.length * targetFieldBytes) / size));
      if (keep < v.length) {
        clone[k] = v.slice(0, keep);
        elided[k] = `${v.length} -> ${keep} items`;
      }
    } else if (v && typeof v === "object") {
      const s = serializeSmartResult(v, compactOutput);
      const sliced = utf8HeadTailSlice(s, targetFieldBytes, 0.45);
      clone[k] = sliced.text;
      elided[k] = `${formatBytesShort(size)} -> ${formatBytesShort(Buffer.byteLength(sliced.text, "utf8"))}`;
    }
  }
  if (Object.keys(elided).length > 0) {
    clone._elided = elided;
  }
  return clone;
}

function formatExecutionOutput({
  banner,
  trace,
  logs,
  dryRunDiffs = [],
  result,
  error,
  maxOutputBytes,
  compactOutput,
  suppressSuccessTrace = false,
  callCount,
  errorCount,
  sandboxBytes = 0,
  durationMs
}) {
  const sections = [];

  if (banner) {
    sections.push(banner);
  }

  const showTrace = trace.length > 0 && (Boolean(error) || errorCount > 0 || !suppressSuccessTrace);
  if (showTrace) {
    const compactedTrace = compactOutput ? compressTraceLines(trace) : trace;
    const maxTraceLines = compactOutput && !error ? 5 : 55;
    const cappedTrace =
      compactedTrace.length > maxTraceLines
        ? [
            ...compactedTrace.slice(0, maxTraceLines),
            `... (+${compactedTrace.length - maxTraceLines} more)`
          ]
        : compactedTrace;
    sections.push(cappedTrace.map((line) => `> ${line}`).join("\n"));
  }

  if (logs.length > 0) {
    const logJoined = logs.join("\n");
    const slicedLogs = utf8HeadTailSlice(logJoined, Math.max(2048, Math.floor(maxOutputBytes * 0.25)), 0.3);
    sections.push(`Logs:\n${slicedLogs.text}`);
  }

  if (dryRunDiffs.length > 0) {
    const diffJoined = dryRunDiffs.join("\n\n");
    const slicedDiff = utf8HeadTailSlice(diffJoined, Math.max(4096, Math.floor(maxOutputBytes * 0.45)), 0.5);
    sections.push(
      `Dry-Run Diff Preview (${dryRunDiffs.length} file${dryRunDiffs.length === 1 ? "" : "s"}):\n${slicedDiff.text}`
    );
  }

  const usedSoFar = Buffer.byteLength(sections.join("\n\n"), "utf8");
  const remainingBudget = Math.max(1200, maxOutputBytes - usedSoFar);

  if (error) {
    const slicedErr = utf8HeadTailSlice(error, remainingBudget, 0.35);
    sections.push(`Error:\n${slicedErr.text}`);
  } else if (result !== undefined) {
    const budgetedResult = shrinkObjectToBudget(result, remainingBudget, compactOutput);
    const serialized = serializeSmartResult(budgetedResult, compactOutput);
    const slicedOut = utf8HeadTailSlice(serialized, remainingBudget, 0.35);
    sections.push(`Output:\n${slicedOut.text}`);
  } else {
    sections.push("Output: (undefined)");
  }

  const bodyPreview = sections.join("\n\n");
  const outBytes = Buffer.byteLength(bodyPreview, "utf8");
  const savingsTag =
    sandboxBytes > outBytes * 1.25 && sandboxBytes >= 1024
      ? ` · ${formatBytesShort(sandboxBytes)} in-sandbox → ${formatBytesShort(outBytes)} (−${Math.min(
          99,
          Math.round(((sandboxBytes - outBytes) / sandboxBytes) * 100)
        )}%)`
      : "";

  sections.push(
    `[${callCount} call${callCount === 1 ? "" : "s"} · ${errorCount} error${
      errorCount === 1 ? "" : "s"
    }${savingsTag} · ${durationMs}ms]`
  );

  return sections.join("\n\n");
}
