import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { loadConfig } from "./config.mjs";
import { createBuiltinTools } from "./tools-builtin.mjs";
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

  // Expose ergonomic globals inside the isolated guest realm
  Object.assign(globalThis, {
    tools,
    codemode: tools,
    mcp,
    mcpCall,
    search,
    describe,
    state,
    sleep,
    console: guestConsole,
    read: tools.read,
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

export class CodeModeEngine {
  constructor({ dataDir, mcpBridge } = {}) {
    this.dataDir = dataDir || null;
    this.mcpBridge = mcpBridge;
    this.sessionState = this._loadInitialState();
  }

  _stateFilePath() {
    return this.dataDir ? path.join(this.dataDir, "session-state.json") : null;
  }

  _loadInitialState() {
    const fp = this._stateFilePath();
    if (!fp) return {};
    try {
      if (!fs.existsSync(fp)) return {};
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  _persistState(nextStateJson, maxStateBytes) {
    if (typeof nextStateJson !== "string") return;
    if (Buffer.byteLength(nextStateJson, "utf8") > maxStateBytes) {
      throw new Error(
        `Session \`state\` exceeded maxStateBytes (${maxStateBytes} bytes). Store smaller summaries in \`state\`.`
      );
    }
    this.sessionState = JSON.parse(nextStateJson);
    const fp = this._stateFilePath();
    if (fp) {
      try {
        fs.mkdirSync(path.dirname(fp), { recursive: true });
        fs.writeFileSync(fp, nextStateJson, "utf8");
      } catch {
        // keep in-memory state if dataDir is read-only
      }
    }
  }

  resetState() {
    this.sessionState = {};
    const fp = this._stateFilePath();
    if (fp && fs.existsSync(fp)) {
      try {
        fs.unlinkSync(fp);
      } catch {
        // ignore
      }
    }
  }

  async searchTools({ query = "", namespace = "all", workspaceRoot } = {}) {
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
      const mcpItems = await this.mcpBridge.catalog({ connectAll: true });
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

  async execute({ code, cwd, timeoutMs, maxToolCalls } = {}) {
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
      if (trace.length < 250) {
        trace.push(line);
      }
    };

    const builtins = createBuiltinTools({
      workspaceRoot: paths.workspaceRoot,
      allowOutsideWorkspace: config.allowOutsideWorkspace,
      onTrace: pushTrace
    });

    if (this.mcpBridge) {
      this.mcpBridge.workspaceRoot = paths.workspaceRoot;
    }

    const hostInvoke = async (kind, target, args) => {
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
          const value = await this.mcpBridge.call(srv, tl, args, pushTrace);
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
              workspaceRoot: paths.workspaceRoot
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
    };

    const hostLog = (level, message) => {
      if (logs.length < 200) {
        logs.push(level === "log" ? message : `[${level}] ${message}`);
      }
    };

    // Create locked-down VM context with codeGeneration.strings disabled to prevent guest `eval`/`new Function` escapes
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
      JSON.stringify(this.sessionState),
      Object.keys(builtins.all)
    );

    const jsBody = stripTypeScript(code);
    // Serialize guest return value inside the confined VM so no guest-realm prototypes cross into host realm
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

      // Persist updated guest `state`
      this._persistState(exportStateJson(), config.maxStateBytes);

      const durationMs = Date.now() - startedAt;
      const formatted = formatExecutionOutput({
        trace,
        logs,
        result: hostResult,
        maxOutputBytes: config.maxOutputBytes,
        callCount,
        errorCount: nestedErrors,
        durationMs
      });

      return {
        isError: false,
        result: hostResult,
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
      const durationMs = Date.now() - startedAt;
      const errMsg = runtimeErr?.stack
        ? runtimeErr.stack.split("\n").slice(0, 5).join("\n")
        : runtimeErr?.message || String(runtimeErr);
      const formatted = formatExecutionOutput({
        trace,
        logs,
        error: errMsg,
        maxOutputBytes: config.maxOutputBytes,
        callCount,
        errorCount: nestedErrors + 1,
        durationMs
      });

      return {
        isError: true,
        error: errMsg,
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
  trace,
  logs,
  result,
  error,
  maxOutputBytes,
  callCount,
  errorCount,
  durationMs
}) {
  const sections = [];

  if (trace.length > 0) {
    sections.push(trace.map((line) => `> ${line}`).join("\n"));
  }

  if (logs.length > 0) {
    sections.push(`Logs:\n${logs.join("\n")}`);
  }

  if (error) {
    sections.push(`Error:\n${error}`);
  } else if (result !== undefined) {
    let serialized;
    if (typeof result === "string") {
      serialized = result;
    } else {
      try {
        serialized = JSON.stringify(result, null, 2);
      } catch {
        serialized = String(result);
      }
    }
    if (Buffer.byteLength(serialized, "utf8") > maxOutputBytes) {
      serialized =
        Buffer.from(serialized, "utf8").subarray(0, maxOutputBytes).toString("utf8") +
        `\n...[Truncated at ${maxOutputBytes} bytes; filter/slice inside your CodeMode script to return less data]`;
    }
    sections.push(`Output:\n${serialized}`);
  } else {
    sections.push("Output: (undefined)");
  }

  sections.push(
    `[${callCount} call${callCount === 1 ? "" : "s"} · ${errorCount} error${
      errorCount === 1 ? "" : "s"
    } · ${durationMs}ms]`
  );

  return sections.join("\n\n");
}
