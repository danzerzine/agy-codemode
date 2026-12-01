#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, recordLastWorkspaceHint } from "./lib/config.mjs";

const READ_ONLY_BUILTIN_TOOLS = new Set([
  "view_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "read_url_content"
]);

const MUTATING_BUILTIN_TOOLS = new Set([
  "write_to_file",
  "write_file",
  "replace_file_content",
  "edit_file",
  "multi_replace_file_content",
  "run_command"
]);

function isCodemodeOwnTool(toolName) {
  if (!toolName) return false;
  return (
    toolName.includes("codemode_runtime") ||
    toolName === "execute" ||
    toolName === "search" ||
    toolName === "configure"
  );
}

function isCodemodeCwdAwareTool(toolName) {
  if (!toolName) return false;
  return (
    toolName.endsWith("codemode_runtime_execute") ||
    toolName.endsWith("codemode_runtime_search") ||
    toolName.endsWith("codemode_runtime_configure") ||
    toolName === "execute" ||
    toolName === "search" ||
    toolName === "configure"
  );
}

function isWrappedTool(toolName, strictBlockMcp) {
  if (!toolName || isCodemodeOwnTool(toolName)) return false;
  if (READ_ONLY_BUILTIN_TOOLS.has(toolName) || MUTATING_BUILTIN_TOOLS.has(toolName)) {
    return true;
  }
  if (strictBlockMcp && toolName.startsWith("mcp_")) return true;
  return false;
}

function expandHome(fp) {
  if (!fp || typeof fp !== "string") return "";
  if (fp.startsWith("~/") || fp.startsWith("~\\")) {
    return path.join(os.homedir(), fp.slice(2));
  }
  return fp;
}

/**
 * Detects whether a workspace path is an isolated Git worktree (where `.git` is a file
 * pointing to `gitdir: .../.git/worktrees/...`) or differs from the base project dir.
 */
function isIsolatedWorktreeOrDifferentRoot(wsPath) {
  if (!wsPath) return false;
  try {
    const resolvedWs = path.resolve(wsPath);
    const dotGit = path.join(resolvedWs, ".git");
    if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
      return true;
    }
    const baseEnv = process.env.GEMINI_PROJECT_DIR || process.env.GEMINI_CWD;
    if (baseEnv && path.resolve(baseEnv) !== resolvedWs) {
      return true;
    }
  } catch {
    // ignore fs stat errors
  }
  return false;
}

/**
 * Checks hook payload metadata and transcript header for explicit read-only / MCP-less subagent hints.
 */
function hasExplicitReadOnlySubagentMarker(payload) {
  const role = String(
    payload?.subagentType || payload?.subagentRole || payload?.agentName || ""
  ).toLowerCase();
  if (role === "research" || role.includes("readonly") || role.includes("read-only")) {
    return true;
  }
  if (payload?.enableMcpTools === false || payload?.enable_mcp_tools === false) {
    return true;
  }

  const rawTranscript = expandHome(payload?.transcriptPath);
  if (rawTranscript && fs.existsSync(rawTranscript)) {
    try {
      const fd = fs.openSync(rawTranscript, "r");
      const buf = Buffer.alloc(16_384);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const head = buf.subarray(0, bytesRead).toString("utf8");
      if (
        head.includes('"subagentType":"research"') ||
        head.includes('"typeName":"research"') ||
        head.includes('"enable_mcp_tools":false')
      ) {
        return true;
      }
    } catch {
      // ignore unreadable transcript
    }
  }
  return false;
}

function getTrackerPath(conversationId) {
  const safeId = String(conversationId || "default").replace(/[^A-Za-z0-9_-]/g, "_");
  return path.join(os.tmpdir(), "antigravity-codemode-streaks", `${safeId}.json`);
}

function readTracker(conversationId) {
  const fp = getTrackerPath(conversationId);
  const defaults = {
    streak: 0,
    hintsSent: 0,
    lastHintAtInvocation: -10,
    hasUsedCodemode: false,
    strictReadDenials: 0,
    mcpUnavailableSubagent: false,
    worktreeNotified: false
  };
  try {
    if (!fs.existsSync(fp)) return defaults;
    return { ...defaults, ...JSON.parse(fs.readFileSync(fp, "utf8")) };
  } catch {
    return defaults;
  }
}

function writeTracker(conversationId, state) {
  const fp = getTrackerPath(conversationId);
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, JSON.stringify(state), "utf8");
  } catch {
    // ignore tmpdir write issues
  }
}

async function readStdinJson() {
  const chunks = [];
  for await (const ch of process.stdin) {
    chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function emitJson(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
  process.exit(0);
}

const phase = process.argv[2] || "pre-tool";
const payload = await readStdinJson();
const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
const activeWorkspace = workspacePaths[0] ? path.resolve(workspacePaths[0]) : null;
if (activeWorkspace) recordLastWorkspaceHint(activeWorkspace);
const { config } = loadConfig({ workspaceRoot: activeWorkspace });
const convId = payload.conversationId || "default";

if (phase === "pre-tool") {
  const toolName = payload?.toolCall?.name || "";
  const toolArgs = payload?.toolCall?.args || {};
  const tracker = readTracker(convId);

  // 1. Calls to CodeMode itself: mark session as MCP-capable and auto-inject worktree `cwd` if omitted
  if (isCodemodeOwnTool(toolName)) {
    if (!tracker.hasUsedCodemode || tracker.strictReadDenials > 0) {
      tracker.hasUsedCodemode = true;
      tracker.strictReadDenials = 0;
      tracker.mcpUnavailableSubagent = false;
      writeTracker(convId, tracker);
    }

    if (activeWorkspace && isCodemodeCwdAwareTool(toolName) && !toolArgs.cwd) {
      emitJson({
        decision: "allow",
        overwrite: { cwd: activeWorkspace }
      });
    }

    emitJson({ decision: "allow" });
  }

  if (config.mode === "off") {
    emitJson({ decision: "allow" });
  }

  // 2. Strict mode enforcement with automatic relaxation for read-only / MCP-less subagents
  if (config.mode === "strict" && isWrappedTool(toolName, config.strictBlockMcp)) {
    const isReadOnlyTool = READ_ONLY_BUILTIN_TOOLS.has(toolName);

    if (isReadOnlyTool) {
      // Immediate allow if explicit subagent metadata indicates read-only / MCP-less worker
      if (tracker.mcpUnavailableSubagent || hasExplicitReadOnlySubagentMarker(payload)) {
        if (!tracker.mcpUnavailableSubagent) {
          tracker.mcpUnavailableSubagent = true;
          writeTracker(convId, tracker);
        }
        emitJson({ decision: "allow" });
      }

      // Deadlock-breaker: if this conversation has NEVER used CodeMode and already received a strict read denial,
      // treat it as an MCP-less subagent (e.g. built-in `research`) and allow read-only tools automatically.
      if (!tracker.hasUsedCodemode && tracker.strictReadDenials >= 1) {
        tracker.mcpUnavailableSubagent = true;
        writeTracker(convId, tracker);
        emitJson({ decision: "allow" });
      }

      if (!tracker.hasUsedCodemode) {
        tracker.strictReadDenials = (tracker.strictReadDenials || 0) + 1;
        writeTracker(convId, tracker);
        emitJson({
          decision: "deny",
          reason:
            `[CodeMode strict] Direct call to "${toolName}" is disabled. Run reads/searches inside \`codemode_runtime\` -> \`execute({ code${
              activeWorkspace ? `, cwd: ${JSON.stringify(activeWorkspace)}` : ""
            } })\`. (If \`codemode_runtime\` is unavailable in this subagent, retry "${toolName}" once to unlock read-only fallback automatically.)`
        });
      }
    }

    emitJson({
      decision: "deny",
      reason:
        `[CodeMode strict] Direct call to "${toolName}" is disabled because all tools are wrapped in CodeMode. ` +
        `Invoke \`codemode_runtime\` -> \`execute({ code${
          activeWorkspace ? `, cwd: ${JSON.stringify(activeWorkspace)}` : ""
        } })\` to run workspace tools (\`read\`, \`write\`, \`edit\`, \`multiEdit\`, \`list\`, \`glob\`, \`grep\`, \`shell\`, \`fetch\`) and MCP tools (\`mcp.<server>.<tool>(args)\`) inside a single JavaScript program.`
    });
  }

  emitJson({ decision: "allow" });
}

if (phase === "post-tool") {
  const toolName = payload?.toolCall?.name || "";
  const tracker = readTracker(convId);

  if (isCodemodeOwnTool(toolName)) {
    tracker.hasUsedCodemode = true;
    tracker.strictReadDenials = 0;
    tracker.streak = 0;
    writeTracker(convId, tracker);
  } else if (config.mode === "smart" && isWrappedTool(toolName, true)) {
    tracker.streak = (tracker.streak || 0) + 1;
    writeTracker(convId, tracker);
  }

  emitJson({});
}

if (phase === "pre-invocation") {
  const tracker = readTracker(convId);
  const injectSteps = [];

  // Notify worker once if operating inside an isolated Git worktree (/swarm or branch subagent)
  if (
    activeWorkspace &&
    !tracker.worktreeNotified &&
    isIsolatedWorktreeOrDifferentRoot(activeWorkspace)
  ) {
    tracker.worktreeNotified = true;
    injectSteps.push({
      systemMessage: {
        systemMessage: `[CodeMode] Isolated workspace/worktree detected: "${activeWorkspace}". Pass \`cwd: ${JSON.stringify(
          activeWorkspace
        )}\` when calling \`codemode_runtime\` \`execute\` (auto-injected by PreToolUse when omitted).`,
        metadata: { source: "codemode-worktree" }
      }
    });
  }

  if (config.mode === "smart") {
    const invNum = typeof payload.invocationNum === "number" ? payload.invocationNum : 0;
    const threshold = Number(config.streakThreshold || 2);
    if (
      tracker.streak >= threshold &&
      (tracker.hintsSent || 0) < 3 &&
      invNum - (tracker.lastHintAtInvocation ?? -10) >= 3
    ) {
      tracker.streak = 0;
      tracker.hintsSent = (tracker.hintsSent || 0) + 1;
      tracker.lastHintAtInvocation = invNum;
      injectSteps.push({
        systemMessage: {
          systemMessage:
            "[CodeMode] Multiple sequential tool calls detected. Prefer batching multi-step reads, searches, edits, shell commands, and MCP calls into a single `codemode_runtime` `execute({ code })` call so intermediate outputs stay out of context.",
          metadata: { source: "codemode-plugin" }
        }
      });
    }
  }

  writeTracker(convId, tracker);
  emitJson(injectSteps.length > 0 ? { injectSteps } : {});
}

emitJson({});
