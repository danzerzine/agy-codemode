import { spawn } from "node:child_process";
import crypto from "node:crypto";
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

function specSignatureHash(spec) {
  const clean = {
    command: spec?.command || "",
    args: spec?.args || [],
    url: spec?.url || spec?.serverUrl || ""
  };
  return crypto.createHash("sha1").update(JSON.stringify(clean)).digest("hex").slice(0, 12);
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
  constructor(serverName, spec, { idleTimeoutMs = 300_000, onIdleClose } = {}) {
    this.serverName = serverName;
    this.spec = spec;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.rawBuffer = Buffer.alloc(0);
    this.readyPromise = null;
    this.isSerena = isSerenaSpec(serverName, spec);
    this.boundProject = spec._workspaceRoot ? path.resolve(spec._workspaceRoot) : null;
    this.idleTimeoutMs = idleTimeoutMs;
    this.onIdleClose = onIdleClose;
    this.idleTimer = null;
  }

  _touchIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleTimeoutMs > 0) {
      this.idleTimer = setTimeout(() => {
        if (this.pending.size === 0) {
          this.close();
          if (typeof this.onIdleClose === "function") this.onIdleClose();
        }
      }, this.idleTimeoutMs);
      this.idleTimer.unref?.();
    }
  }

  async connect() {
    this._touchIdle();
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

    // Binary Buffer framing prevents O(N^2) UTF-8 re-encoding & split surrogate corruption on large LSP payloads
    this.child.stdout.on("data", (chunk) => this._onData(chunk));
    this.child.on("error", (err) => this._failAll(err));
    this.child.on("close", (code) => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this._failAll(new Error(`Upstream MCP server "${this.serverName}" exited (${code}).`));
      this.readyPromise = null;
      this.child = null;
    });

    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "antigravity-codemode-bridge", version: "2.0.0" }
    });
    this.notify("notifications/initialized", {});
  }

  _onData(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.rawBuffer =
      this.rawBuffer.length === 0 ? incoming : Buffer.concat([this.rawBuffer, incoming]);

    while (this.rawBuffer.length > 0) {
      const preview = this.rawBuffer
        .subarray(0, Math.min(this.rawBuffer.length, 32))
        .toString("utf8");

      if (preview.startsWith("Content-Length:")) {
        const headerEnd = this.rawBuffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) break;
        const headerStr = this.rawBuffer.subarray(0, headerEnd).toString("utf8");
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          this.rawBuffer = this.rawBuffer.subarray(headerEnd + 4);
          continue;
        }
        const byteLen = Number(match[1]);
        const totalNeeded = headerEnd + 4 + byteLen;
        if (this.rawBuffer.length < totalNeeded) break;
        const jsonText = this.rawBuffer.subarray(headerEnd + 4, totalNeeded).toString("utf8");
        this.rawBuffer = this.rawBuffer.subarray(totalNeeded);
        this._dispatchJson(jsonText);
        continue;
      }

      const nl = this.rawBuffer.indexOf(0x0a); // '\n'
      if (nl === -1) break;
      const line = this.rawBuffer.subarray(0, nl).toString("utf8").trim();
      this.rawBuffer = this.rawBuffer.subarray(nl + 1);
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
      this._touchIdle();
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
    this._touchIdle();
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
    const all = [];
    let cursor = undefined;
    for (let page = 0; page < 20; page++) {
      const res = await this.request("tools/list", cursor ? { cursor } : {});
      if (Array.isArray(res?.tools)) all.push(...res.tools);
      if (!res?.nextCursor || res.nextCursor === cursor) break;
      cursor = res.nextCursor;
    }
    return all;
  }

  async callTool(name, args) {
    await this.connect();
    return await this.request("tools/call", { name, arguments: args || {} }, 90_000);
  }

  close() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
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
      "User-Agent": "Antigravity-CodeMode/2.0"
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
      throw new Error(
        `HTTP MCP server "${this.serverName}" returned HTTP ${res.status}: ${text.slice(0, 200)}`
      );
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
      clientInfo: { name: "antigravity-codemode-bridge", version: "2.0.0" }
    });
    await this._rpc("notifications/initialized", {}, true).catch(() => {});
    this.initialized = true;
  }

  async listTools() {
    await this.ensureInitialized();
    const all = [];
    let cursor = undefined;
    for (let page = 0; page < 20; page++) {
      const res = await this._rpc("tools/list", cursor ? { cursor } : {});
      if (Array.isArray(res?.tools)) all.push(...res.tools);
      if (!res?.nextCursor || res.nextCursor === cursor) break;
      cursor = res.nextCursor;
    }
    return all;
  }

  async callTool(name, args) {
    await this.ensureInitialized();
    return await this._rpc("tools/call", { name, arguments: args || {} });
  }

  close() {}
}

export class McpBridge {
  constructor({ workspaceRoot, selfScriptPath, dataDir, idleTimeoutMs = 300_000, onTrace } = {}) {
    this.workspaceRoot = workspaceRoot || process.cwd();
    this.selfScriptPath = selfScriptPath ? path.resolve(selfScriptPath) : "";
    this.dataDir = dataDir || null;
    this.idleTimeoutMs = idleTimeoutMs;
    this.onTrace = onTrace;
    this.clients = new Map(); // poolKey -> client
    this.cachedTools = new Map(); // serverKey -> tools[]
    this.diskSchemaCache = this._loadDiskSchemaCache();
  }

  _diskCachePath() {
    return this.dataDir ? path.join(this.dataDir, "mcp-catalog-cache.json") : null;
  }

  _loadDiskSchemaCache() {
    const fp = this._diskCachePath();
    if (!fp) return {};
    return readJsonFile(fp) || {};
  }

  _saveDiskSchemaCache() {
    const fp = this._diskCachePath();
    if (!fp) return;
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, JSON.stringify(this.diskSchemaCache), "utf8");
    } catch {
      // ignore read-only dataDir
    }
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
      this._scanPluginsDir(
        globalPluginsDir,
        path.join(home, ".gemini", "config", "plugin-data"),
        addFromConfig
      );

      const wsPluginsDir = path.join(this.workspaceRoot, ".agents", "plugins");
      this._scanPluginsDir(
        wsPluginsDir,
        path.join(this.workspaceRoot, ".agents", "plugin-data"),
        addFromConfig
      );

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

  _getClient(serverName, spec, poolKey = serverName) {
    if (this.clients.has(poolKey)) {
      const existing = this.clients.get(poolKey);
      this.clients.delete(poolKey);
      this.clients.set(poolKey, existing);
      return existing;
    }
    // Cap concurrent per-worktree instances for the same server at 8 (supports orchestrator + parallel /swarm workers)
    const sameServerKeys = [...this.clients.keys()].filter(
      (k) => k === serverName || k.startsWith(`${serverName}::`)
    );
    if (sameServerKeys.length >= 8) {
      const oldestKey = sameServerKeys[0];
      this.clients.get(oldestKey)?.close();
      this.clients.delete(oldestKey);
    }

    const specWithWs = { ...spec, _workspaceRoot: this.workspaceRoot };
    const client =
      specWithWs.url || specWithWs.serverUrl
        ? new HttpMcpClient(serverName, specWithWs)
        : new StdioMcpClient(serverName, specWithWs, {
            idleTimeoutMs: this.idleTimeoutMs,
            onIdleClose: () => {
              this.clients.delete(poolKey);
            }
          });
    this.clients.set(poolKey, client);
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
      try {
        const refreshed = await client.listTools();
        this.cachedTools.set(serverKey, refreshed);
        return { client, tools: refreshed };
      } catch {
        return { client, tools };
      }
    }

    if (client instanceof StdioMcpClient) {
      const scopedPoolKey = `${serverKey}::${targetProject}`;
      const scopedClient = this._getClient(serverKey, spec, scopedPoolKey);
      const freshTools = await scopedClient.listTools();
      this.cachedTools.set(serverKey, freshTools);
      return { client: scopedClient, tools: freshTools };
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

  _formatToolDescriptors(serverKey, tools, { summaryOnly = false } = {}) {
    const jsServer = toJsIdentifier(serverKey);
    if (summaryOnly) {
      const toolPaths = tools.map((t) => `mcp.${jsServer}.${toJsIdentifier(t.name)}`);
      return [
        {
          path: `mcp.${jsServer}`,
          server: serverKey,
          namespace: "mcp",
          toolCount: tools.length,
          tools: toolPaths,
          description: `${tools.length} tool(s): ${toolPaths.slice(0, 12).join(", ")}${
            toolPaths.length > 12 ? `, ... (+${toolPaths.length - 12} more)` : ""
          }`,
          signature: `// Pass query="<tool>" or describe("mcp.${jsServer}.<tool>") for TypeScript signatures`
        }
      ];
    }
    return tools.map((t) => {
      const jsTool = toJsIdentifier(t.name);
      const inputTs = t.inputSchema ? jsonSchemaToTs(t.inputSchema) : "Record<string, unknown>";
      const callExpr =
        jsTool === t.name && jsServer === serverKey
          ? `mcp.${jsServer}.${jsTool}`
          : `mcpCall(${JSON.stringify(serverKey)}, ${JSON.stringify(t.name)}, args)`;
      return {
        path: `mcp.${jsServer}.${jsTool}`,
        callable: callExpr,
        server: serverKey,
        tool: t.name,
        namespace: "mcp",
        description: t.description || `MCP tool ${t.name} on ${serverKey}`,
        signature: `${jsTool}(args: ${inputTs}): Promise<{ structured?: unknown; text: string; content?: unknown[]; isError: boolean }>`
      };
    });
  }

  async catalog({ connectAll = true, refresh = false, summaryOnly = false } = {}) {
    const specs = this.discoverServerSpecs();
    const descriptors = [];

    for (const [serverKey, spec] of specs.entries()) {
      const jsServer = toJsIdentifier(serverKey);
      const sigHash = specSignatureHash(spec);
      const diskEntry = !refresh ? this.diskSchemaCache[serverKey] : null;

      if (!refresh && this.cachedTools.has(serverKey)) {
        descriptors.push(
          ...this._formatToolDescriptors(serverKey, this.cachedTools.get(serverKey), { summaryOnly })
        );
        continue;
      }

      if (!refresh && diskEntry && diskEntry.hash === sigHash && Array.isArray(diskEntry.tools)) {
        this.cachedTools.set(serverKey, diskEntry.tools);
        descriptors.push(
          ...this._formatToolDescriptors(serverKey, diskEntry.tools, { summaryOnly })
        );
        continue;
      }

      if (!connectAll) {
        descriptors.push({
          path: `mcp.${jsServer}.*`,
          server: serverKey,
          namespace: "mcp",
          description: `Upstream MCP server "${serverKey}" (call search({ query: "${jsServer}", namespace: "mcp" }) to inspect tools).`,
          signature: `mcp.${jsServer}.<tool>(args?: Record<string, unknown>): Promise<McpCallResult>`
        });
        continue;
      }

      try {
        let client = this._getClient(serverKey, spec);
        let tools = await client.listTools();
        this.cachedTools.set(serverKey, tools);
        ({ client, tools } = await this._ensureSerenaProjectReady(
          serverKey,
          spec,
          client,
          tools,
          "__catalog__",
          null
        ));
        this.diskSchemaCache[serverKey] = {
          hash: sigHash,
          updatedAt: Date.now(),
          tools
        };
        this._saveDiskSchemaCache();
        descriptors.push(...this._formatToolDescriptors(serverKey, tools, { summaryOnly }));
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

  _isAuthorizedReadOnlyTool(client, toolDef) {
    if (!toolDef) return false;
    const hint = toolDef.annotations?.readOnlyHint;
    if (hint === true) return true;
    if (hint === false) return false;
    const SERENA_READ_ONLY_TOOLS = new Set([
      "get_symbols_overview",
      "find_symbol",
      "find_referencing_symbols",
      "find_implementations",
      "find_declaration",
      "search_for_pattern",
      "get_diagnostics_for_file",
      "list_memories",
      "read_memory",
      "get_current_config"
    ]);
    return Boolean(client.isSerena && SERENA_READ_ONLY_TOOLS.has(toolDef.name));
  }

  async call(requestedServer, requestedTool, args = {}, onTrace, onProgress, { readOnly = false } = {}) {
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

    const actualToolDef = Array.isArray(tools)
      ? tools.find((t) => t.name === requestedTool) ||
        tools.find((t) => toJsIdentifier(t.name) === toJsIdentifier(requestedTool)) ||
        null
      : null;
    const actualToolName = actualToolDef ? actualToolDef.name : requestedTool;

    if (readOnly && !this._isAuthorizedReadOnlyTool(client, actualToolDef)) {
      throw new Error(
        `MCP tool "${serverKey}.${actualToolName}" is not read-only and is disabled in inspect mode. Use execute instead.`
      );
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
    if (typeof onProgress === "function") {
      onProgress(`mcp ${serverKey}.${actualToolName}`);
    }

    const raw = await client.callTool(actualToolName, args);
    const contentArr = Array.isArray(raw?.content) ? raw.content : [];
    const textParts = contentArr
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text);
    const nonTextBlocks = contentArr.filter((c) => c && c.type !== "text");
    const text = textParts.join("\n");
    let structured = raw?.structuredContent ?? null;
    let parsedFromText = false;
    if (structured === null && text) {
      try {
        structured = JSON.parse(text);
        parsedFromText = true;
      } catch {
        // plain text tool response
      }
    }

    const result = {
      isError: Boolean(raw?.isError)
    };
    if (structured !== null) {
      result.structured = structured;
      if (!parsedFromText && text) {
        result.text = text;
      } else {
        // Avoid 2x JSON duplication when serializing MCP results; `.text` remains accessible as a non-enumerable getter.
        Object.defineProperty(result, "text", {
          get() {
            return text || JSON.stringify(this.structured);
          },
          enumerable: false,
          configurable: true
        });
      }
    } else {
      result.text = text;
    }
    if (nonTextBlocks.length > 0) {
      result.content = nonTextBlocks;
    }
    Object.defineProperty(result, "_rawBytes", {
      value: Buffer.byteLength(text || JSON.stringify(structured ?? ""), "utf8"),
      enumerable: false
    });
    return result;
  }

  closeAll() {
    for (const client of this.clients.values()) {
      client.close();
    }
    this.clients.clear();
  }
}
