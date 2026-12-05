import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_MODES = new Set(["hybrid", "strict", "smart", "off"]);

export const DEFAULT_CONFIG = Object.freeze({
  mode: "hybrid", // "hybrid" | "strict" | "smart" | "off"
  hybridReadBudget: 3, // 3 fast single-file/dir reads allowed per turn before routing chains to inspect()
  hybridEditBudget: 2, // 2 fast single-file edits allowed per turn before routing multi-edits to execute()
  hybridShellBudget: 1, // 1 fast direct run_command allowed per turn before routing chains to execute()
  timeoutMs: 60_000,
  maxToolCalls: 200,
  maxOutputBytes: 14_000,
  maxStateBytes: 1_048_576,
  allowOutsideWorkspace: false,
  strictBlockMcp: true,
  streakThreshold: 2,
  compactOutput: true,
  suppressSuccessTrace: false,
  atomicTransactions: false,
  enableFileCache: true,
  mcpIdleTimeoutMs: 300_000,
  autoAnnotateDesktopTitle: true
});

export function getRuntimeTempDir() {
  if (process.env.CODEMODE_TEMP_DIR) {
    return path.resolve(process.env.CODEMODE_TEMP_DIR);
  }
  return path.join(os.tmpdir(), "antigravity-codemode-streaks");
}

export function getLastWorkspaceHintPath() {
  return path.join(getRuntimeTempDir(), "last-workspace.json");
}

export function recordLastWorkspaceHint(wsPath, conversationId = null) {
  if (!wsPath || typeof wsPath !== "string") return;
  try {
    const fp = getLastWorkspaceHintPath();
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    let prev = {};
    try {
      if (fs.existsSync(fp)) prev = JSON.parse(fs.readFileSync(fp, "utf8")) || {};
    } catch {
      prev = {};
    }
    const payload = {
      workspaceRoot: path.resolve(wsPath),
      conversationId: conversationId || prev.conversationId || "default",
      updatedAt: Date.now()
    };
    fs.writeFileSync(fp, JSON.stringify(payload), "utf8");
  } catch {
    // ignore tmpdir errors
  }
}

export function readLastSessionHint() {
  try {
    const fp = getLastWorkspaceHintPath();
    if (!fs.existsSync(fp)) return null;
    const data = JSON.parse(fs.readFileSync(fp, "utf8"));
    if (Date.now() - Number(data?.updatedAt || 0) < 12 * 3600 * 1000) {
      return {
        workspaceRoot:
          data?.workspaceRoot && fs.existsSync(data.workspaceRoot)
            ? path.resolve(data.workspaceRoot)
            : null,
        conversationId: typeof data?.conversationId === "string" ? data.conversationId : "default"
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function readLastWorkspaceHint() {
  return readLastSessionHint()?.workspaceRoot || null;
}

export function resolveWorkspaceRoot(explicitCwd, workspacePaths) {
  if (explicitCwd && typeof explicitCwd === "string") {
    return path.resolve(explicitCwd);
  }
  if (Array.isArray(workspacePaths) && workspacePaths.length > 0 && workspacePaths[0]) {
    return path.resolve(workspacePaths[0]);
  }
  const envDir =
    process.env.CODEMODE_WORKSPACE ||
    process.env.GEMINI_PROJECT_DIR ||
    process.env.GEMINI_CWD;
  if (envDir) {
    return path.resolve(envDir);
  }

  // In Desktop GUI launches, process.cwd() is often `/` or `$HOME` rather than the open project.
  const cwd = process.cwd();
  const home = os.homedir();
  const rootDir = path.parse(cwd).root;
  if (cwd === rootDir || cwd === home) {
    const hinted = readLastWorkspaceHint();
    if (hinted) return hinted;
  }

  return cwd;
}

export function getGlobalConfigPath() {
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  return path.join(home, ".gemini", "config", "codemode.json");
}

export function getDefaultPluginDataDir() {
  if (process.env.PLUGIN_DATA) return path.resolve(process.env.PLUGIN_DATA);
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  return path.join(home, ".gemini", "config", "plugin-data", "codemode");
}

export function getWorkspaceConfigPath(workspaceRoot) {
  return path.join(workspaceRoot, ".agents", "codemode.json");
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function loadConfig({ workspaceRoot, dataDir } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const globalPath = getGlobalConfigPath();
  const wsPath = getWorkspaceConfigPath(root);
  const dataPath = dataDir ? path.join(dataDir, "codemode.json") : null;

  const globalCfg = readJsonSafe(globalPath) || {};
  const dataCfg = dataPath ? readJsonSafe(dataPath) || {} : {};
  const wsCfg = readJsonSafe(wsPath) || {};

  const merged = {
    ...DEFAULT_CONFIG,
    ...globalCfg,
    ...dataCfg,
    ...wsCfg
  };

  if (!VALID_MODES.has(merged.mode)) {
    merged.mode = DEFAULT_CONFIG.mode;
  }

  if (process.env.CODEMODE_MODE) {
    const envMode = process.env.CODEMODE_MODE.trim().toLowerCase();
    if (VALID_MODES.has(envMode)) {
      merged.mode = envMode;
    }
  }
  if (process.env.CODEMODE_ALLOW_OUTSIDE_WORKSPACE === "1") {
    merged.allowOutsideWorkspace = true;
  }

  return {
    config: merged,
    paths: {
      workspaceRoot: root,
      workspaceConfigPath: wsPath,
      globalConfigPath: globalPath,
      activeSource: fs.existsSync(wsPath)
        ? wsPath
        : dataPath && fs.existsSync(dataPath)
          ? dataPath
          : fs.existsSync(globalPath)
            ? globalPath
            : "defaults"
    }
  };
}

export function saveConfig(updates, { scope = "workspace", workspaceRoot, dataDir } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  let targetPath;
  if (scope === "global") {
    targetPath = getGlobalConfigPath();
  } else if (scope === "data" && dataDir) {
    targetPath = path.join(dataDir, "codemode.json");
  } else {
    targetPath = getWorkspaceConfigPath(root);
  }

  const existing = readJsonSafe(targetPath) || {};
  const next = { ...existing };

  if (updates.mode !== undefined) {
    if (!VALID_MODES.has(updates.mode)) {
      throw new Error(
        `Invalid mode "${updates.mode}". Expected "hybrid", "strict", "smart", or "off".`
      );
    }
    next.mode = updates.mode;
  }
  if (
    typeof updates.hybridReadBudget === "number" &&
    updates.hybridReadBudget >= 0 &&
    updates.hybridReadBudget <= 10
  ) {
    next.hybridReadBudget = Math.floor(updates.hybridReadBudget);
  }
  if (
    typeof updates.hybridEditBudget === "number" &&
    updates.hybridEditBudget >= 0 &&
    updates.hybridEditBudget <= 10
  ) {
    next.hybridEditBudget = Math.floor(updates.hybridEditBudget);
  }
  if (
    typeof updates.timeoutMs === "number" &&
    updates.timeoutMs >= 1000 &&
    updates.timeoutMs <= 300_000
  ) {
    next.timeoutMs = Math.floor(updates.timeoutMs);
  }
  if (
    typeof updates.maxToolCalls === "number" &&
    updates.maxToolCalls >= 1 &&
    updates.maxToolCalls <= 2000
  ) {
    next.maxToolCalls = Math.floor(updates.maxToolCalls);
  }
  if (
    typeof updates.maxOutputBytes === "number" &&
    updates.maxOutputBytes >= 1024 &&
    updates.maxOutputBytes <= 4_194_304
  ) {
    next.maxOutputBytes = Math.floor(updates.maxOutputBytes);
  }
  if (
    typeof updates.mcpIdleTimeoutMs === "number" &&
    updates.mcpIdleTimeoutMs >= 5000 &&
    updates.mcpIdleTimeoutMs <= 3_600_000
  ) {
    next.mcpIdleTimeoutMs = Math.floor(updates.mcpIdleTimeoutMs);
  }
  for (const boolKey of [
    "allowOutsideWorkspace",
    "strictBlockMcp",
    "compactOutput",
    "suppressSuccessTrace",
    "atomicTransactions",
    "enableFileCache",
    "autoAnnotateDesktopTitle"
  ]) {
    if (typeof updates[boolKey] === "boolean") {
      next[boolKey] = updates[boolKey];
    }
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  return { savedTo: targetPath, updated: next };
}
