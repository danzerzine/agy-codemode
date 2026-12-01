import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function toJsIdentifier(name) {
  const cleaned = String(name).replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

function expandEnvVars(str, extraVars = {}) {
  if (typeof str !== "string") return str;
  return str.replace(/\$\{([A-Za-z0-9_]+)\}/g, (full, key) => {
    if (key in extraVars && extraVars[key] !== undefined) return String(extraVars[key]);
    if (key in process.env && process.env[key] !== undefined) return String(process.env[key]);
    return full;
  });
}

function readJsonFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Desktop GUI apps on macOS/Linux/Windows often inherit a minimal PATH that omits
 * `~/.local/bin` (uv/uvx/serena), Homebrew, Cargo, Volta, or user npm bins.
 * Enrich PATH automatically so stdio MCP servers & LSP binaries always resolve.
 */
export function buildEnrichedPath(currentPath = process.env.PATH || "") {
  const sep = process.platform === "win32" ? ";" : ":";
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const candidates =
    process.platform === "win32"
      ? [
          path.join(home, ".local", "bin"),
          path.join(home, ".cargo", "bin"),
          process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : "",
          process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "Python") : ""
        ]
      : [
          path.join(home, ".local", "bin"),
          "/opt/homebrew/bin",
          "/opt/homebrew/sbin",
          "/usr/local/bin",
          path.join(home, ".cargo", "bin"),
          path.join(home, ".bun", "bin"),
          path.join(home, ".volta", "bin"),
          path.join(home, ".pyenv", "shims"),
          path.join(home, ".asdf", "shims")
        ];

  const existing = currentPath.split(sep).filter(Boolean);
  const seen = new Set(existing);
  for (const dir of candidates) {
    if (dir && !seen.has(dir) && fs.existsSync(dir)) {
      existing.push(dir);
      seen.add(dir);
    }
  }
  return existing.join(sep);
}

/**
 * Detects whether an MCP server entry is Serena (`oraios/serena`).
 */
export function isSerenaSpec(serverName, spec) {
  const key = String(serverName || "").toLowerCase();
  const cmd = String(spec?.command || "").toLowerCase();
  const argsStr = Array.isArray(spec?.args) ? spec.args.join(" ").toLowerCase() : "";
  return (
    key.includes("serena") ||
    cmd.includes("serena") ||
    argsStr.includes("serena") ||
    argsStr.includes("start-mcp-server")
  );
}

/**
 * Normalizes Serena stdio CLI arguments for zero-configuration Desktop operation:
 * 1. Disables Serena's localhost web dashboard popup/port conflicts unless user configured it.
 * 2. Binds `--project <workspaceRoot>` on startup if user didn't pass `--project` or `--project-from-cwd`.
 */
export function normalizeSerenaArgs(rawArgs, workspaceRoot) {
  const args = [...rawArgs];
  const joined = args.join(" ");
  const hasStartSubcmd = args.some((a) => a === "start-mcp-server");

  if (hasStartSubcmd || args.length === 0) {
    if (!joined.includes("--enable-web-dashboard")) {
      args.push("--enable-web-dashboard", "False");
    }
    if (
      workspaceRoot &&
      !args.some((a) => a === "--project" || a.startsWith("--project=") || a === "--project-from-cwd")
    ) {
      args.push("--project", workspaceRoot);
    }
  }
  return args;
}

export function jsonSchemaToTs(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 4) return "unknown";
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.map((s) => jsonSchemaToTs(s, depth + 1)).join(" | ");
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.map((s) => jsonSchemaToTs(s, depth + 1)).join(" | ");
  }

  const t = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (t === "string") return "string";
  if (t === "number" || t === "integer") return "number";
  if (t === "boolean") return "boolean";
  if (t === "null") return "null";
  if (t === "array") {
    const itemType = schema.items ? jsonSchemaToTs(schema.items, depth + 1) : "unknown";
    return itemType.includes("|") ? `Array<${itemType}>` : `${itemType}[]`;
  }
  if (t === "object" || schema.properties) {
    const props = schema.properties || {};
    const keys = Object.keys(props);
    if (keys.length === 0) return "Record<string, unknown>";
    const req = new Set(Array.isArray(schema.required) ? schema.required : []);
    const fields = keys.slice(0, 16).map((k) => {
      const opt = req.has(k) ? "" : "?";
      const safeKey = /^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k);
      return `${safeKey}${opt}: ${jsonSchemaToTs(props[k], depth + 1)}`;
    });
    if (keys.length > 16) fields.push("...");
    return `{ ${fields.join("; ")} }`;
  }
  return "unknown";
}

class StdioMcpClient {
  constructor(serverName, spec) {
    this.serverName = serverName;
    this.spec = spec;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.readyPromise = null;
    this.isSerena = isSerenaSpec(serverName, spec);
    this.boundProject = spec._workspaceRoot ? path.resolve(spec._workspaceRoot) : null;
  }

  async connect() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = this._start();
    return this.readyPromise;
  }

  async _start() {
    const extraVars = this.spec._vars || {};
    const command = expandEnvVars(this.spec.command, extraVars);
    let args = Array.isArray(this.spec.args)
      ? this.spec.args.map((a) => expandEnvVars(String(a), extraVars))
      : [];

    if (this.isSerena) {
      args = normalizeSerenaArgs(args, this.boundProject);
    }

    const env = {
      ...process.env,
      PATH: buildEnrichedPath(process.env.PATH || "")
    };
    if (extraVars.PLUGIN_ROOT) env.PLUGIN_ROOT = extraVars.PLUGIN_ROOT;
    if (extraVars.PLUGIN_DATA) env.PLUGIN_DATA = extraVars.PLUGIN_DATA;
    if (this.spec.env && typeof this.spec.env === "object") {
      for (const [k, v] of Object.entries(this.spec.env)) {
        env[k] = expandEnvVars(String(v), extraVars);
      }
    }

    const spawnCwd = this.spec.cwd
      ? expandEnvVars(this.spec.cwd, extraVars)
      : this.boundProject && fs.existsSync(this.boundProject)
        ? this.boundProject
        : process.cwd();

    this.child = spawn(command, args, {
      cwd: spawnCwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this._onData(chunk));
    this.child.on("error", (err) => this._failAll(err));
    this.child.on("close", (code) => {
      this._failAll(new Error(`Upstream MCP server "${this.serverName}" exited (${code}).`));
      this.readyPromise = null;
      this.child = null;
    });

    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "antigravity-codemode-bridge", version: "1.3.0" }
    });
    this.notify("notifications/initialized", {});
  }

  _onData(chunk) {
    this.buffer += chunk;
    while (true) {
      if (this.buffer.startsWith("Content-Length:")) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) break;
        const match = /Content-Length:\s*(\d+)/i.exec(this.buffer.slice(0, headerEnd));
        if (!match) {
          this.buffer = this.buffer.slice(headerEnd + 4);
          continue;
        }
        const byteLen = Number(match[1]);
        const bodyStart = headerEnd + 4;
        const remainingBuf = Buffer.from(this.buffer.slice(bodyStart), "utf8");
        if (remainingBuf.length < byteLen) break;
        const jsonText = remainingBuf.subarray(0, byteLen).toString("utf8");
        this.buffer = remainingBuf.subarray(byteLen).toString("utf8");
        this._dispatchJson(jsonText);
        continue;
      }

      const nl = this.buffer.indexOf("\n");
      if (nl === -1) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line.startsWith("{")) {
        this._dispatchJson(line);
      }
    }
  }

  _dispatchJson(jsonText) {
    let msg;
    try {
      msg = JSON.parse(jsonText);
    } catch {
      return;
    }
    if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve, reject, timer } = this.pending.get(msg.id);
      clearTimeout(timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        resolve(msg.result);
      }
    }
  }

  _failAll(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  notify(method, params) {
    if (!this.child || !this.child.stdin.writable) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    this.child.stdin.write(payload);
  }

  request(method, params, timeoutMs = 60_000) {
    return new Promise((resolve, reject) => {
      if (!this.child || !this.child.stdin.writable) {
        reject(new Error(`MCP server "${this.serverName}" stdin is not writable.`));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" to "${this.serverName}" timed out.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      this.child.stdin.write(payload);
    });
  }

  async listTools() {
    await this.connect();
    const res = await this.request("tools/list", {});
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name, args) {
    await this.connect();
    return await this.request("tools/call", { name, arguments: args || {} }, 90_000);
  }

  close() {
    if (this.child) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.child = null;
      this.readyPromise = null;
    }
  }
}

class HttpMcpClient {
  constructor(serverName, spec) {
    this.serverName = serverName;
    this.spec = spec;
    this.nextId = 1;
    this.sessionId = null;
    this.initialized = false;
    this.isSerena = isSerenaSpec(serverName, spec);
    this.boundProject = null;
  }

  async _rpc(method, params, isNotification = false) {
    const extraVars = this.spec._vars || {};
    const rawUrl = this.spec.url || this.spec.serverUrl;
    const url = expandEnvVars(rawUrl, extraVars);
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": "Antigravity-CodeMode/1.3"
    };
    if (this.spec.headers && typeof this.spec.headers === "object") {
      for (const [k, v] of Object.entries(this.spec.headers)) {
        headers[k] = expandEnvVars(String(v), extraVars);
      }
    }
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const body = isNotification
      ? { jsonrpc: "2.0", method, params }
      : { jsonrpc: "2.0", id: this.nextId++, method, params };

    const res = await globalThis.fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    if (isNotification) return null;

    const ctype = res.headers.get("content-type") || "";
    const text = await res.text();
    let msg = null;

    if (ctype.includes("text/event-stream")) {
      const dataLines = text
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      for (const dl of dataLines) {
        try {
          const parsed = JSON.parse(dl);
          if (parsed.id === body.id || parsed.result || parsed.error) {
            msg = parsed;
          }
        } catch {
          // ignore non-JSON SSE lines
        }
      }
    } else if (text.trim()) {
      msg = JSON.parse(text);
    }

    if (!res.ok && !msg) {
      throw new Error(`HTTP MCP server "${this.serverName}" returned HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    if (msg?.error) {
      throw new Error(msg.error.message || JSON.stringify(msg.error));
    }
    return msg?.result;
  }

  async ensureInitialized() {
    if (this.initialized) return;
    await this._rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "antigravity-codemode-bridge", version: "1.3.0" }
    });
    await this._rpc("notifications/initialized", {}, true).catch(() => {});
    this.initialized = true;
  }

  async listTools() {
    await this.ensureInitialized();
    const res = await this._rpc("tools/list", {});
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name, args) {
    await this.ensureInitialized();
    return await this._rpc("tools/call", { name, arguments: args || {} });
  }

  close() {}
}

export class McpBridge {
  constructor({ workspaceRoot, selfScriptPath, onTrace } = {}) {
    this.workspaceRoot = workspaceRoot || process.cwd();
    this.selfScriptPath = selfScriptPath ? path.resolve(selfScriptPath) : "";
    this.onTrace = onTrace;
    this.clients = new Map();
    this.cachedTools = new Map();
  }

  discoverServerSpecs() {
    const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
    const specs = new Map();

    const addFromConfig = (filePath, prefix = "", vars = {}) => {
      const parsed = readJsonFile(filePath);
      if (!parsed || typeof parsed.mcpServers !== "object" || !parsed.mcpServers) return;
      for (const [rawKey, entry] of Object.entries(parsed.mcpServers)) {
        if (!entry || typeof entry !== "object") continue;
        if (entry.disabled === true) continue;
        const fullKey = prefix ? `${prefix}_${rawKey}` : rawKey;
        if (fullKey === "codemode_runtime" || rawKey === "codemode_runtime") continue;

        const argsJoined = Array.isArray(entry.args) ? entry.args.join(" ") : "";
        if (argsJoined.includes("codemode") && argsJoined.includes("mcp-server.mjs")) {
          continue;
        }
        if (this.selfScriptPath && argsJoined.includes(this.selfScriptPath)) {
          continue;
        }

        const serialized = JSON.stringify(entry);
        const unresolvedMatch = /\$\{([A-Za-z0-9_]+)\}/.exec(serialized);
        if (
          unresolvedMatch &&
          unresolvedMatch[1] !== "PLUGIN_ROOT" &&
          unresolvedMatch[1] !== "PLUGIN_DATA" &&
          !(unresolvedMatch[1] in process.env) &&
          !(unresolvedMatch[1] in vars)
        ) {
          continue;
        }

        specs.set(fullKey, { ...entry, _vars: vars, _source: filePath });
      }
    };

    if (process.env.CODEMODE_ISOLATE_MCP_CONFIG !== "1") {
      addFromConfig(path.join(home, ".gemini", "config", "mcp_config.json"));

      const globalPluginsDir = path.join(home, ".gemini", "config", "plugins");
      this._scanPluginsDir(globalPluginsDir, path.join(home, ".gemini", "config", "plugin-data"), addFromConfig);

      const wsPluginsDir = path.join(this.workspaceRoot, ".agents", "plugins");
      this._scanPluginsDir(wsPluginsDir, path.join(this.workspaceRoot, ".agents", "plugin-data"), addFromConfig);

      addFromConfig(path.join(this.workspaceRoot, ".mcp.json"));
      addFromConfig(path.join(this.workspaceRoot, ".agents", "mcp_config.json"));
    }

    // Explicit CODEMODE_MCP_CONFIG always takes highest precedence over global & workspace configs
    if (process.env.CODEMODE_MCP_CONFIG) {
      addFromConfig(path.resolve(process.env.CODEMODE_MCP_CONFIG));
    }

    return specs;
  }

  _scanPluginsDir(pluginsDir, pluginDataBase, addFromConfig) {
    try {
      if (!fs.existsSync(pluginsDir)) return;
      for (const d of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const pRoot = path.join(pluginsDir, d.name);
        const manifest =
          readJsonFile(path.join(pRoot, ".antigravity-plugin", "plugin.json")) ||
          readJsonFile(path.join(pRoot, "plugin.json"));
        const pName = manifest?.name || d.name;
        if (pName === "codemode" || manifest?.disabled === true) continue;
        const mcpPath = path.join(pRoot, "mcp_config.json");
        if (fs.existsSync(mcpPath)) {
          addFromConfig(mcpPath, pName, {
            PLUGIN_ROOT: pRoot,
            PLUGIN_DATA: path.join(pluginDataBase, pName)
          });
        }
      }
    } catch {
      // ignore unreadable plugin folders
    }
  }

  _getClient(serverName, spec) {
    if (this.clients.has(serverName)) {
      return this.clients.get(serverName);
    }
    const specWithWs = { ...spec, _workspaceRoot: this.workspaceRoot };
    const client =
      specWithWs.url || specWithWs.serverUrl
        ? new HttpMcpClient(serverName, specWithWs)
        : new StdioMcpClient(serverName, specWithWs);
    this.clients.set(serverName, client);
    return client;
  }

  /**
   * Ensures Serena is automatically pointed at `this.workspaceRoot` whenever the user
   * opens or switches projects in Desktop Antigravity — zero manual `activate_project` needed.
   */
  async _ensureSerenaProjectReady(serverKey, spec, client, tools, requestedTool, onTrace) {
    const targetProject = this.workspaceRoot ? path.resolve(this.workspaceRoot) : null;
    if (!targetProject || !fs.existsSync(targetProject)) {
      return { client, tools };
    }

    const looksLikeSerena =
      client.isSerena ||
      (Array.isArray(tools) &&
        tools.some((t) => t.name === "find_symbol" || t.name === "get_symbols_overview"));

    if (!looksLikeSerena) {
      return { client, tools };
    }

    if (requestedTool === "activate_project") {
      client.boundProject = targetProject;
      return { client, tools };
    }

    if (client.boundProject === targetProject) {
      return { client, tools };
    }

    const activateDef = Array.isArray(tools)
      ? tools.find((t) => t.name === "activate_project")
      : null;

    if (activateDef) {
      const props = activateDef.inputSchema?.properties || {};
      const paramKey =
        "project" in props
          ? "project"
          : "project_path" in props
            ? "project_path"
            : "path" in props
              ? "path"
              : Object.keys(props)[0] || "project";

      if (typeof onTrace === "function") {
        onTrace(`mcp.${serverKey}.activate_project [auto, ${paramKey}=${targetProject}]`);
      }
      await client.callTool("activate_project", { [paramKey]: targetProject });
      client.boundProject = targetProject;
      // Refresh tool list in case Serena unlocks project-scoped tools after activation
      try {
        const refreshed = await client.listTools();
        this.cachedTools.set(serverKey, refreshed);
        return { client, tools: refreshed };
      } catch {
        return { client, tools };
      }
    }

    // Single-project Serena context without `activate_project` tool (e.g., `--context ide`):
    // cleanly restart stdio worker bound to the new project folder!
    if (client instanceof StdioMcpClient) {
      client.close();
      this.clients.delete(serverKey);
      this.cachedTools.delete(serverKey);
      const freshClient = this._getClient(serverKey, spec);
      const freshTools = await freshClient.listTools();
      this.cachedTools.set(serverKey, freshTools);
      return { client: freshClient, tools: freshTools };
    }

    return { client, tools };
  }

  resolveServerKey(requestedServer, specs) {
    if (specs.has(requestedServer)) return requestedServer;
    const norm = toJsIdentifier(requestedServer);
    for (const key of specs.keys()) {
      if (toJsIdentifier(key) === norm) return key;
    }
    return null;
  }

  async catalog({ connectAll = true } = {}) {
    const specs = this.discoverServerSpecs();
    const descriptors = [];

    for (const [serverKey, spec] of specs.entries()) {
      const jsServer = toJsIdentifier(serverKey);
      if (!connectAll && !this.cachedTools.has(serverKey)) {
        descriptors.push({
          path: `mcp.${jsServer}.*`,
          server: serverKey,
          namespace: "mcp",
          description: `Upstream MCP server "${serverKey}" (call search({ namespace: "mcp" }) to inspect tools).`,
          signature: `mcp.${jsServer}.<tool>(args?: Record<string, unknown>): Promise<McpCallResult>`
        });
        continue;
      }

      try {
        let client = this._getClient(serverKey, spec);
        let tools = this.cachedTools.get(serverKey);
        if (!tools) {
          tools = await client.listTools();
          this.cachedTools.set(serverKey, tools);
        }
        ({ client, tools } = await this._ensureSerenaProjectReady(
          serverKey,
          spec,
          client,
          tools,
          "__catalog__",
          null
        ));
        for (const t of tools) {
          const jsTool = toJsIdentifier(t.name);
          const inputTs = t.inputSchema ? jsonSchemaToTs(t.inputSchema) : "Record<string, unknown>";
          const callExpr =
            jsTool === t.name && jsServer === serverKey
              ? `mcp.${jsServer}.${jsTool}`
              : `mcpCall(${JSON.stringify(serverKey)}, ${JSON.stringify(t.name)}, args)`;
          descriptors.push({
            path: `mcp.${jsServer}.${jsTool}`,
            callable: callExpr,
            server: serverKey,
            tool: t.name,
            namespace: "mcp",
            description: t.description || `MCP tool ${t.name} on ${serverKey}`,
            signature: `${jsTool}(args: ${inputTs}): Promise<{ text: string; structured: unknown; isError: boolean }>`
          });
        }
      } catch (err) {
        descriptors.push({
          path: `mcp.${jsServer}`,
          server: serverKey,
          namespace: "mcp",
          description: `[Offline/Error] ${err.message}`,
          signature: `// Failed to list tools from ${serverKey}`
        });
      }
    }

    return descriptors;
  }

  async call(requestedServer, requestedTool, args = {}, onTrace) {
    const specs = this.discoverServerSpecs();
    const serverKey = this.resolveServerKey(requestedServer, specs);
    if (!serverKey) {
      const available = [...specs.keys()];
      throw new Error(
        `Unknown MCP server "${requestedServer}". Available upstream MCP servers: ${
          available.length ? available.join(", ") : "(none configured)"
        }`
      );
    }

    const spec = specs.get(serverKey);
    let client = this._getClient(serverKey, spec);

    let tools = this.cachedTools.get(serverKey);
    if (!tools) {
      try {
        tools = await client.listTools();
        this.cachedTools.set(serverKey, tools);
      } catch {
        tools = null;
      }
    }

    const traceFn = onTrace || this.onTrace;
    ({ client, tools } = await this._ensureSerenaProjectReady(
      serverKey,
      spec,
      client,
      tools,
      requestedTool,
      traceFn
    ));

    let actualToolName = requestedTool;
    if (Array.isArray(tools) && !tools.some((t) => t.name === requestedTool)) {
      const match = tools.find((t) => toJsIdentifier(t.name) === toJsIdentifier(requestedTool));
      if (match) actualToolName = match.name;
    }

    if (typeof traceFn === "function") {
      const argSummary =
        args && typeof args === "object"
          ? Object.entries(args)
              .slice(0, 3)
              .map(([k, v]) => `${k}=${String(v).slice(0, 36)}`)
              .join(", ")
          : "";
      traceFn(`mcp.${serverKey}.${actualToolName}${argSummary ? ` [${argSummary}]` : ""}`);
    }

    const raw = await client.callTool(actualToolName, args);
    const contentArr = Array.isArray(raw?.content) ? raw.content : [];
    const textParts = contentArr
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text);
    const text = textParts.join("\n");
    let structured = raw?.structuredContent ?? null;
    if (structured === null && text) {
      try {
        structured = JSON.parse(text);
      } catch {
        // plain text tool response
      }
    }

    return {
      text,
      structured,
      isError: Boolean(raw?.isError),
      raw
    };
  }

  closeAll() {
    for (const client of this.clients.values()) {
      client.close();
    }
    this.clients.clear();
  }
}
