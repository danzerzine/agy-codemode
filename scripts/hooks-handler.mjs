#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRuntimeTempDir, loadConfig, recordLastWorkspaceHint } from "./lib/config.mjs";

const READ_ONLY_BUILTIN_TOOLS = new Set([
  "view_file",
  "read_file",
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

const CODEMODE_EXEC_TOOLS = new Set([
  "execute",
  "inspect",
  "edit_files",
  "run_checks",
  "git_ops"
]);

const CODEMODE_CWD_TOOLS = new Set([
  ...CODEMODE_EXEC_TOOLS,
  "search",
  "configure"
]);

function stripCodemodePrefix(toolName) {
  if (!toolName) return "";
  const idx = toolName.lastIndexOf("codemode_runtime_");
  if (idx !== -1) {
    return toolName.slice(idx + "codemode_runtime_".length);
  }
  return toolName;
}

function isCodemodeOwnTool(toolName) {
  if (!toolName) return false;
  return (
    toolName.includes("codemode_runtime") ||
    CODEMODE_CWD_TOOLS.has(toolName)
  );
}

function isCodemodeExecuteTool(toolName) {
  if (!toolName) return false;
  return CODEMODE_EXEC_TOOLS.has(stripCodemodePrefix(toolName));
}

function isCodemodeCwdAwareTool(toolName) {
  if (!toolName) return false;
  return CODEMODE_CWD_TOOLS.has(stripCodemodePrefix(toolName));
}

function suggestSemanticTool(toolName) {
  if (READ_ONLY_BUILTIN_TOOLS.has(toolName)) return "inspect";
  if (toolName === "run_command") return "run_checks";
  if (MUTATING_BUILTIN_TOOLS.has(toolName)) return "edit_files";
  return "execute";
}

function unwrapCallMcpTool(toolName, toolArgs) {
  if (toolName !== "call_mcp_tool" || !toolArgs || typeof toolArgs !== "object") {
    return { isCallMcpWrapper: false, serverName: null, effectiveToolName: toolName, effectiveArgs: toolArgs || {} };
  }
  const serverName = typeof toolArgs.ServerName === "string" ? toolArgs.ServerName : "";
  const nestedTool = typeof toolArgs.ToolName === "string" ? toolArgs.ToolName : "";
  const nestedArgs = toolArgs.Arguments && typeof toolArgs.Arguments === "object" ? toolArgs.Arguments : {};
  const effectiveToolName = serverName && nestedTool ? `mcp_${serverName}_${nestedTool}` : toolName;
  return { isCallMcpWrapper: true, serverName, effectiveToolName, effectiveArgs: nestedArgs };
}

function isWrappedTool(toolName, strictBlockMcp, serverName = null) {
  if (!toolName || isCodemodeOwnTool(toolName)) return false;
  if (READ_ONLY_BUILTIN_TOOLS.has(toolName) || MUTATING_BUILTIN_TOOLS.has(toolName)) {
    return true;
  }
  if (strictBlockMcp && (toolName.startsWith("mcp_") || (serverName && serverName !== "codemode_runtime"))) {
    return true;
  }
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
 * Statically extracts target file paths and operations from a CodeMode JS snippet
 * in < 1ms so Antigravity Desktop UI displays clear file/action info even when the LLM
 * forgets to pass `title` or `files` explicitly!
 */
export function inferDesktopSummaryFromCode(code) {
  if (typeof code !== "string" || !code.trim()) {
    return { title: null, files: [] };
  }

  const actions = [];
  const files = new Set();

  const addFile = (raw) => {
    const cleaned = String(raw || "").trim();
    if (!cleaned || cleaned.length > 120 || cleaned.includes("\n")) return;
    if (/^[A-Za-z0-9_./~-]+$/.test(cleaned) && (cleaned.includes("/") || cleaned.includes("."))) {
      files.add(cleaned);
    }
  };

  // Detect file edits / writes
  const writeMatches = [
    ...code.matchAll(/\b(?:write|write_to_file|write_file)\s*\(\s*(?:\{[^}]*?\b(?:path|TargetFile|file_path)\s*:\s*["'`]([^"'`]+)["'`]|["'`]([^"'`]+)["'`])/g)
  ];
  if (writeMatches.length > 0) {
    const fList = writeMatches.map((m) => m[1] || m[2]).filter(Boolean);
    fList.forEach(addFile);
    actions.push(`write ${fList.slice(0, 2).map((p) => path.basename(p)).join(", ") || "files"}`);
  }

  const editMatches = [
    ...code.matchAll(/\b(?:edit|multiEdit|replace_file_content|multi_replace_file_content|edit_file)\s*\(\s*\{[^}]*?\b(?:path|TargetFile|file_path)\s*:\s*["'`]([^"'`]+)["'`]/g)
  ];
  if (editMatches.length > 0) {
    const fList = editMatches.map((m) => m[1]).filter(Boolean);
    fList.forEach(addFile);
    actions.push(`edit ${fList.slice(0, 2).map((p) => path.basename(p)).join(", ")}`);
  }

  // Detect reads / outlines
  const readMatches = [
    ...code.matchAll(/\b(?:read|outline|view_file)\s*\(\s*(?:\{[^}]*?\b(?:path|AbsolutePath|file_path)\s*:\s*["'`]([^"'`]+)["'`]|["'`]([^"'`]+)["'`])/g)
  ];
  if (readMatches.length > 0) {
    const fList = readMatches.map((m) => m[1] || m[2]).filter(Boolean);
    fList.forEach(addFile);
    actions.push(`read ${fList.slice(0, 2).map((p) => path.basename(p)).join(", ")}`);
  }

  // Detect grep / glob
  const grepMatch = /\bgrep(?:_search)?\s*\(\s*(?:\{[^}]*?\b(?:query|Query|pattern)\s*:\s*["'`]([^"'`]+)["'`]|["'`]([^"'`]+)["'`])/.exec(
    code
  );
  if (grepMatch) {
    const q = (grepMatch[1] || grepMatch[2] || "").slice(0, 24);
    actions.push(`grep "${q}"`);
  }

  const globMatch = /\b(?:glob|find_by_name)\s*\(\s*(?:\{[^}]*?\b(?:pattern|Pattern)\s*:\s*["'`]([^"'`]+)["'`]|["'`]([^"'`]+)["'`])/.exec(
    code
  );
  if (globMatch) {
    const pat = (globMatch[1] || globMatch[2] || "").slice(0, 24);
    actions.push(`glob ${pat}`);
  }

  // Detect git.*
  if (/\bgit\.(status|diff|log)\s*\(/.test(code)) {
    actions.push("git inspect");
  }

  // Detect shell commands
  const shellMatch = /\b(?:shell|bash|run_command)\s*\(\s*(?:\{[^}]*?\b(?:command|CommandLine)\s*:\s*["'`]([^"'`]+)["'`]|["'`]([^"'`]+)["'`])/.exec(
    code
  );
  if (shellMatch) {
    const cmd = (shellMatch[1] || shellMatch[2] || "").trim().split(/\s+/).slice(0, 3).join(" ");
    actions.push(`shell "${cmd.slice(0, 28)}"`);
  }

  // Detect upstream MCP calls: mcp.<server>.<tool>(...)
  const mcpMatches = [...code.matchAll(/\bmcp\.([A-Za-z0-9_$]+)\.([A-Za-z0-9_$]+)\s*\(/g)];
  if (mcpMatches.length > 0) {
    const mLabels = [...new Set(mcpMatches.map((m) => `${m[1]}.${m[2]}`))].slice(0, 2);
    actions.push(`mcp ${mLabels.join(", ")}`);
  }

  if (actions.length === 0) {
    return { title: null, files: [] };
  }

  return {
    title: actions.slice(0, 4).join(" · "),
    files: [...files].slice(0, 8)
  };
}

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
  return path.join(getRuntimeTempDir(), `${safeId}.json`);
}

function readTracker(conversationId) {
  const fp = getTrackerPath(conversationId);
  const defaults = {
    streak: 0,
    hybridReadsUsed: 0,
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

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("hooks-handler.mjs")) {
  const phase = process.argv[2] || "pre-tool";
  const payload = await readStdinJson();
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const activeWorkspace = workspacePaths[0] ? path.resolve(workspacePaths[0]) : null;
  const convId = payload.conversationId || "default";
  if (activeWorkspace) recordLastWorkspaceHint(activeWorkspace, convId);
  const { config } = loadConfig({ workspaceRoot: activeWorkspace });

  if (phase === "pre-tool") {
    const rawToolName = payload?.toolCall?.name || "";
    const rawToolArgs = payload?.toolCall?.args || {};
    const { isCallMcpWrapper, serverName, effectiveToolName: toolName, effectiveArgs: toolArgs } =
      unwrapCallMcpTool(rawToolName, rawToolArgs);
    const tracker = readTracker(convId);

    // 1. Calls to CodeMode itself (direct or via lazy `call_mcp_tool`): mark session as MCP-capable, auto-inject `cwd`, and auto-synthesize `title`/`files` when omitted!
    if (isCodemodeOwnTool(toolName)) {
      if (!tracker.hasUsedCodemode || tracker.strictReadDenials > 0 || tracker.hybridReadsUsed > 0) {
        tracker.hasUsedCodemode = true;
        tracker.strictReadDenials = 0;
        tracker.hybridReadsUsed = 0;
        tracker.mcpUnavailableSubagent = false;
        writeTracker(convId, tracker);
      }

      const nestedOverwrite = {};
      if (activeWorkspace && isCodemodeCwdAwareTool(toolName) && !toolArgs.cwd) {
        nestedOverwrite.cwd = activeWorkspace;
      }

      if (
        config.autoAnnotateDesktopTitle !== false &&
        isCodemodeExecuteTool(toolName) &&
        (!toolArgs.title || !toolArgs.files) &&
        typeof toolArgs.code === "string"
      ) {
        const inferred = inferDesktopSummaryFromCode(toolArgs.code);
        if (!toolArgs.title && inferred.title) {
          nestedOverwrite.title = inferred.title;
        }
        if (!toolArgs.files && inferred.files.length > 0) {
          nestedOverwrite.files = inferred.files;
        }
      }

      if (Object.keys(nestedOverwrite).length > 0) {
        const overwrite = isCallMcpWrapper
          ? { Arguments: { ...toolArgs, ...nestedOverwrite } }
          : nestedOverwrite;
        emitJson({ decision: "allow", overwrite });
      }

      emitJson({ decision: "allow" });
    }

    if (config.mode === "off") {
      emitJson({ decision: "allow" });
    }

    // Allow Antigravity artifact writes (codemode_runtime cannot attach ArtifactMetadata)
    if ((toolName === "write_file" || toolName === "edit_file") && toolArgs && toolArgs.ArtifactMetadata) {
      emitJson({ decision: "allow" });
    }

    // 2. Hybrid mode: allow up to `hybridReadBudget` (default 1) fast-path read calls without penalty,
    // while immediately gating mutating tools and multi-read chains into `execute`!
    if (config.mode === "hybrid" && isWrappedTool(toolName, config.strictBlockMcp, serverName)) {
      const isReadOnlyTool = READ_ONLY_BUILTIN_TOOLS.has(toolName);
      if (isReadOnlyTool) {
        if (tracker.mcpUnavailableSubagent || hasExplicitReadOnlySubagentMarker(payload)) {
          if (!tracker.mcpUnavailableSubagent) {
            tracker.mcpUnavailableSubagent = true;
            writeTracker(convId, tracker);
          }
          emitJson({ decision: "allow" });
        }
        if (!tracker.hasUsedCodemode && tracker.strictReadDenials >= 1) {
          tracker.mcpUnavailableSubagent = true;
          writeTracker(convId, tracker);
          emitJson({ decision: "allow" });
        }
        const budget = Number(config.hybridReadBudget ?? 1);
        if ((tracker.hybridReadsUsed || 0) < budget) {
          tracker.hybridReadsUsed = (tracker.hybridReadsUsed || 0) + 1;
          writeTracker(convId, tracker);
          emitJson({ decision: "allow" });
        }
        if (!tracker.hasUsedCodemode) {
          tracker.strictReadDenials = (tracker.strictReadDenials || 0) + 1;
          writeTracker(convId, tracker);
        }
      }

      const suggested = suggestSemanticTool(toolName);
      emitJson({
        decision: "deny",
        reason:
          `[CodeMode hybrid] Batch multi-step reads, edits, shell commands, and MCP calls inside \`codemode_runtime\` -> \`${suggested}({ title: "<what & which files>", code${
            activeWorkspace ? `, cwd: ${JSON.stringify(activeWorkspace)}` : ""
          } })\` (or \`execute\` for mixed steps) so intermediate outputs stay out of context.`
      });
    }

    // 3. Strict mode enforcement with automatic relaxation for read-only / MCP-less subagents
    if (config.mode === "strict" && isWrappedTool(toolName, config.strictBlockMcp, serverName)) {
      const isReadOnlyTool = READ_ONLY_BUILTIN_TOOLS.has(toolName);

      if (isReadOnlyTool) {
        if (tracker.mcpUnavailableSubagent || hasExplicitReadOnlySubagentMarker(payload)) {
          if (!tracker.mcpUnavailableSubagent) {
            tracker.mcpUnavailableSubagent = true;
            writeTracker(convId, tracker);
          }
          emitJson({ decision: "allow" });
        }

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
              `[CodeMode strict] Direct call to "${toolName}" is disabled. Run reads/searches inside \`codemode_runtime\` -> \`inspect({ title: "<short description>", code${
                activeWorkspace ? `, cwd: ${JSON.stringify(activeWorkspace)}` : ""
              } })\`. (If \`codemode_runtime\` is unavailable in this subagent, retry "${toolName}" once to unlock read-only fallback automatically.)`
          });
        }
      }

      const suggested = suggestSemanticTool(toolName);
      emitJson({
        decision: "deny",
        reason:
          `[CodeMode strict] Direct call to "${toolName}" is disabled because all tools are wrapped in CodeMode. ` +
          `Invoke \`codemode_runtime\` -> \`${suggested}({ title: "<short description>", code${
            activeWorkspace ? `, cwd: ${JSON.stringify(activeWorkspace)}` : ""
          } })\` (or \`execute\` for mixed steps) to run workspace tools (\`read\`, \`outline\`, \`write\`, \`edit\`, \`multiEdit\`, \`list\`, \`glob\`, \`grep\`, \`git.*\`, \`shell\`, \`fetch\`) and MCP tools (\`mcp.<server>.<tool>(args)\`) inside a single JavaScript program.`
      });
    }

    emitJson({ decision: "allow" });
  }

  if (phase === "post-tool") {
    const rawToolName = payload?.toolCall?.name || "";
    const rawToolArgs = payload?.toolCall?.args || {};
    const { serverName, effectiveToolName: toolName } = unwrapCallMcpTool(rawToolName, rawToolArgs);
    const tracker = readTracker(convId);

    if (isCodemodeOwnTool(toolName)) {
      tracker.hasUsedCodemode = true;
      tracker.strictReadDenials = 0;
      tracker.hybridReadsUsed = 0;
      tracker.streak = 0;
      writeTracker(convId, tracker);
    } else if (config.mode === "smart" && isWrappedTool(toolName, true, serverName)) {
      tracker.streak = (tracker.streak || 0) + 1;
      writeTracker(convId, tracker);
    }

    emitJson({});
  }

  if (phase === "pre-invocation") {
    const tracker = readTracker(convId);
    const injectSteps = [];

    // Reset single-turn hybrid fast-path read allowance on fresh user turn if previously clean
    if (config.mode === "hybrid" && tracker.hybridReadsUsed > 0 && payload.invocationNum === 0) {
      tracker.hybridReadsUsed = 0;
    }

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
          )}\` and a descriptive \`title\` when calling \`codemode_runtime\` \`execute\` (auto-injected by PreToolUse when omitted).`,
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
              "[CodeMode] Multiple sequential tool calls detected. Prefer batching multi-step reads, searches, edits, shell commands, and MCP calls into a single `codemode_runtime` `execute({ title, code })` call so intermediate outputs stay out of context.",
            metadata: { source: "codemode-plugin" }
          }
        });
      }
    }

    writeTracker(convId, tracker);
    emitJson(injectSteps.length > 0 ? { injectSteps } : {});
  }

  emitJson({});
}
