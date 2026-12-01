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
const mcpBridge = new McpBridge({ selfScriptPath: __filename });
const engine = new CodeModeEngine({ dataDir, mcpBridge });

const TOOLS_SPEC = [
  {
    name: "execute",
    description:
      "Execute an async JavaScript/TypeScript program in CodeMode with direct access to all built-in workspace tools (`read`, `write`, `edit`, `multiEdit`, `list`, `glob`, `grep`, `shell`, `fetch` on `tools.*` and global scope), all connected MCP servers (`mcp.<server>.<tool>(args)` or `mcpCall(server, tool, args)`), progressive tool discovery (`search({ query, namespace })`), and persistent session `state`. Intermediate tool outputs remain inside the sandbox; only trace lines and the value returned by `return ...` enter context.",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "Async JavaScript function body to execute (top-level `await` and `return` are supported). Example: `const hits = await grep({ query: 'TODO', path: 'src' }); return hits.matches.slice(0, 20);`"
        },
        cwd: {
          type: "string",
          description: "Optional workspace directory override (defaults to active workspace root)."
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
    }
  },
  {
    name: "search",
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
    description:
      "Inspect or update CodeMode runtime settings, including enforcement mode (`strict` blocks direct non-CodeMode tool calls via PreToolUse hook, `smart` allows single calls and hints on streaks, `off` disables hook gating) and session `state` reset.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["smart", "strict", "off"],
          description: "Set enforcement mode (`smart`, `strict`, or `off`)."
        },
        scope: {
          type: "string",
          enum: ["workspace", "global"],
          description: "Where to persist configuration updates (`workspace` -> `.agents/codemode.json`, `global` -> `~/.gemini/config/codemode.json`)."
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
          version: "1.0.0"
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

      if (toolName === "execute") {
        const out = await engine.execute({
          code: toolArgs.code,
          cwd: toolArgs.cwd,
          timeoutMs: toolArgs.timeoutMs,
          maxToolCalls: toolArgs.maxToolCalls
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
          workspaceRoot: toolArgs.cwd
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
        for (const k of ["mode", "timeoutMs", "maxToolCalls", "allowOutsideWorkspace"]) {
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
        const current = loadConfig({ workspaceRoot: toolArgs.cwd, dataDir });
        sendResult(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  activeConfig: current.config,
                  paths: current.paths,
                  saved: savedInfo,
                  stateReset: Boolean(toolArgs.resetState)
                },
                null,
                2
              )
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
