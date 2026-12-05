#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, saveConfig } from "./lib/config.mjs";
import { CodeModeEngine } from "./lib/engine.mjs";
import { McpBridge } from "./lib/mcp-bridge.mjs";

const __filename = fileURLToPath(import.meta.url);

function parseCliArgs(argv) {
  let dataDir = process.env.PLUGIN_DATA || null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--data-dir" && argv[i + 1]) {
      dataDir = path.resolve(argv[i + 1]);
      i++;
    }
  }
  return { dataDir };
}

const { dataDir } = parseCliArgs(process.argv.slice(2));
const mcpBridge = new McpBridge({ selfScriptPath: __filename, dataDir });
const engine = new CodeModeEngine({ dataDir, mcpBridge });

// `tools/list` exposes only `inspect` + `execute` (+ `search`, `configure`) to cut schema overhead in half
// and stop models from splitting edit+check+git across 3 turns, while `tools/call` still accepts legacy aliases.
const EXECUTE_TOOL_NAMES = new Set([
  "inspect",
  "execute",
  "edit_files",
  "run_checks",
  "git_ops"
]);

const LEGACY_KIND_MAP = {
  edit_files: "edit",
  run_checks: "check",
  git_ops: "git"
};

const INSPECT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", description: "Short Desktop label (auto-inferred if omitted)." },
    files: { type: "array", items: { type: "string" }, description: "Optional target paths." },
    code: { type: "string", description: "Async JS/TS batch (top-level await/return)." },
    cwd: { type: "string", description: "Workspace root override (auto-injected by hook)." },
    timeoutMs: { type: "integer", description: "Timeout ms (default 60000)." },
    maxToolCalls: { type: "integer", description: "Max nested calls (default 200)." }
  },
  required: ["code"],
  additionalProperties: false
};

const EXECUTE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    ...INSPECT_INPUT_SCHEMA.properties,
    kind: {
      type: "string",
      enum: ["pipeline", "edit", "check", "git"],
      description: "Optional Desktop badge hint (`pipeline` for read+edit+check in one turn)."
    },
    dryRun: { type: "boolean", description: "Preview unified diffs in memory without disk writes." },
    verifySyntax: {
      type: "boolean",
      description: "Validate syntax of modified JS/TS/JSON files and auto-rollback on error."
    },
    rollbackOnError: { type: "boolean", description: "Rollback modified files on error (default true)." }
  },
  required: ["code"],
  additionalProperties: false
};

const TOOLS_SPEC = [
  {
    name: "inspect",
    annotations: { title: "CodeMode Inspect", readOnlyHint: true, openWorldHint: false },
    description:
      "Read-only JS/TS batch (<1 KB return). APIs: `read(p,opts)->{content,lines}`, `readMany(paths)->{files}`, `readSymbol(p,sym)->{content}`, `outline(p)->{symbols}`, `grep(q,opts)->{matches,files}`, `glob(pat)->string[]`, `list(p)`, `git.status()/diff()/log()`, `check(cmd)`, read-only `mcp.*`.",
    inputSchema: INSPECT_INPUT_SCHEMA
  },
  {
    name: "execute",
    annotations: { title: "CodeMode Execute", readOnlyHint: false, openWorldHint: true },
    description:
      "JS/TS batch runner for edits + tests in 1 turn. APIs: `batchEdit([{path,oldString,newString}])`, `edit(p,old,new)`, `multiEdit({path,edits})`, `write(p,content)`, `check(cmd)`, `shell(cmd)`, `git.*`, `mcp.*`. Opt-in `atomic:true`.",
    inputSchema: EXECUTE_INPUT_SCHEMA
  },
  {
    name: "search",
    annotations: {
      title: "CodeMode Tool Catalog",
      readOnlyHint: true,
      openWorldHint: false
    },
    description:
      "List built-in and upstream MCP tools. Returns a compact index when `query` is omitted; pass `query` or `detailed: true` for full TypeScript signatures.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Substring filter for tool/server name or description (enables full signatures)."
        },
        namespace: {
          type: "string",
          enum: ["all", "builtin", "mcp"],
          description: "Filter source (`all`, `builtin`, `mcp`)."
        },
        detailed: {
          type: "boolean",
          description: "Return full TypeScript call signatures even without `query`."
        },
        refresh: {
          type: "boolean",
          description: "Bypass cached MCP schemas and re-query upstream servers."
        },
        cwd: {
          type: "string",
          description: "Optional workspace root path."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "configure",
    annotations: {
      title: "CodeMode Configure & Stats",
      readOnlyHint: false,
      openWorldHint: false
    },
    description: "Read/update CodeMode config, reset state, or get telemetry.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["hybrid", "smart", "strict", "off"] },
        scope: { type: "string", enum: ["workspace", "global"] },
        hybridReadBudget: { type: "integer", description: "Direct reads/turn (0..10, default 3)." },
        hybridEditBudget: { type: "integer", description: "Direct edits/turn (0..10, default 2)." },
        maxOutputBytes: { type: "integer", description: "Output cap bytes (default 9500)." },
        timeoutMs: { type: "integer", description: "Timeout ms (1000..300000)." },
        maxToolCalls: { type: "integer", description: "Max calls/script (1..2000)." },
        allowOutsideWorkspace: { type: "boolean" },
        atomicTransactions: { type: "boolean", description: "Rollback all files on throw (default false)." },
        compactOutput: { type: "boolean" },
        suppressSuccessTrace: { type: "boolean" },
        stats: { type: "boolean" },
        resetStats: { type: "boolean" },
        resetState: { type: "boolean" },
        cwd: { type: "string" }
      },
      additionalProperties: false
    }
  }
];

let useContentLengthFraming = false;

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    const byteLen = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + "\n");
  }
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function sendProgressNotification(progressToken, progress, message) {
  if (progressToken === undefined || progressToken === null) return;
  sendMessage({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: {
      progressToken,
      progress,
      message
    }
  });
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      const clientProto = params?.protocolVersion;
      const supported = ["2024-11-05", "2025-03-26", "2025-06-18"];
      const negotiated = supported.includes(clientProto) ? clientProto : "2024-11-05";
      sendResult(id, {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false }
        },
        serverInfo: {
          name: "codemode",
          version: "2.0.0"
        }
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS_SPEC });
      return;
    }

    if (method === "resources/list") {
      sendResult(id, { resources: [] });
      return;
    }

    if (method === "prompts/list") {
      sendResult(id, { prompts: [] });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const progressToken = params?._meta?.progressToken;

      if (EXECUTE_TOOL_NAMES.has(toolName)) {
        const out = await engine.execute({
          title: toolArgs.title,
          kind: toolArgs.kind || LEGACY_KIND_MAP[toolName],
          files: toolArgs.files,
          code: toolArgs.code,
          cwd: toolArgs.cwd,
          dryRun: toolArgs.dryRun,
          verifySyntax: Boolean(toolArgs.verifySyntax),
          readOnly: toolName === "inspect",
          rollbackOnError: toolArgs.rollbackOnError,
          timeoutMs: toolArgs.timeoutMs,
          maxToolCalls: toolArgs.maxToolCalls,
          onProgress:
            progressToken !== undefined
              ? ({ progress, message }) => sendProgressNotification(progressToken, progress, message)
              : undefined
        });
        sendResult(id, {
          content: [{ type: "text", text: out.formatted }],
          isError: out.isError
        });
        return;
      }

      if (toolName === "search") {
        const found = await engine.searchTools({
          query: toolArgs.query,
          namespace: toolArgs.namespace,
          workspaceRoot: toolArgs.cwd,
          refresh: Boolean(toolArgs.refresh),
          detailed: Boolean(toolArgs.detailed)
        });
        const lines = found.tools.map((t) =>
          found.summaryOnly
            ? `- ${t.path}: ${t.description}`
            : `- ${t.path}: ${t.signature}\n  ${t.description}`
        );
        const summaryText =
          found.total === 0
            ? "No matching tools found."
            : found.summaryOnly
              ? `Tool index (${found.total} group(s); pass \`query\` or \`detailed: true\` for full signatures):\n\n${lines.join("\n")}`
              : `Found ${found.total} tool(s):\n\n${lines.join("\n\n")}`;
        sendResult(id, {
          content: [{ type: "text", text: summaryText }],
          isError: false
        });
        return;
      }

      if (toolName === "configure") {
        const updates = {};
        for (const k of [
          "mode",
          "hybridReadBudget",
          "hybridEditBudget",
          "maxOutputBytes",
          "timeoutMs",
          "maxToolCalls",
          "allowOutsideWorkspace",
          "atomicTransactions",
          "compactOutput",
          "suppressSuccessTrace"
        ]) {
          if (toolArgs[k] !== undefined) updates[k] = toolArgs[k];
        }
        let savedInfo = null;
        if (Object.keys(updates).length > 0) {
          savedInfo = saveConfig(updates, {
            scope: toolArgs.scope || "workspace",
            workspaceRoot: toolArgs.cwd,
            dataDir
          });
        }
        if (toolArgs.resetState) {
          engine.resetState();
        }
        if (toolArgs.resetStats) {
          engine.resetStats();
        }
        const current = loadConfig({ workspaceRoot: toolArgs.cwd, dataDir });
        const payloadOut = {
          activeConfig: current.config,
          paths: current.paths,
          saved: savedInfo,
          stateReset: Boolean(toolArgs.resetState)
        };
        if (toolArgs.stats !== false) {
          payloadOut.telemetry = engine.getStats();
        }
        sendResult(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify(payloadOut, null, 2)
            }
          ],
          isError: false
        });
        return;
      }

      sendError(id, -32602, `Unknown tool "${toolName}".`);
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err?.message || String(err));
  }
}

let rawBuffer = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
  rawBuffer = Buffer.concat([rawBuffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);

  while (rawBuffer.length > 0) {
    const preview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 32)).toString("utf8");
    if (preview.startsWith("Content-Length:")) {
      useContentLengthFraming = true;
      const headerSep = rawBuffer.indexOf("\r\n\r\n");
      if (headerSep === -1) break;
      const headerStr = rawBuffer.subarray(0, headerSep).toString("utf8");
      const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!m) {
        rawBuffer = rawBuffer.subarray(headerSep + 4);
        continue;
      }
      const len = Number(m[1]);
      const totalNeeded = headerSep + 4 + len;
      if (rawBuffer.length < totalNeeded) break;
      const jsonStr = rawBuffer.subarray(headerSep + 4, totalNeeded).toString("utf8");
      rawBuffer = rawBuffer.subarray(totalNeeded);
      try {
        handleRpc(JSON.parse(jsonStr));
      } catch {
        // ignore malformed frame
      }
      continue;
    }

    const nlIdx = rawBuffer.indexOf(0x0a); // '\n'
    if (nlIdx === -1) break;
    const lineStr = rawBuffer.subarray(0, nlIdx).toString("utf8").trim();
    rawBuffer = rawBuffer.subarray(nlIdx + 1);
    if (!lineStr) continue;
    try {
      handleRpc(JSON.parse(lineStr));
    } catch {
      // ignore non-JSON line
    }
  }
});

const shutdown = () => {
  mcpBridge.closeAll();
  process.exit(0);
};

process.stdin.on("end", shutdown);
// Guest code can leave rejected promises behind; never let them kill the server.
process.on("unhandledRejection", (err) => { try { process.stderr.write(`[codemode] unhandled rejection: ${err?.stack || err}\n`); } catch {} });
process.on("uncaughtException", (err) => { try { process.stderr.write(`[codemode] uncaught exception: ${err?.stack || err}\n`); } catch {} });
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
