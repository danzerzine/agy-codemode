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

/**
 * Steers read-only lookups to `inspect` and all mutating/shell/MCP pipelines to a single `execute`
 * call so models combine `edit + check + git` into 1 atomic turn instead of splitting phases.
 */
function suggestSemanticTool(toolName) {
  if (READ_ONLY_BUILTIN_TOOLS.has(toolName)) return "inspect";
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
 * Statically extracts target file paths and operations from a CodeMode JS/TS snippet
 * in < 1ms so Antigravity Desktop UI displays clear file/action info even when the LLM
 * omits `title` or `files`.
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

  // Detect file writes
  const writeMatches = [
    ...code.matchAll(/\b(?:write|write_to_file|write_file)\s*\(\s*(?:\{[^}]*?\b(?:path|TargetFile|file_path)\s*:\s*["'`]([^"'`]+)["'`]|["'`]([^"'`]+)["'`])/g)
  ];
  if (writeMatches.length > 0) {
    const fList = writeMatches.map((m) => m[1] || m[2]).filter(Boolean);
    fList.forEach(addFile);
    actions.push(`write ${fList.slice(0, 2).map((p) => path.basename(p)).join(", ") || "files"}`);
  }

  // Detect single/multi/batch edits
  const editMatches = [
    ...code.matchAll(/\b(?:edit|multiEdit|batchEdit|replace_file_content|multi_replace_file_content|edit_file)\s*\([\s\S]{0,160}?\b(?:path|TargetFile|file_path)\s*:\s*["'`]([^"'`]+)["'`]/g)
  ];
  if (editMatches.length > 0) {
    const fList = [...new Set(editMatches.map((m) => m[1]).filter(Boolean))];
    fList.forEach(addFile);
    actions.push(`edit ${fList.slice(0, 2).map((p) => path.basename(p)).join(", ")}`);
  }

  // Detect reads / readSymbol / outlines
  const readMatches = [
    ...code.matchAll(/\b(?:read|readSymbol|outline|view_file)\s*\(\s*(?:\{[^}]*?\b(?:path|AbsolutePath|file_path)\s*:\s*["'`]([^"'`]+)["'`]|["'`]([^"'`]+)["'`])/g)
  ];
  if (readMatches.length > 0) {
    const fList = [...new Set(readMatches.map((m) => m[1] || m[2]).filter(Boolean))];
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

  // Detect check() or shell() commands
  const checkMatch = /\bcheck\s*\(\s*(?:\{[^}]*?\bcommand\s*:\s*["'`]([^"'`]+)["'`]|["'`]([^"'`]+)["'`])?/.exec(
    code
  );
  if (checkMatch && /\bcheck\s*\(/.test(code)) {
    const cmd = (checkMatch[1] || checkMatch[2] || "auto").trim().split(/\s+/).slice(0, 3).join(" ");
    actions.push(`check "${cmd.slice(0, 28)}"`);
  } else {
    const shellMatch = /\b(?:shell|bash|run_command)\s*\(\s*(?:\{[^}]*?\b(?:command|CommandLine)\s*:\s*["'`]([^"'`]+)["'`]|["'`]([^"'`]+)["'`])/.exec(
      code
    );
    if (shellMatch) {
      const cmd = (shellMatch[1] || shellMatch[2] || "").trim().split(/\s+/).slice(0, 3).join(" ");
      actions.push(`shell "${cmd.slice(0, 28)}"`);
    }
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
    hybridEditsUsed: 0,
    lastInvocationSeen: -1,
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

    // 1. Calls to CodeMode itself (direct or via lazy `call_mcp_tool`): auto-inject `cwd`, `title`, and `files`
    if (isCodemodeOwnTool(toolName)) {
      if (
        !tracker.hasUsedCodemode ||
        tracker.strictReadDenials > 0 ||
        tracker.hybridReadsUsed > 0 ||
        tracker.hybridEditsUsed > 0
      ) {
        tracker.hasUsedCodemode = true;
        tracker.strictReadDenials = 0;
        tracker.hybridReadsUsed = 0;
        tracker.hybridEditsUsed = 0;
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

    // Allow plugin OAuth/service CLIs and agy CLI in hybrid mode
    if (config.mode === "hybrid" && toolName === "run_command") {
      const cmdLine = String(toolArgs?.CommandLine || toolArgs?.command || "");
      if (/(?:^|[;&|\s\/])(gmail|gdrive|gdocs|gsheets|cos-handoff\.sh|agy)(?:\s|$)/.test(cmdLine)) {
        emitJson({ decision: "allow" });
      }
    }

    // Allow creating brand-new files via native write_file in hybrid mode (avoids JS string-escaping bugs)
    if (config.mode === "hybrid" && toolName === "write_file") {
      const targetPath = toolArgs?.TargetFile || toolArgs?.file_path || toolArgs?.path;
      if (typeof targetPath === "string" && targetPath.trim()) {
        const resolvedTarget = path.isAbsolute(targetPath) ? targetPath : path.resolve(workspaceRoot, targetPath);
        if (!fs.existsSync(resolvedTarget)) {
          emitJson({ decision: "allow" });
        }
      }
    }

    // 2. Hybrid mode: fast-path budgets per turn for simple reads, edits, and single commands
    if (config.mode === "hybrid" && isWrappedTool(toolName, config.strictBlockMcp, serverName)) {
      if (tracker.mcpUnavailableSubagent) {
        emitJson({ decision: "allow" });
      }
      const isReadOnlyTool = READ_ONLY_BUILTIN_TOOLS.has(toolName);
      if (isReadOnlyTool) {
        if (hasExplicitReadOnlySubagentMarker(payload)) {
          tracker.mcpUnavailableSubagent = true;
          writeTracker(convId, tracker);
          emitJson({ decision: "allow" });
        }
        if (!tracker.hasUsedCodemode && tracker.strictReadDenials >= 1) {
          tracker.mcpUnavailableSubagent = true;
          writeTracker(convId, tracker);
          emitJson({ decision: "allow" });
        }
        const budget = Number(config.hybridReadBudget ?? 3);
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

      if (toolName === "run_command") {
        const shellBudget = Number(config.hybridShellBudget ?? 1);
        if ((tracker.hybridShellsUsed || 0) < shellBudget) {
          tracker.hybridShellsUsed = (tracker.hybridShellsUsed || 0) + 1;
          writeTracker(convId, tracker);
          emitJson({ decision: "allow" });
        }
      }

      if (toolName !== "run_command" && MUTATING_BUILTIN_TOOLS.has(toolName)) {
        const editBudget = Number(config.hybridEditBudget ?? 2);
        if ((tracker.hybridEditsUsed || 0) < editBudget) {
          tracker.hybridEditsUsed = (tracker.hybridEditsUsed || 0) + 1;
          writeTracker(convId, tracker);
          emitJson({ decision: "allow" });
        }
      }

      const suggested = suggestSemanticTool(toolName);
      emitJson({
        decision: "deny",
        reason:
          suggested === "inspect"
            ? `[CodeMode hybrid] Batch additional lookups inside \`codemode_runtime\` -> \`inspect({ title: "<goal>", code })\` using \`outline()\`, \`readSymbol()\`, \`grep({ filesOnly: true })\`, and \`Promise.all([...])\`. `
            : `[CodeMode hybrid] Use \`codemode_runtime\` -> \`execute({ title: "<goal>", code })\` for multi-file edits (\`batchEdit\`), noisy tests (\`check\`), or MCP chains so intermediate output stays out of context.`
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
              `[CodeMode strict] Direct "${toolName}" is disabled. Batch reads/searches in \`codemode_runtime\` -> \`inspect({ title: "<goal>", code })\` (\`outline\`, \`readSymbol\`, \`grep\`). (If \`codemode_runtime\` is unavailable in this subagent, retry "${toolName}" once to unlock read-only fallback.)`
          });
        }
      }

      const suggested = suggestSemanticTool(toolName);
      emitJson({
        decision: "deny",
        reason:
          `[CodeMode strict] Direct "${toolName}" is disabled. Invoke \`codemode_runtime\` -> \`${suggested}({ title: "<goal>", code })\` to batch \`outline\`, \`readSymbol\`, \`grep\`, \`batchEdit\`, \`edit\`, \`check\`, \`git.*\`, and \`mcp.<server>.<tool>(args)\` in a single JS/TS turn.`
      });
    }

    emitJson({ decision: "allow" });
  }

  if (phase === "post-tool") {
    const rawToolName = payload?.toolCall?.name || "";
    const rawToolArgs = payload?.toolCall?.args || {};
    const { serverName, effectiveToolName: toolName } = unwrapCallMcpTool(rawToolName, rawToolArgs);

    // Fast exit without disk IO when neither CodeMode nor smart-mode streak tracking applies
    if (!isCodemodeOwnTool(toolName) && config.mode !== "smart") {
      emitJson({});
    }

    const tracker = readTracker(convId);
    if (isCodemodeOwnTool(toolName)) {
      const errText = String(payload?.toolResult?.error || payload?.error || "");
      const mcpBroken = /(?:server name .* not found|is not enabled for server|ECONNREFUSED|MCP error)/i.test(errText);
      if (mcpBroken) {
        tracker.mcpUnavailableSubagent = true;
      } else {
        tracker.hasUsedCodemode = true;
        tracker.mcpUnavailableSubagent = false;
      }
      tracker.strictReadDenials = 0;
      tracker.hybridReadsUsed = 0;
      tracker.hybridEditsUsed = 0;
      tracker.hybridShellsUsed = 0;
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
    const invNum = typeof payload.invocationNum === "number" ? payload.invocationNum : 0;
    let dirty = false;

    // Reset single-turn hybrid fast-path budgets on every new user turn (invocationNum === 0 or counter rewind)
    if (
      config.mode === "hybrid" &&
      (tracker.hybridReadsUsed > 0 || tracker.hybridEditsUsed > 0 || tracker.hybridShellsUsed > 0) &&
      (invNum === 0 || invNum < (tracker.lastInvocationSeen ?? -1))
    ) {
      tracker.hybridReadsUsed = 0;
      tracker.hybridEditsUsed = 0;
      tracker.hybridShellsUsed = 0;
      dirty = true;
    }
    if (tracker.lastInvocationSeen !== invNum) {
      tracker.lastInvocationSeen = invNum;
      dirty = true;
    }

    if (
      activeWorkspace &&
      !tracker.worktreeNotified &&
      isIsolatedWorktreeOrDifferentRoot(activeWorkspace)
    ) {
      tracker.worktreeNotified = true;
      dirty = true;
      injectSteps.push({
        systemMessage: {
          systemMessage: `[CodeMode] Isolated workspace/worktree detected: "${activeWorkspace}". \`cwd\` and \`title\` are auto-injected by PreToolUse when calling \`codemode_runtime\`.`,
          metadata: { source: "codemode-worktree" }
        }
      });
    }

    if (config.mode === "smart") {
      const threshold = Number(config.streakThreshold || 2);
      if (
        tracker.streak >= threshold &&
        (tracker.hintsSent || 0) < 3 &&
        invNum - (tracker.lastHintAtInvocation ?? -10) >= 3
      ) {
        tracker.streak = 0;
        tracker.hintsSent = (tracker.hintsSent || 0) + 1;
        tracker.lastHintAtInvocation = invNum;
        dirty = true;
        injectSteps.push({
          systemMessage: {
            systemMessage:
              "[CodeMode] Multiple sequential tool calls detected. Batch reads, edits, checks, and MCP calls into a single `codemode_runtime` `execute({ title, code })` pipeline (`readSymbol` + `batchEdit` + `check`).",
            metadata: { source: "codemode-plugin" }
          }
        });
      }
    }

    if (dirty) writeTracker(convId, tracker);
    emitJson(injectSteps.length > 0 ? { injectSteps } : {});
  }

  emitJson({});
}
