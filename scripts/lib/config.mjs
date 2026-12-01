import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CONFIG = Object.freeze({
  mode: "strict", // "strict" | "smart" | "off"
  timeoutMs: 60_000,
  maxToolCalls: 200,
  maxOutputBytes: 102_400,
  maxStateBytes: 1_048_576,
  allowOutsideWorkspace: false,
  strictBlockMcp: true,
  streakThreshold: 2
});

export function getLastWorkspaceHintPath() {
  return path.join(os.tmpdir(), "antigravity-codemode-streaks", "last-workspace.json");
}

export function recordLastWorkspaceHint(wsPath) {
  if (!wsPath || typeof wsPath !== "string") return;
  try {
    const fp = getLastWorkspaceHintPath();
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(
      fp,
      JSON.stringify({ workspaceRoot: path.resolve(wsPath), updatedAt: Date.now() }),
      "utf8"
    );
  } catch {
    // ignore tmpdir errors
  }
}

function readLastWorkspaceHint() {
  try {
    const fp = getLastWorkspaceHintPath();
    if (!fs.existsSync(fp)) return null;
    const data = JSON.parse(fs.readFileSync(fp, "utf8"));
    // Use hint if fresh (within last 12 hours) and directory exists
    if (
      data?.workspaceRoot &&
      typeof data.workspaceRoot === "string" &&
      Date.now() - Number(data.updatedAt || 0) < 12 * 3600 * 1000 &&
      fs.existsSync(data.workspaceRoot)
    ) {
      return path.resolve(data.workspaceRoot);
    }
  } catch {
    // ignore
  }
  return null;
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

  if (process.env.CODEMODE_MODE) {
    const envMode = process.env.CODEMODE_MODE.trim().toLowerCase();
    if (["smart", "strict", "off"].includes(envMode)) {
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
    if (!["smart", "strict", "off"].includes(updates.mode)) {
      throw new Error(`Invalid mode "${updates.mode}". Expected "smart", "strict", or "off".`);
    }
    next.mode = updates.mode;
  }
  if (typeof updates.timeoutMs === "number" && updates.timeoutMs >= 1000 && updates.timeoutMs <= 300_000) {
    next.timeoutMs = Math.floor(updates.timeoutMs);
  }
  if (typeof updates.maxToolCalls === "number" && updates.maxToolCalls >= 1 && updates.maxToolCalls <= 2000) {
    next.maxToolCalls = Math.floor(updates.maxToolCalls);
  }
  if (typeof updates.maxOutputBytes === "number" && updates.maxOutputBytes >= 1024 && updates.maxOutputBytes <= 4_194_304) {
    next.maxOutputBytes = Math.floor(updates.maxOutputBytes);
  }
  if (typeof updates.allowOutsideWorkspace === "boolean") {
    next.allowOutsideWorkspace = updates.allowOutsideWorkspace;
  }
  if (typeof updates.strictBlockMcp === "boolean") {
    next.strictBlockMcp = updates.strictBlockMcp;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  return { savedTo: targetPath, updated: next };
}
