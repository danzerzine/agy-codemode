import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { getDefaultPluginDataDir, loadConfig, readLastSessionHint } from "./config.mjs";
import { createBuiltinTools, utf8SafeSlice } from "./tools-builtin.mjs";
import { stripTypeScript } from "./ts-strip.mjs";

const GUEST_BOOTSTRAP_SOURCE = `
(function(__hostInvoke, __hostLog, __initialStateJson, __builtinNames) {
  "use strict";

  const state = JSON.parse(__initialStateJson);

  function cloneToHost(val) {
    if (val === undefined) return undefined;
    return JSON.parse(JSON.stringify(val));
  }

  async function invokeBuiltin(name, input) {
    const rawJson = await __hostInvoke("builtin", name, cloneToHost(input));
    const res = JSON.parse(rawJson);
    if (res && res.__cmError) {
      throw new Error(res.__cmError);
    }
    return res.value;
  }

  async function mcpCall(server, tool, args) {
    const rawJson = await __hostInvoke("mcp", String(server) + "::" + String(tool), cloneToHost(args || {}));
    const res = JSON.parse(rawJson);
    if (res && res.__cmError) {
      throw new Error(res.__cmError);
    }
    return res.value;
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

  const tools = Object.create(null);
  for (const name of __builtinNames) {
    const fn = (input) => invokeBuiltin(name, input);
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
    readMany: tools.readMany,
    outline: tools.outline,
    write: tools.write,
    edit: tools.edit,
    multiEdit: tools.multiEdit,
    list: tools.list,
    glob: tools.glob,
    grep: tools.grep,
    shell: tools.shell,
    bash: tools.shell,
    fetch: tools.fetch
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

export function buildDesktopActivityBanner({ title, declaredFiles, activity, dryRun, rolledBackFiles }) {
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
  if (!cleanTitle && parts.length === 0) return "";
  const head = cleanTitle ? `[CodeMode · ${cleanTitle}]` : "[CodeMode]";
  return parts.length > 0 ? `${head} ${parts.join(" · ")}` : head;
}

export function compressTraceLines(trace) {
  if (trace.length <= 6) return trace;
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
    if (runLen >= 5) {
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
    // Compact arrays of flat objects to 1 object per line (saves 25-40% tokens vs null, 2)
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
      estimatedTokensSaved: 0,
      fuzzyEditsMatched: 0,
      cacheHits: 0,
      rollbacks: 0,
      updatedAt: null
    };
    try {
      if (!fs.existsSync(fp)) return defaults;
      return { ...defaults, ...JSON.parse(fs.readFileSync(fp, "utf8")) };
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
        estimatedTokensSaved: prev.estimatedTokensSaved + Math.round(avoidedBytes / 3.8),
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

  async searchTools({ query = "", namespace = "all", workspaceRoot, refresh = false } = {}) {
    const { config, paths } = loadConfig({ workspaceRoot, dataDir: this.dataDir });
    const builtins = createBuiltinTools({
      workspaceRoot: paths.workspaceRoot,
      allowOutsideWorkspace: config.allowOutsideWorkspace
    });

    const items = [];
    if (namespace === "all" || namespace === "builtin" || namespace === "tools") {
      items.push(...builtins.catalog);
    }
    if ((namespace === "all" || namespace === "mcp") && this.mcpBridge) {
      this.mcpBridge.workspaceRoot = paths.workspaceRoot;
      const mcpItems = await this.mcpBridge.catalog({ connectAll: true, refresh });
      items.push(...mcpItems);
    }

    const q = String(query || "").trim().toLowerCase();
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
      tools: filtered
    };
  }

  async execute({
    code,
    title,
    files,
    cwd,
    timeoutMs,
    maxToolCalls,
    dryRun = false,
    readOnly = false,
    rollbackOnError,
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
    const shouldRollbackOnError = rollbackOnError ?? config.atomicTransactions;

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
      "shell",
      "fetch"
    ]);
    const pendingHostCalls = new Set();

    const hostInvoke = (kind, target, args) => {
      const p = (async () => {
        if (aborted) {
          return JSON.stringify({ __cmError: "Execution timed out." });
        }
        if (kind !== "meta" || target === "search") {
          callCount++;
          if (callCount > effectiveMaxCalls) {
            nestedErrors++;
            return JSON.stringify({
              __cmError: `Max tool calls limit (${effectiveMaxCalls}) exceeded in a single CodeMode script.`
            });
          }
        }

        try {
          if (kind === "builtin") {
            if (readOnly && READ_ONLY_BLOCKED_BUILTINS.has(target)) {
              throw new Error(
                `Tool "${target}" is disabled in read-only \`inspect\` mode. Use \`edit_files\`, \`run_checks\`, or \`execute\` instead.`
              );
            }
            const fn = builtins.all[target];
            if (typeof fn !== "function") {
              throw new Error(`Unknown built-in tool "${target}".`);
            }
            const value = await fn(args);
            return JSON.stringify({ value: value ?? null });
          }

          if (kind === "mcp") {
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
          if (value?.text) {
            builtins.activity.sandboxBytes += Buffer.byteLength(value.text, "utf8");
          }
          if (value?.isError) nestedErrors++;
          return JSON.stringify({ value });
        }

        if (kind === "meta") {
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
              refresh: Boolean(args?.refresh)
            });
            return JSON.stringify({ value });
          }
          if (target === "describe") {
            const all = await this.searchTools({
              query: args?.path || "",
              namespace: "all",
              workspaceRoot: paths.workspaceRoot
            });
            const exact =
              all.tools.find((t) => t.path === args?.path) || all.tools[0] || null;
            return JSON.stringify({ value: exact });
          }
        }

        throw new Error(`Unsupported host call kind "${kind}".`);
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
    const initFn = bootstrapScript.runInContext(context, { timeout: 5_000 });
    const exportStateJson = initFn(
      hostInvoke,
      hostLog,
      JSON.stringify(currentSessionState),
      Object.keys(builtins.all)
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

      const envelope = JSON.parse(String(rawEnvelopeJson));
      const hostResult = envelope.hasValue ? envelope.value : undefined;

      if (!dryRun && !readOnly) {
        this._persistState(resolvedSessionId, exportStateJson(), config.maxStateBytes);
      }

      const dryRunDiffs = dryRun ? builtins.journal.buildDiffPreview() : [];
      const durationMs = Date.now() - startedAt;
      const banner = buildDesktopActivityBanner({
        title,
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

function formatExecutionOutput({
  banner,
  trace,
  logs,
  dryRunDiffs = [],
  result,
  error,
  maxOutputBytes,
  compactOutput,
  callCount,
  errorCount,
  sandboxBytes = 0,
  durationMs
}) {
  const sections = [];

  if (banner) {
    sections.push(banner);
  }

  if (trace.length > 0) {
    const compactedTrace = compactOutput ? compressTraceLines(trace) : trace;
    const maxTraceLines = compactOutput && !error ? 8 : 55;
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
    const slicedLogs = utf8SafeSlice(logJoined, Math.max(4096, Math.floor(maxOutputBytes * 0.25)));
    sections.push(
      `Logs:\n${slicedLogs.text}${slicedLogs.truncated ? "\n...[Logs truncated]" : ""}`
    );
  }

  if (dryRunDiffs.length > 0) {
    const diffJoined = dryRunDiffs.join("\n\n");
    const slicedDiff = utf8SafeSlice(diffJoined, Math.max(8192, Math.floor(maxOutputBytes * 0.45)));
    sections.push(
      `Dry-Run Diff Preview (${dryRunDiffs.length} file${dryRunDiffs.length === 1 ? "" : "s"}):\n${
        slicedDiff.text
      }${slicedDiff.truncated ? "\n...[Diff preview truncated]" : ""}`
    );
  }

  // Reserve budget for header/trace/footer so total response stays strictly bounded
  const usedSoFar = Buffer.byteLength(sections.join("\n\n"), "utf8");
  const remainingBudget = Math.max(2048, maxOutputBytes - usedSoFar);

  if (error) {
    const slicedErr = utf8SafeSlice(error, remainingBudget);
    sections.push(`Error:\n${slicedErr.text}`);
  } else if (result !== undefined) {
    const serialized = serializeSmartResult(result, compactOutput);
    const slicedOut = utf8SafeSlice(serialized, remainingBudget);
    const outText = slicedOut.truncated
      ? `${slicedOut.text}\n...[Truncated at ${remainingBudget} bytes (UTF-8 safe); filter/slice inside your CodeMode script to return less data]`
      : slicedOut.text;
    sections.push(`Output:\n${outText}`);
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
