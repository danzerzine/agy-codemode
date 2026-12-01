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

const EXECUTE_TOOL_NAMES = new Set([
  "inspect",
  "edit_files",
  "run_checks",
  "git_ops",
  "execute"
]);

const EXECUTE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    title: {
      type: "string",
      description:
        "Concise human-readable description for expanded tool logs and output digest (e.g. 'Inspect auth symbols & config' or 'Refactor token verifier & run tests')."
    },
    files: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional list of primary files or directories inspected or modified in this step."
    },
    code: {
      type: "string",
      description:
        "Async JavaScript/TypeScript function body to execute (top-level `await` and `return` supported)."
    },
    cwd: {
      type: "string",
      description: "Optional workspace directory override (defaults to active workspace root)."
    },
    dryRun: {
      type: "boolean",
      description:
        "If true, stages `write`/`edit`/`multiEdit` on an in-memory overlay without modifying disk and returns a unified diff preview."
    },
    rollbackOnError: {
      type: "boolean",
      description:
        "Automatically restore modified/created files if the script throws an unhandled error (defaults to config `atomicTransactions`, true)."
    },
    timeoutMs: {
      type: "integer",
      description: "Optional timeout in milliseconds (default: 60000, max: 300000)."
    },
    maxToolCalls: {
      type: "integer",
      description: "Optional cap on nested tool invocations during this run (default: 200)."
    }
  },
  required: ["code"],
  additionalProperties: false
};

const TOOLS_SPEC = [
  {
    name: "inspect",
    annotations: {
      title: "CodeMode Inspect",
      readOnlyHint: true,
      openWorldHint: false
    },
    description:
      "Strictly read-only CodeMode batch: read files (`read`, `readMany`, `outline`), search (`list`, `glob`, `grep`), and inspect Git state (`git.status`, `git.diff`, `git.log`). Mutations (`write`, `edit`, `multiEdit`), `shell`, `fetch`, and upstream MCP calls are disabled in `inspect` (use `edit_files`, `run_checks`, or `execute` instead).",
    inputSchema: EXECUTE_INPUT_SCHEMA
  },
  {
    name: "edit_files",
    annotations: {
      title: "CodeMode Edit Files",
      readOnlyHint: false,
      openWorldHint: false
    },
    description:
      "Transactional file modification CodeMode batch (`write`, `edit`, `multiEdit`, `dryRun: true` diff preview, automatic rollback on error). Prefer this over `execute` when creating, editing, or refactoring files so Antigravity Desktop displays `edit_files`.",
    inputSchema: EXECUTE_INPUT_SCHEMA
  },
  {
    name: "run_checks",
    annotations: {
      title: "CodeMode Run Checks",
      readOnlyHint: false,
      openWorldHint: true
    },
    description:
      "Run tests, builds, linters, or shell verification pipelines (`shell`) in a CodeMode JS/TS batch. Prefer this over `execute` for command/test turns so Antigravity Desktop displays `run_checks`.",
    inputSchema: EXECUTE_INPUT_SCHEMA
  },
  {
    name: "git_ops",
    annotations: {
      title: "CodeMode Git Ops",
      readOnlyHint: false,
      openWorldHint: false
    },
    description:
      "Inspect or operate on Git (`git.status`, `git.diff`, `git.log`, or `shell('git ...')`) in a CodeMode JS/TS batch. Prefer this over `execute` for Git turns so Antigravity Desktop displays `git_ops`.",
    inputSchema: EXECUTE_INPUT_SCHEMA
  },
  {
    name: "execute",
    annotations: {
      title: "CodeMode Execute",
      readOnlyHint: false,
      openWorldHint: true
    },
    description:
      "General-purpose CodeMode JS/TS runner for mixed multi-phase scripts (e.g., inspect + edit + test in one atomic transaction) with full access to `read`, `readMany`, `outline`, `write`, `edit`, `multiEdit`, `list`, `glob`, `grep`, `git.*`, `shell`, `fetch`, `mcp.<server>.<tool>`, `search`, and `state`. For single-intent turns, prefer the semantic aliases `inspect`, `edit_files`, `run_checks`, or `git_ops`.",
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
      "Discover available built-in CodeMode tools and connected upstream MCP server tools along with their generated TypeScript call signatures.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional substring filter matching tool name, server name, or description."
        },
        namespace: {
          type: "string",
          enum: ["all", "builtin", "mcp"],
          description: "Filter by tool source (`all`, `builtin`, or `mcp`). Defaults to `all`."
        },
        refresh: {
          type: "boolean",
          description: "Bypass cached MCP tool schemas and re-query upstream servers."
        },
        cwd: {
          type: "string",
          description: "Optional workspace root path used to discover `.agents/mcp_config.json`."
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
    description:
      "Inspect or update CodeMode runtime settings (`mode`: `hybrid`, `strict`, `smart`, `off`), reset session `state`, or view cumulative token/context savings telemetry (`stats: true`).",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["hybrid", "smart", "strict", "off"],
          description:
            "Set enforcement mode (`hybrid` permits 1 fast-path read then enforces batching; `strict` gates all raw calls; `smart` nudges on streaks; `off` disables hooks)."
        },
        scope: {
          type: "string",
          enum: ["workspace", "global"],
          description:
            "Where to persist configuration updates (`workspace` -> `.agents/codemode.json`, `global` -> `~/.gemini/config/codemode.json`)."
        },
        hybridReadBudget: {
          type: "integer",
          description: "Direct read-only calls permitted per turn in `hybrid` mode (0..10)."
        },
        timeoutMs: {
          type: "integer",
          description: "Default execution timeout in milliseconds (1000..300000)."
        },
        maxToolCalls: {
          type: "integer",
          description: "Default max nested tool calls per execute run (1..2000)."
        },
        allowOutsideWorkspace: {
          type: "boolean",
          description: "Allow write/edit/shell outside the active workspace root."
        },
        atomicTransactions: {
          type: "boolean",
          description: "Enable automatic file rollback when an `execute` script throws."
        },
        compactOutput: {
          type: "boolean",
          description: "Enable compact output serialization and repetitive trace collapsing."
        },
        stats: {
          type: "boolean",
          description: "Include cumulative context/token savings telemetry in the response."
        },
        resetStats: {
          type: "boolean",
          description: "Reset cumulative savings telemetry counters."
        },
        resetState: {
          type: "boolean",
          description: "Clear the persistent session `state` notebook."
        },
        cwd: {
          type: "string",
          description: "Optional workspace root path."
        }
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

  // Notifications have no `id`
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
          version: "1.4.1"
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
          files: toolArgs.files,
          code: toolArgs.code,
          cwd: toolArgs.cwd,
          dryRun: toolArgs.dryRun,
          readOnly: toolName === "inspect",
          rollbackOnError: toolArgs.rollbackOnError,
          timeoutMs: toolArgs.timeoutMs,
          maxToolCalls: toolArgs.maxToolCalls,
          onProgress: progressToken !== undefined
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
          refresh: Boolean(toolArgs.refresh)
        });
        const lines = found.tools.map(
          (t) => `- ${t.path}: ${t.signature}\n  ${t.description}`
        );
        const summaryText =
          found.total === 0
            ? "No matching tools found."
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
          "timeoutMs",
          "maxToolCalls",
          "allowOutsideWorkspace",
          "atomicTransactions",
          "compactOutput"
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

// Dual-framing stdin reader (supports standard MCP newline-delimited JSON and Content-Length headers)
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
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
