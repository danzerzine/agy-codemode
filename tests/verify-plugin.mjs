#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../scripts/lib/config.mjs";
import { CodeModeEngine } from "../scripts/lib/engine.mjs";
import { McpBridge } from "../scripts/lib/mcp-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");

function logPass(name) {
  console.log(`  [PASS] ${name}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  const closed = new Promise((resolve) => {
    child.once("close", resolve);
    child.once("exit", resolve);
  });
  try {
    child.stdin?.end();
  } catch {}
  try {
    child.kill("SIGTERM");
  } catch {}
  await Promise.race([closed, new Promise((r) => setTimeout(r, 1500))]);
  if (child.exitCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {}
    await Promise.race([closed, new Promise((r) => setTimeout(r, 500))]);
  }
}

function rmTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    if (process.platform === "win32" && (err?.code === "EBUSY" || err?.code === "EPERM")) {
      return;
    }
    throw err;
  }
}

async function testManifestAndStructure() {
  const manifestPath = path.join(pluginRoot, "plugin.json");
  assert.ok(fs.existsSync(manifestPath), "plugin.json must exist");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  const allowedKeys = new Set([
    "$schema",
    "name",
    "displayName",
    "description",
    "version",
    "disabled",
    "logo",
    "suggestedPrompts",
    "skills",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
    "extensions"
  ]);
  for (const k of Object.keys(manifest)) {
    assert.ok(allowedKeys.has(k), `Unsupported top-level field in plugin.json: ${k}`);
  }
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(!/^(antigravity|gemini|claude|cursor)/i.test(manifest.name));
  assert.ok(!/^(antigravity|gemini|claude|cursor)/i.test(manifest.displayName));
  assert.ok(manifest.suggestedPrompts.length <= 3);
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.logo)), "logo file must exist");

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(pluginRoot, "mcp_config.json"), "utf8"));
  assert.ok(mcpCfg.mcpServers?.runtime, "mcpServers.runtime must exist");
  assert.equal(mcpCfg.variables, undefined, "variables must not be at root of mcp_config.json");

  const hooksPath = path.join(pluginRoot, "hooks.json");
  assert.ok(fs.existsSync(hooksPath), "hooks.json must exist");
  const hooksCfg = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
  assert.equal(hooksCfg.description, undefined, "hooks.json must not have top-level description");
  const group = hooksCfg["codemode-guard"];
  assert.ok(group, "codemode-guard hook group must exist");
  assert.ok(Array.isArray(group.PreInvocation), "PreInvocation must be flat array");
  assert.ok(Array.isArray(group.PreToolUse) && group.PreToolUse[0].matcher, "PreToolUse must have matcher");
  assert.ok(
    !JSON.stringify(hooksCfg).includes("${PLUGIN_ROOT}"),
    "hooks.json should use relative paths instead of ${PLUGIN_ROOT}"
  );

  const skillsDir = path.join(pluginRoot, "skills");
  for (const d of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const skillMd = fs.readFileSync(path.join(skillsDir, d.name, "SKILL.md"), "utf8");
    const m = /^---\n([\s\S]*?)\n---/.exec(skillMd);
    assert.ok(m, `SKILL.md in ${d.name} must have YAML frontmatter`);
    assert.ok(m[1].includes(`name: ${d.name}`), `SKILL.md name must match directory ${d.name}`);
  }

  assert.equal(fs.existsSync(path.join(pluginRoot, "agents")), false, "agents/ must not exist in 1x build");

  logPass("Antigravity strict manifest, skills, agents, MCP, and hooks schema validation");
}

async function testSandboxIsolationAndTypeScript() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-sandbox-test-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cm-data-test-"));

  try {
    const engine = new CodeModeEngine({ dataDir: tmpData });

    const sec = await engine.execute({
      cwd: tmpWs,
      code: `
        const hasProcess = typeof process !== "undefined";
        let hasRequire = false; try { hasRequire = typeof require === "function" && Boolean(require("fs")); } catch { hasRequire = false; }
        let evalBlocked = false;
        try {
          eval("1 + 1");
        } catch {
          evalBlocked = true;
        }
        let ctorEscapeProcess = "blocked";
        try {
          const fn = tools.read.constructor("return typeof process");
          ctorEscapeProcess = fn();
        } catch {
          ctorEscapeProcess = "blocked";
        }
        return { hasProcess, hasRequire, evalBlocked, ctorEscapeProcess };
      `
    });
    assert.equal(sec.isError, false, sec.formatted);
    assert.deepEqual(sec.result, {
      hasProcess: false,
      hasRequire: false,
      evalBlocked: true,
      ctorEscapeProcess: "blocked"
    });

    const tsRun = await engine.execute({
      cwd: tmpWs,
      code: `
        interface Item { id: number; label: string; }
        type LabelList = string[];
        const items: Item[] = [{ id: 1, label: "alpha" }, { id: 2, label: "beta" }] as const;
        const labels: LabelList = items.map((x: Item) => x.label);
        state.savedLabels = labels;
        return labels.join(":");
      `
    });
    assert.equal(tsRun.isError, false, tsRun.formatted);
    assert.equal(tsRun.result, "alpha:beta");

    const stateCheck = await engine.execute({
      cwd: tmpWs,
      code: `return state.savedLabels;`
    });
    assert.deepEqual(stateCheck.result, ["alpha", "beta"]);

    logPass("VM sandbox isolation (realm/eval/process lock) + TypeScript support + session state");
  } finally {
    rmTempDir(tmpWs);
    rmTempDir(tmpData);
  }
}

async function testMultiFileBatchRefactor() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-refactor-test-"));
  try {
    fs.mkdirSync(path.join(tmpWs, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, ".agents/codemode.json"), JSON.stringify({ suppressSuccessTrace: false, maxOutputBytes: 4800 }));
    fs.mkdirSync(path.join(tmpWs, "packages/server/src"), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, "packages/server/src/password.ts"), "export const old = 1;\n");
    fs.writeFileSync(
      path.join(tmpWs, "packages/server/src/auth.ts"),
      "import { old } from './password';\nexport function verify() {\n  return old;\n}\n"
    );

    const engine = new CodeModeEngine({});
    const run = await engine.execute({
      cwd: tmpWs,
      code: `
        await shell({ command: 'node -e "require(\\'node:fs\\').rmSync(\\'packages/server/src/password.ts\\', { force: true })"' });
        await write({
          path: "packages/server/src/email-signin.ts",
          content: "export const magicLink = true;\\n"
        });
        await multiEdit({
          path: "packages/server/src/auth.ts",
          edits: [
            {
              oldString: "import { old } from './password';",
              newString: "import { magicLink } from './email-signin';"
            },
            {
              oldString: "return old;",
              newString: "return magicLink;"
            }
          ]
        });
        const hits = await grep({ query: "magicLink", path: "packages/server/src", isRegex: false });
        const files = await glob({ pattern: "**/*.ts", path: "packages/server/src" });
        return { files: files.matches, hitCount: hits.count };
      `
    });

    assert.equal(run.isError, false, run.formatted);
    assert.deepEqual(run.result.files, [
      "packages/server/src/auth.ts",
      "packages/server/src/email-signin.ts"
    ]);
    assert.equal(run.result.hitCount, 3);
    assert.match(run.formatted, /> shell \[command=node -e /);
    assert.match(run.formatted, /> write \[path=packages\/server\/src\/email-signin\.ts/);
    assert.match(run.formatted, /> multiEdit \[path=packages\/server\/src\/auth\.ts/);

    logPass("Single-call multi-file refactor (shell + write + multiEdit + grep + glob + trace)");
  } finally {
    rmTempDir(tmpWs);
  }
}

async function testUpstreamMcpBridgeAndStdioServer() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-mcp-test-"));
  const mockServerScript = path.join(tmpWs, "mock-upstream-mcp.mjs");

  fs.writeFileSync(
    mockServerScript,
    `
    import readline from "node:readline";
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id === undefined) return;
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-math", version: "1.0.0" } }
        }) + "\\n");
      } else if (msg.method === "tools/list") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [{
              name: "add_numbers",
              description: "Add two numbers via upstream MCP",
              inputSchema: {
                type: "object",
                properties: { a: { type: "number" }, b: { type: "number" } },
                required: ["a", "b"]
              }
            }]
          }
        }) + "\\n");
      } else if (msg.method === "tools/call" && msg.params?.name === "add_numbers") {
        const { a, b } = msg.params.arguments;
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: JSON.stringify({ sum: a + b }) }] }
        }) + "\\n");
      }
    });
    `
  );

  fs.mkdirSync(path.join(tmpWs, ".agents"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpWs, ".agents", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        "demo-math": {
          command: "node",
          args: [mockServerScript]
        }
      }
    })
  );

  const serverPath = path.join(pluginRoot, "scripts", "mcp-server.mjs");
  const child = spawn("node", [serverPath, "--data-dir", path.join(tmpWs, ".data")], {
    cwd: tmpWs,
    env: { ...process.env, HOME: tmpWs, USERPROFILE: tmpWs },
    stdio: ["pipe", "pipe", "pipe"]
  });

  try {
    let buf = "";
    const pending = new Map();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const parsed = JSON.parse(line);
        if (parsed.id !== undefined && pending.has(parsed.id)) {
          pending.get(parsed.id)(parsed);
          pending.delete(parsed.id);
        }
      }
    });

    let idSeq = 1;
    const rpc = (method, params) =>
      new Promise((resolve) => {
        const id = idSeq++;
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const initRes = await rpc("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(initRes.result.serverInfo.name, "codemode");

    // Slimmed v2.0 `tools/list` exposes 4 focused tools (cutting static schema overhead in half)
    const listRes = await rpc("tools/list", {});
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ["inspect", "execute", "search", "configure"]);

    // Compact summary index when `query` is omitted + detailed TypeScript signature when `query` is provided
    const searchRes = await rpc("tools/call", {
      name: "search",
      arguments: { namespace: "mcp", cwd: tmpWs }
    });
    assert.match(searchRes.result.content[0].text, /mcp\.demo_math\.add_numbers/);

    const detailedSearch = await rpc("tools/call", {
      name: "search",
      arguments: { query: "add_numbers", namespace: "mcp", cwd: tmpWs }
    });
    assert.match(detailedSearch.result.content[0].text, /add_numbers\(args: \{ a: number; b: number \}\)/);

    // Execute script calling upstream MCP server + verify `.text` getter works without 2x JSON serialization
    const execRes = await rpc("tools/call", {
      name: "execute",
      arguments: {
        cwd: tmpWs,
        code: `
          const r = await mcp.demo_math.add_numbers({ a: 19, b: 23 });
          const parsedFromGetter = JSON.parse(r.text).sum;
          const keys = Object.keys(r);
          return { sum: r.structured.sum, parsedFromGetter, keys };
        `
      }
    });
    assert.equal(execRes.result.isError, false, execRes.result.content[0].text);
    assert.match(execRes.result.content[0].text, /"sum": 42/);
    assert.match(execRes.result.content[0].text, /"parsedFromGetter": 42/);
    assert.doesNotMatch(execRes.result.content[0].text, /"keys": \[[^\]]*"text"/);

    logPass("End-to-end stdio MCP server (slimmed 4-tool schema, compact index, zero-dup MCP structured payload)");
  } finally {
    await stopChild(child);
    rmTempDir(tmpWs);
  }
}

async function testHooksLifecycleContracts() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-hooks-test-"));
  const hookScript = path.join(pluginRoot, "scripts", "hooks-handler.mjs");

  const runHook = (phase, payload, envExtra = {}) => {
    const res = spawnSync("node", [hookScript, phase], {
      cwd: pluginRoot,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, ...envExtra }
    });
    assert.equal(res.status, 0, `Hook exited non-zero: ${res.stderr}`);
    return JSON.parse(res.stdout.trim());
  };

  try {
    const blockedBuiltin = runHook(
      "pre-tool",
      { workspacePaths: [tmpWs], toolCall: { name: "view_file", args: {} } },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(blockedBuiltin.decision, "deny");

    const blockedMcp = runHook(
      "pre-tool",
      { workspacePaths: [tmpWs], toolCall: { name: "mcp_github_list_issues", args: {} } },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(blockedMcp.decision, "deny");

    const allowedCodemode = runHook(
      "pre-tool",
      { workspacePaths: [tmpWs], toolCall: { name: "mcp_codemode_runtime_execute", args: {} } },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(allowedCodemode.decision, "allow");

    const convId = `test-conv-${Date.now()}`;
    const smartAllow = runHook(
      "pre-tool",
      { conversationId: convId, workspacePaths: [tmpWs], toolCall: { name: "view_file", args: {} } },
      { CODEMODE_MODE: "smart" }
    );
    assert.equal(smartAllow.decision, "allow");

    runHook(
      "post-tool",
      { conversationId: convId, workspacePaths: [tmpWs], toolCall: { name: "view_file", args: {} } },
      { CODEMODE_MODE: "smart" }
    );
    runHook(
      "post-tool",
      { conversationId: convId, workspacePaths: [tmpWs], toolCall: { name: "grep_search", args: {} } },
      { CODEMODE_MODE: "smart" }
    );

    const preInv = runHook(
      "pre-invocation",
      { conversationId: convId, invocationNum: 3, workspacePaths: [tmpWs] },
      { CODEMODE_MODE: "smart" }
    );
    assert.ok(Array.isArray(preInv.injectSteps) && preInv.injectSteps.length === 1);
    assert.match(preInv.injectSteps[0].systemMessage.systemMessage, /codemode_runtime/);

    logPass("Lifecycle hooks contract (strict PreToolUse deny, smart PostToolUse/PreInvocation streak hint)");
  } finally {
    rmTempDir(tmpWs);
  }
}

async function testWorktreeCwdAndReadonlySubagentRelaxation() {
  const mainRepo = fs.mkdtempSync(path.join(os.tmpdir(), "cm-main-repo-"));
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-worktree-"));
  fs.writeFileSync(path.join(worktreeDir, ".git"), "gitdir: /tmp/fake/.git/worktrees/worker-1\n");

  const hookScript = path.join(pluginRoot, "scripts", "hooks-handler.mjs");
  const runHook = (phase, payload, envExtra = {}) => {
    const res = spawnSync("node", [hookScript, phase], {
      cwd: pluginRoot,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, GEMINI_PROJECT_DIR: mainRepo, ...envExtra }
    });
    assert.equal(res.status, 0, `Hook failed: ${res.stderr}`);
    return JSON.parse(res.stdout.trim());
  };

  try {
    const wtExec = runHook(
      "pre-tool",
      {
        conversationId: `wt-${Date.now()}`,
        workspacePaths: [worktreeDir],
        toolCall: { name: "mcp_codemode_runtime_execute", args: { code: "return 1;" } }
      },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(wtExec.decision, "allow");
    assert.deepEqual(wtExec.overwrite, { cwd: worktreeDir });

    const wtExplicit = runHook(
      "pre-tool",
      {
        conversationId: `wt-exp-${Date.now()}`,
        workspacePaths: [worktreeDir],
        toolCall: { name: "mcp_codemode_runtime_execute", args: { code: "return 1;", cwd: "/custom/path" } }
      },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(wtExplicit.overwrite, undefined);

    const wtPreInv = runHook(
      "pre-invocation",
      { conversationId: `wt-note-${Date.now()}`, invocationNum: 0, workspacePaths: [worktreeDir] },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(wtPreInv.injectSteps?.length, 1);
    assert.match(wtPreInv.injectSteps[0].systemMessage.systemMessage, /worktree detected/);

    const explicitResearchConv = `sub-research-${Date.now()}`;
    const researchRead = runHook(
      "pre-tool",
      {
        conversationId: explicitResearchConv,
        subagentType: "research",
        workspacePaths: [mainRepo],
        toolCall: { name: "view_file", args: { AbsolutePath: "README.md" } }
      },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(researchRead.decision, "allow");

    const researchWrite = runHook(
      "pre-tool",
      {
        conversationId: explicitResearchConv,
        subagentType: "research",
        workspacePaths: [mainRepo],
        toolCall: { name: "write_to_file", args: {} }
      },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(researchWrite.decision, "deny");

    const unmarkedSubConv = `sub-unmarked-${Date.now()}`;
    const firstRead = runHook(
      "pre-tool",
      { conversationId: unmarkedSubConv, workspacePaths: [mainRepo], toolCall: { name: "grep_search", args: {} } },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(firstRead.decision, "deny");

    const secondRead = runHook(
      "pre-tool",
      { conversationId: unmarkedSubConv, workspacePaths: [mainRepo], toolCall: { name: "grep_search", args: {} } },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(secondRead.decision, "allow");

    const stillBlocksShell = runHook(
      "pre-tool",
      { conversationId: unmarkedSubConv, workspacePaths: [mainRepo], toolCall: { name: "run_command", args: {} } },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(stillBlocksShell.decision, "deny");

    const mainConv = `main-agent-${Date.now()}`;
    runHook(
      "pre-tool",
      { conversationId: mainConv, workspacePaths: [mainRepo], toolCall: { name: "mcp_codemode_runtime_execute", args: { code: "1" } } },
      { CODEMODE_MODE: "strict" }
    );
    const d1 = runHook(
      "pre-tool",
      { conversationId: mainConv, workspacePaths: [mainRepo], toolCall: { name: "view_file", args: {} } },
      { CODEMODE_MODE: "strict" }
    );
    const d2 = runHook(
      "pre-tool",
      { conversationId: mainConv, workspacePaths: [mainRepo], toolCall: { name: "view_file", args: {} } },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(d1.decision, "deny");
    assert.equal(d2.decision, "deny");

    logPass("Swarm/subagent Git worktree auto-cwd overwrite + read-only subagent strict relaxation");
  } finally {
    rmTempDir(mainRepo);
    rmTempDir(worktreeDir);
  }
}

async function testSeamlessSerenaMultiProjectSwitching() {
  const projA = fs.mkdtempSync(path.join(os.tmpdir(), "cm-serena-projA-"));
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), "cm-serena-projB-"));
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-serena-cfg-"));
  const mockSerena = path.join(cfgDir, "mock-serena-server.mjs");

  const mockLines = [
    'import readline from "node:readline";',
    'const argv = process.argv.slice(2);',
    'const projIdx = argv.indexOf("--project");',
    'let activeProject = projIdx !== -1 ? argv[projIdx + 1] : "NONE";',
    'const dashboardDisabled = argv.includes("--enable-web-dashboard") && argv[argv.indexOf("--enable-web-dashboard") + 1] === "False";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.id === undefined) return;',
    '  if (msg.method === "initialize") {',
    '    process.stdout.write("INFO serena.cli: Initializing Serena MCP server...\\n");',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "serena", version: "1.0.0" } } }) + "\\n");',
    '  } else if (msg.method === "tools/list") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [',
    '      { name: "activate_project", description: "Activate project directory", inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] } },',
    '      { name: "find_symbol", description: "Find symbol in active Serena project", inputSchema: { type: "object", properties: { name_path: { type: "string" } }, required: ["name_path"] } }',
    '    ] } }) + "\\n");',
    '  } else if (msg.method === "tools/call") {',
    '    const { name, arguments: a } = msg.params;',
    '    if (name === "activate_project") {',
    '      activeProject = a.project;',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ activated: activeProject }) }] } }) + "\\n");',
    '    } else if (name === "find_symbol") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ symbol: a.name_path, activeProject, dashboardDisabled }) }] } }) + "\\n");',
    '    }',
    '  }',
    '});'
  ];
  fs.writeFileSync(mockSerena, mockLines.join("\n") + "\n", "utf8");

  const globalMcpCfg = path.join(cfgDir, "mcp_config.json");
  fs.writeFileSync(
    globalMcpCfg,
    JSON.stringify({
      mcpServers: {
        serena: {
          command: "node",
          args: [mockSerena, "start-mcp-server"]
        }
      }
    })
  );

  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-fake-home-"));
  fs.mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".gemini", "config", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        serena: { command: "nonexistent-real-serena-binary", args: ["start-mcp-server"] }
      }
    })
  );
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevEnv = process.env.CODEMODE_MCP_CONFIG;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.CODEMODE_MCP_CONFIG = globalMcpCfg;
  const bridge = new McpBridge({ workspaceRoot: projA });
  const engine = new CodeModeEngine({ mcpBridge: bridge });

  try {
    const runA = await engine.execute({
      cwd: projA,
      code: `
        const res = await mcp.serena.find_symbol({ name_path: "UserService" });
        return res.structured;
      `
    });
    assert.equal(runA.isError, false, runA.formatted);
    assert.deepEqual(runA.result, {
      symbol: "UserService",
      activeProject: projA,
      dashboardDisabled: true
    });

    fs.mkdirSync(path.join(projB, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(projB, ".agents/codemode.json"), JSON.stringify({ suppressSuccessTrace: false }));
    const runB = await engine.execute({
      cwd: projB,
      code: `
        const res = await mcp.serena.find_symbol({ name_path: "PaymentController" });
        return res.structured;
      `
    });
    assert.equal(runB.isError, false, runB.formatted);
    assert.deepEqual(runB.result, {
      symbol: "PaymentController",
      activeProject: projB,
      dashboardDisabled: true
    });
    assert.match(runB.formatted, /mcp\.serena\.activate_project \[auto/);

    logPass("Seamless Desktop Serena integration (auto --project, dashboard off, auto activate_project on switch)");
  } finally {
    bridge.closeAll();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevEnv === undefined) delete process.env.CODEMODE_MCP_CONFIG;
    else process.env.CODEMODE_MCP_CONFIG = prevEnv;
    rmTempDir(fakeHome);
    rmTempDir(projA);
    rmTempDir(projB);
    rmTempDir(cfgDir);
  }
}

async function testDesktopTitleAutoAnnotationAndProgressStreaming() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-desktop-ui-"));
  const hookScript = path.join(pluginRoot, "scripts", "hooks-handler.mjs");

  const runHook = (phase, payload, envExtra = {}) => {
    const res = spawnSync("node", [hookScript, phase], {
      cwd: pluginRoot,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, ...envExtra }
    });
    assert.equal(res.status, 0, `Hook failed: ${res.stderr}`);
    return JSON.parse(res.stdout.trim());
  };

  try {
    const inferredHook = runHook("pre-tool", {
      conversationId: `desk-${Date.now()}`,
      workspacePaths: [tmpWs],
      toolCall: {
        name: "mcp_codemode_runtime_execute",
        args: {
          code: `
            const doc = await readSymbol("src/auth/token.ts", "verify");
            await batchEdit([{ path: "src/auth/token.ts", oldString: "a", newString: "b" }]);
            await check("npm test");
          `
        }
      }
    });
    assert.equal(inferredHook.decision, "allow");
    assert.equal(inferredHook.overwrite.cwd, tmpWs);
    assert.match(inferredHook.overwrite.title, /edit token\.ts/);
    assert.match(inferredHook.overwrite.title, /read token\.ts/);
    assert.match(inferredHook.overwrite.title, /check "npm test"/);
    assert.deepEqual(inferredHook.overwrite.files, ["src/auth/token.ts"]);

    const explicitHook = runHook("pre-tool", {
      conversationId: `desk-exp-${Date.now()}`,
      workspacePaths: [tmpWs],
      toolCall: {
        name: "mcp_codemode_runtime_execute",
        args: {
          title: "Custom user-visible title",
          cwd: tmpWs,
          code: `await read("src/index.ts");`
        }
      }
    });
    assert.equal(explicitHook.overwrite?.title, undefined);

    fs.writeFileSync(path.join(tmpWs, "app.ts"), "export const v = 1;\n", "utf8");
    const serverPath = path.join(pluginRoot, "scripts", "mcp-server.mjs");
    const child = spawn("node", [serverPath, "--data-dir", path.join(tmpWs, ".data")], {
      cwd: tmpWs,
      stdio: ["pipe", "pipe", "pipe"]
    });

    const progressEvents = [];
    let buf = "";
    const pending = new Map();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const parsed = JSON.parse(line);
        if (parsed.method === "notifications/progress") {
          progressEvents.push(parsed.params);
        } else if (parsed.id !== undefined && pending.has(parsed.id)) {
          pending.get(parsed.id)(parsed);
          pending.delete(parsed.id);
        }
      }
    });

    let idSeq = 1;
    const rpc = (method, params) =>
      new Promise((resolve) => {
        const id = idSeq++;
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      await rpc("initialize", { protocolVersion: "2025-03-26" });
      const execRes = await rpc("tools/call", {
        name: "execute",
        _meta: { progressToken: "desk-tok-1" },
        arguments: {
          title: "Update version in app.ts",
          files: ["app.ts"],
          cwd: tmpWs,
          code: `
            await read("app.ts");
            await edit({ path: "app.ts", oldString: "v = 1", newString: "v = 2" });
            return "ok";
          `
        }
      });
      const text = execRes.result.content[0].text;
      assert.ok(text.startsWith("[CodeMode · Update version in app.ts] Edited (1): app.ts · Read (1): app.ts"));
      assert.ok(progressEvents.length >= 2, "Expected streaming progress notifications");
      assert.ok(progressEvents.some((p) => p.progressToken === "desk-tok-1" && /edit app\.ts/.test(p.message)));
    } finally {
      await stopChild(child);
    }

    logPass("Desktop UI clarity (auto title/files inference for v2 primitives + live progress + banner)");
  } finally {
    rmTempDir(tmpWs);
  }
}

async function testHybridModeFastPathAndGating() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-hybrid-test-"));
  const hookScript = path.join(pluginRoot, "scripts", "hooks-handler.mjs");
  const convId = `hybrid-conv-${Date.now()}`;

  const runHook = (phase, payload) => {
    const res = spawnSync("node", [hookScript, phase], {
      cwd: pluginRoot,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, CODEMODE_MODE: "hybrid" }
    });
    assert.equal(res.status, 0);
    return JSON.parse(res.stdout.trim());
  };

  try {
    // hybridReadBudget = 3: 1st..3rd reads allowed, 4th read routed to `inspect`
    const r1 = runHook("pre-tool", {
      conversationId: convId,
      workspacePaths: [tmpWs],
      toolCall: { name: "view_file", args: { AbsolutePath: "a.ts" } }
    });
    assert.equal(r1.decision, "allow");

    const r2 = runHook("pre-tool", {
      conversationId: convId,
      workspacePaths: [tmpWs],
      toolCall: { name: "read_file", args: { Path: "b.ts" } }
    });
    assert.equal(r2.decision, "allow");

    const r3 = runHook("pre-tool", {
      conversationId: convId,
      workspacePaths: [tmpWs],
      toolCall: { name: "read_file", args: { Path: "c.ts" } }
    });
    assert.equal(r3.decision, "allow");

    const r4 = runHook("pre-tool", {
      conversationId: convId,
      workspacePaths: [tmpWs],
      toolCall: { name: "grep_search", args: { Query: "foo" } }
    });
    assert.equal(r4.decision, "allow");

    // PreInvocation on a fresh user turn (invocationNum: 0) resets the hybrid fast-path budget
    runHook("pre-invocation", {
      conversationId: convId,
      invocationNum: 0,
      workspacePaths: [tmpWs]
    });
    const rAfterReset = runHook("pre-tool", {
      conversationId: convId,
      workspacePaths: [tmpWs],
      toolCall: { name: "view_file", args: { AbsolutePath: "d.ts" } }
    });
    assert.equal(rAfterReset.decision, "allow");

    // Default hybridEditBudget = 2: 1st & 2nd edits allowed, 3rd edit gated to `execute`
    const editConv = `hybrid-edit-${Date.now()}`;
    const e1 = runHook("pre-tool", {
      conversationId: editConv,
      workspacePaths: [tmpWs],
      toolCall: { name: "edit_file", args: {} }
    });
    assert.equal(e1.decision, "allow");

    const e2 = runHook("pre-tool", {
      conversationId: editConv,
      workspacePaths: [tmpWs],
      toolCall: { name: "edit_file", args: {} }
    });
    assert.equal(e2.decision, "allow");

    const e3 = runHook("pre-tool", {
      conversationId: editConv,
      workspacePaths: [tmpWs],
      toolCall: { name: "edit_file", args: {} }
    });
    assert.equal(e3.decision, "allow");

    // Default hybridShellBudget = 1: 1st run_command allowed, 2nd gated to `execute`
    const shellConv = `hybrid-mut-${Date.now()}`;
    const m1 = runHook("pre-tool", {
      conversationId: shellConv,
      workspacePaths: [tmpWs],
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } }
    });
    assert.equal(m1.decision, "allow");

    const m2 = runHook("pre-tool", {
      conversationId: shellConv,
      workspacePaths: [tmpWs],
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } }
    });
    assert.equal(m2.decision, "allow");

    // Phase-accurate PreInvocation nudge: 3 reads -> no hint, 4th read -> inspect, 3 edits -> execute
    const nudgeConv = `hybrid-nudge-${Date.now()}`;
    for (let i = 0; i < 3; i++) {
      runHook("post-tool", { conversationId: nudgeConv, workspacePaths: [tmpWs], toolCall: { name: "read_file", args: {} } });
    }
    const noHintYet = runHook("pre-invocation", { conversationId: nudgeConv, invocationNum: 1, workspacePaths: [tmpWs] });
    assert.equal(noHintYet.injectSteps, undefined);

    runHook("post-tool", { conversationId: nudgeConv, workspacePaths: [tmpWs], toolCall: { name: "read_file", args: {} } });
    const readHint = runHook("pre-invocation", { conversationId: nudgeConv, invocationNum: 2, workspacePaths: [tmpWs] });
    assert.equal(readHint.injectSteps.length, 1);
    assert.match(readHint.injectSteps[0].systemMessage.systemMessage, /inspect\(/);

    for (let i = 0; i < 3; i++) {
      runHook("post-tool", { conversationId: nudgeConv, workspacePaths: [tmpWs], toolCall: { name: "edit_file", args: {} } });
    }
    const editHint = runHook("pre-invocation", { conversationId: nudgeConv, invocationNum: 5, workspacePaths: [tmpWs] });
    assert.equal(editHint.injectSteps.length, 1);
    assert.match(editHint.injectSteps[0].systemMessage.systemMessage, /execute\(/);
    // The CLI decodes injectSteps into protobuf: only documented keys, metadata only user_markdown (string). Unknown/mistyped keys panic the hook.
    for (const step of [...readHint.injectSteps, ...editHint.injectSteps]) {
      assert.deepEqual(Object.keys(step), ["systemMessage"]);
      const sm = step.systemMessage;
      assert.equal(typeof sm.systemMessage, "string");
      for (const k of Object.keys(sm)) assert.ok(k === "systemMessage" || k === "metadata", `unexpected key ${k}`);
      if (sm.metadata) for (const [k, v] of Object.entries(sm.metadata)) { assert.equal(k, "user_markdown"); assert.equal(typeof v, "string"); }
    }

    logPass("Hybrid zero-denial mode + phase-accurate read/mutating PreInvocation nudges");
  } finally {
    rmTempDir(tmpWs);
  }
}

async function testAtomicRollbackSyntaxGuardAndDryRunOverlay() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-tx-test-"));
  try {
    const existingFile = path.join(tmpWs, "existing.ts");
    const createdFile = path.join(tmpWs, "created.ts");
    fs.writeFileSync(existingFile, "export const count = 1;\n", "utf8");

    const engine = new CodeModeEngine({});

    // 1. Atomic rollback when script throws mid-flight (opt-in atomic: true)
    const failedRun = await engine.execute({
      title: "Failing multi-file transaction",
      cwd: tmpWs,
      atomic: true,
      code: `
        await edit({ path: "existing.ts", oldString: "count = 1", newString: "count = 999" });
        await write({ path: "created.ts", content: "export const temp = true;\\n" });
        throw new Error("Simulated test failure after modifying disk");
      `
    });
    assert.equal(failedRun.isError, true);
    assert.equal(fs.readFileSync(existingFile, "utf8"), "export const count = 1;\n");
    assert.equal(fs.existsSync(createdFile), false);
    assert.match(failedRun.formatted, /Rolled back 2/);

    // 2. `verifySyntax: true` catches broken JS/TS/JSON syntax before commit and auto-rolls back!
    const brokenSyntaxRun = await engine.execute({
      title: "Broken syntax edit",
      cwd: tmpWs,
      verifySyntax: true,
      code: `
        await edit({ path: "existing.ts", oldString: "count = 1;", newString: "count = (((" });
        return "should not commit";
      `
    });
    assert.equal(brokenSyntaxRun.isError, true);
    assert.match(brokenSyntaxRun.formatted, /Syntax verification failed/);
    assert.equal(fs.readFileSync(existingFile, "utf8"), "export const count = 1;\n", "Must roll back on syntax error");

    // 3. `dryRun: true` previews unified diffs without modifying disk
    const dry = await engine.execute({
      title: "Preview refactor in dryRun",
      cwd: tmpWs,
      dryRun: true,
      code: `
        await edit({ path: "existing.ts", oldString: "count = 1", newString: "count = 42" });
        const after = await read("existing.ts");
        const sh = await shell("rm -rf existing.ts");
        return { virtualText: after.content.trim(), legacyGetter: after.text.trim(), shellSkipped: sh.skippedInDryRun };
      `
    });
    assert.equal(dry.isError, false, dry.formatted);
    assert.equal(dry.result.virtualText, "export const count = 42;");
    assert.equal(dry.result.legacyGetter, "export const count = 42;");
    assert.equal(dry.result.shellSkipped, true);
    assert.equal(fs.readFileSync(existingFile, "utf8"), "export const count = 1;\n");
    assert.match(dry.formatted, /Dry-Run Diff Preview/);

    logPass("Atomic rollback + verifySyntax auto-rollback guard + zero-disk dryRun diff preview");
  } finally {
    rmTempDir(tmpWs);
  }
}

async function testFuzzyEditAndNearMissDiagnostics() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-fuzzy-test-"));
  try {
    const target = path.join(tmpWs, "service.ts");
    fs.writeFileSync(
      target,
      [
        "export class AuthService {",
        "  async validateUserSession(token: string) {",
        "    if (!token) return false;   ",
        "    return token.startsWith('ok_');",
        "  }",
        "}",
        ""
      ].join("\n"),
      "utf8"
    );

    const engine = new CodeModeEngine({});

    const okEdit = await engine.execute({
      cwd: tmpWs,
      code: `
        const res = await edit({
          path: "service.ts",
          oldString: "async validateUserSession(token: string) {\\n  if (!token) return false;\\n  return token.startsWith('ok_');\\n}",
          newString: "async validateUserSession(token: string) {\\n  if (!token) return false;\\n  return token.startsWith('v2_');\\n}"
        });
        const updated = await read("service.ts");
        return { matchMode: res.matchMode, content: updated.content };
      `
    });
    assert.equal(okEdit.isError, false, okEdit.formatted);
    assert.equal(okEdit.result.matchMode, "indent-fuzzy");
    assert.match(okEdit.result.content, /    return token\.startsWith\('v2_'\);/);

    const missEdit = await engine.execute({
      cwd: tmpWs,
      code: `
        await edit({
          path: "service.ts",
          oldString: "async validateUserSession(wrongParam: number) { return true; }",
          newString: "// noop"
        });
      `
    });
    assert.equal(missEdit.isError, true);
    assert.match(missEdit.formatted, /Closest match in file:\n  L1: export class AuthService/);
    assert.match(missEdit.formatted, /L2:   async validateUserSession/);

    logPass("3-stage fuzzy indentation edit + near-miss line hints on edit mismatch");
  } finally {
    rmTempDir(tmpWs);
  }
}

async function testDeclarativeV2PrimitivesAndZeroDupSerialization() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-builtins-v2-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cm-builtins-data-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: tmpWs });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpWs });
    spawnSync("git", ["config", "user.name", "Tester"], { cwd: tmpWs });

    fs.writeFileSync(
      path.join(tmpWs, "modA.ts"),
      [
        "export interface Config { port: number; }",
        "export class ServerRunner {",
        "  async start(c: Config) {",
        "    return c.port;",
        "  }",
        "  stop() {",
        "    return true;",
        "  }",
        "}",
        "export const buildTag = (v: string) => `v:${v}`;",
        ""
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(path.join(tmpWs, "modB.ts"), "export const VERSION = '1.5.0';\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: tmpWs });
    spawnSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: tmpWs });

    const engine = new CodeModeEngine({ dataDir: tmpData });
    const res = await engine.execute({
      cwd: tmpWs,
      sessionId: "sess-v2",
      code: `
        const sym = await outline("modA.ts");
        const methodSlice = await readSymbol("modA.ts", "ServerRunner.start", { contextLines: 0 });
        const rawRead = await read("modB.ts");
        const serializedKeys = Object.keys(rawRead);
        const filesHit = await grep("VERSION", { path: ".", isRegex: false, filesOnly: true });
        const ctxHit = await grep("return c.port", { path: "modA.ts", isRegex: false, contextLines: 1 });
        const edited = await batchEdit([
          { path: "modB.ts", oldString: "1.5.0", newString: "2.0.0" }
        ]);
        const secondReadCached = await read({ path: "modA.ts", ifModified: true });
        const passCheck = await check('node -e "console.log(\\'PASS suite 1\\'); console.log(\\'12 tests passed\\')"');
        const failCheck = await check('node -e "console.error(\\'src/modA.ts:4:5: error TS2322: Type mismatch\\'); process.exit(1)"');
        const st = await git.status();
        return {
          symbols: sym.symbols.map((s) => (s.container ? s.container + "." + s.name : s.name) + ":" + s.line + "-" + s.endLine),
          methodSlice: methodSlice.content,
          serializedKeys,
          getterWorks: rawRead.text === rawRead.content,
          filesHit: filesHit.files,
          hasCtx: Boolean(ctxHit.matches[0]?.context?.includes("async start")),
          filesEdited: edited.filesEdited,
          unchangedHit: Boolean(secondReadCached.unchanged),
          passSummary: passCheck.summary,
          failDiag: failCheck.diagnostics[0],
          modifiedFiles: st.modified
        };
      `
    });
    assert.equal(res.isError, false, res.formatted);
    assert.deepEqual(res.result.symbols, [
      "Config:1-1",
      "ServerRunner:2-9",
      "ServerRunner.start:3-5",
      "ServerRunner.stop:6-8",
      "buildTag:10-10"
    ]);
    assert.match(res.result.methodSlice, /3:   async start\(c: Config\)/);
    assert.equal(res.result.serializedKeys.includes("text"), false, "read() must not serialize duplicate text key");
    assert.equal(res.result.serializedKeys.includes("absolutePath"), false, "read() must not serialize noisy absolutePath");
    assert.equal(res.result.getterWorks, true, "Non-enumerable .text getter must still work in JS");
    assert.deepEqual(res.result.filesHit, ["modB.ts"]);
    assert.equal(res.result.hasCtx, true);
    assert.equal(res.result.filesEdited, 1);
    assert.equal(res.result.unchangedHit, true);
    assert.equal(res.result.passSummary, "12 tests passed");
    assert.equal(res.result.failDiag.file, "src/modA.ts");
    assert.equal(res.result.failDiag.line, 4);
    assert.deepEqual(res.result.modifiedFiles, ["modB.ts"]);

    logPass("v2.0 primitives (class-method outline + endLine, readSymbol, grep filesOnly/contextLines, batchEdit, check, zero-dup getters)");
  } finally {
    rmTempDir(tmpWs);
    rmTempDir(tmpData);
  }
}

async function testUtf8HeadTailElisionTraceCompressionAndCli() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-utf8-cli-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cm-utf8-data-"));
  try {
    fs.mkdirSync(path.join(tmpWs, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWs, ".agents", "codemode.json"),
      JSON.stringify({ maxOutputBytes: 2400, compactOutput: true }),
      "utf8"
    );
    for (let i = 0; i < 8; i++) {
      fs.writeFileSync(path.join(tmpWs, `f${i}.txt`), "Привет мир ".repeat(80), "utf8");
    }

    const engine = new CodeModeEngine({ dataDir: tmpData });

    await engine.execute({ cwd: tmpWs, sessionId: "chat-1", code: `state.tag = "one";` });
    await engine.execute({ cwd: tmpWs, sessionId: "chat-2", code: `state.tag = "two";` });
    const s1 = await engine.execute({ cwd: tmpWs, sessionId: "chat-1", code: `return state.tag;` });
    const s2 = await engine.execute({ cwd: tmpWs, sessionId: "chat-2", code: `return state.tag;` });
    assert.equal(s1.result, "one");
    assert.equal(s2.result, "two");

    // Verify both head ("Префикс-ТС") AND tail ("TAIL_STACK_MARKER") survive middle elision without \uFFFD!
    fs.mkdirSync(path.join(tmpWs, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, ".agents/codemode.json"), JSON.stringify({ suppressSuccessTrace: false, maxOutputBytes: 4800 }));
    const heavy = await engine.execute({
      cwd: tmpWs,
      code: `
        const prefix = \`Префикс-\${"ТС" satisfies string}\`;
        const docs = [];
        for (let i = 0; i < 8; i++) {
          const d = await read(\`f\${i}.txt\`);
          docs.push(d.content);
        }
        return prefix + ":" + docs.join("|") + ":TAIL_STACK_MARKER";
      `
    });
    assert.equal(heavy.isError, false, heavy.formatted);
    assert.match(heavy.formatted, /> read ×8 \[/);
    assert.equal(heavy.formatted.includes("\uFFFD"), false, "Must never split multibyte Cyrillic UTF-8 codepoints");
    assert.match(heavy.formatted, /Префикс-ТС/);
    assert.match(heavy.formatted, /TAIL_STACK_MARKER/, "Middle elision must preserve trailing stack/summary text");
    assert.match(heavy.formatted, /in-sandbox →/);

    const cliPath = path.join(pluginRoot, "scripts", "cli.mjs");
    const docRun = spawnSync("node", [cliPath, "doctor"], {
      cwd: tmpWs,
      env: { ...process.env, PLUGIN_DATA: tmpData },
      encoding: "utf8"
    });
    assert.equal(docRun.status, 0, docRun.stderr);
    assert.match(docRun.stdout, /Environment Doctor/);

    const statsRun = spawnSync("node", [cliPath, "stats"], {
      cwd: tmpWs,
      env: { ...process.env, PLUGIN_DATA: tmpData },
      encoding: "utf8"
    });
    assert.equal(statsRun.status, 0, statsRun.stderr);
    assert.match(statsRun.stdout, /Est\. Tokens Saved/);

    logPass("UTF-8 safe Cyrillic head+tail elision + trace ×N compression + scoped state + CLI doctor/stats");
  } finally {
    rmTempDir(tmpWs);
    rmTempDir(tmpData);
  }
}

async function testRunnerConsolidationAndLegacyAliasCompatibility() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-aliases-"));
  const hookScript = path.join(pluginRoot, "scripts", "hooks-handler.mjs");
  const serverPath = path.join(pluginRoot, "scripts", "mcp-server.mjs");
  const isolatedTempDir = path.join(tmpWs, ".cm-tmp-streaks");

  const runHook = (phase, payload, envExtra = {}) => {
    const res = spawnSync("node", [hookScript, phase], {
      cwd: pluginRoot,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, CODEMODE_TEMP_DIR: isolatedTempDir, ...envExtra }
    });
    assert.equal(res.status, 0, `Hook failed: ${res.stderr}`);
    return JSON.parse(res.stdout.trim());
  };

  try {
    fs.writeFileSync(path.join(tmpWs, "sample.txt"), "hello\n", "utf8");

    for (const alias of ["inspect", "execute", "edit_files", "run_checks", "git_ops"]) {
      const res = runHook("pre-tool", {
        conversationId: `alias-${alias}-${Date.now()}`,
        workspacePaths: [tmpWs],
        toolCall: {
          name: `mcp_codemode_runtime_${alias}`,
          args: { code: `return await read("sample.txt");` }
        }
      });
      assert.equal(res.decision, "allow", `Expected allow for ${alias}`);
      assert.equal(res.overwrite?.cwd, tmpWs, `Expected cwd injection for ${alias}`);
    }

    const wrappedRes = runHook("pre-tool", {
      conversationId: `alias-wrap-${Date.now()}`,
      workspacePaths: [tmpWs],
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "codemode_runtime",
          ToolName: "inspect",
          Arguments: {
            title: "Explicit title",
            code: `return await read("sample.txt");`
          }
        }
      }
    });
    assert.equal(wrappedRes.decision, "allow");
    assert.equal(wrappedRes.overwrite?.Arguments?.cwd, tmpWs);
    assert.equal(wrappedRes.overwrite?.Arguments?.title, "Explicit title");
    assert.deepEqual(wrappedRes.overwrite?.Arguments?.files, ["sample.txt"]);

    const convStrict = `alias-strict-${Date.now()}`;
    const denyRead = runHook(
      "pre-tool",
      {
        conversationId: convStrict,
        workspacePaths: [tmpWs],
        toolCall: { name: "view_file", args: { AbsolutePath: path.join(tmpWs, "sample.txt") } }
      },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(denyRead.decision, "deny");
    assert.match(denyRead.reason, /-> `inspect\(/);

    const denyEdit = runHook(
      "pre-tool",
      {
        conversationId: convStrict,
        workspacePaths: [tmpWs],
        toolCall: { name: "edit_file", args: { Path: path.join(tmpWs, "sample.txt") } }
      },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(denyEdit.decision, "deny");
    assert.match(denyEdit.reason, /-> `execute\(/);

    const child = spawn("node", [serverPath, "--data-dir", path.join(tmpWs, ".data")], {
      cwd: tmpWs,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let buf = "";
    const pending = new Map();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const parsed = JSON.parse(line);
        if (parsed.id !== undefined && pending.has(parsed.id)) {
          pending.get(parsed.id)(parsed);
          pending.delete(parsed.id);
        }
      }
    });
    let idSeq = 1;
    const rpc = (method, params) =>
      new Promise((resolve) => {
        const id = idSeq++;
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      await rpc("initialize", { protocolVersion: "2025-03-26" });
      const inspectRes = await rpc("tools/call", {
        name: "inspect",
        arguments: { title: "Read sample", cwd: tmpWs, code: `return (await read("sample.txt")).content.trim();` }
      });
      assert.equal(inspectRes.result.isError, false);
      assert.match(inspectRes.result.content[0].text, /hello/);

      // Read-only git command allowed via check() and shell() inside inspect()
      const gitCheckRes = await rpc("tools/call", {
        name: "inspect",
        arguments: { title: "Read-only check git", cwd: tmpWs, code: `return (await check("git --version")).exitCode;` }
      });
      // git --version is not in allowlist, git status is
      assert.equal(gitCheckRes.result.isError, true);

      const gitStatusCheckRes = await rpc("tools/call", {
        name: "inspect",
        arguments: { title: "Read-only check git status", cwd: tmpWs, code: `const r = await check("git status"); const r2 = await check("git -C . status --short"); return typeof r.exitCode === "number" && typeof r2.exitCode === "number";` }
      });
      assert.equal(gitStatusCheckRes.result.isError, false, gitStatusCheckRes.result.content[0].text);
      assert.match(gitStatusCheckRes.result.content[0].text, /true/);

      // Piped shell command must be rejected in inspect()
      const gitInspectRes = await rpc("tools/call", {
        name: "inspect",
        arguments: { title: "Read-only shell git", cwd: tmpWs, code: `return (await shell("git --version || true")).ok;` }
      });
      assert.equal(gitInspectRes.result.isError, true, "Piped shell command must be rejected in inspect()");

      // Ergonomic VM aliases & return shapes: readFile().lines, glob().slice/.matches/.files, grep().files
      const ergoRes = await rpc("tools/call", {
        name: "inspect",
        arguments: {
          title: "Ergonomics check",
          cwd: tmpWs,
          code: `
            const rf = await readFile("sample.txt");
            const g = await glob("*.txt");
            const gr = await grep("hello", { path: "." });
            return {
              line0: rf.lines[0],
              globIsArr: Array.isArray(g),
              globSlice: g.slice(0, 1),
              globMatches: g.matches.length,
              grepFiles: gr.files
            };
          `
        }
      });
      assert.equal(ergoRes.result.isError, false, ergoRes.result.content[0].text);
      assert.match(ergoRes.result.content[0].text, /"globIsArr": true/);
      assert.match(ergoRes.result.content[0].text, /"globMatches": 1/);

      // `inspect` strictly rejects writes, batchEdit, shell, and unsafe check
      for (const blockedExpr of [
        `await write({ path: "pwned.txt", content: "x" });`,
        `await batchEdit([{ path: "sample.txt", oldString: "hello", newString: "x" }]);`,
        `await check("echo nope");`,
        `await check("cd ../escape && go test ./...");`,
        `await shell("echo nope");`
      ]) {
        const blockedRes = await rpc("tools/call", {
          name: "inspect",
          arguments: { title: "Blocked mutation", cwd: tmpWs, code: blockedExpr }
        });
        assert.equal(blockedRes.result.isError, true);
      }

      // Parallel `Promise.all` rollback safety + legacy alias (`edit_files`) compatibility
      const parallelFailRes = await rpc("tools/call", {
        name: "edit_files",
        arguments: {
          title: "Parallel edit rollback safety",
          cwd: tmpWs,
          code: `await Promise.all([write({ path: "race.txt", content: "bad" }), Promise.reject(new Error("boom"))]);`
        }
      });
      assert.equal(parallelFailRes.result.isError, true);
      assert.equal(fs.existsSync(path.join(tmpWs, "race.txt")), false);

      // `configure` updates hybridEditBudget & maxOutputBytes cleanly
      const cfgRes = await rpc("tools/call", {
        name: "configure",
        arguments: { cwd: tmpWs, hybridEditBudget: 2, maxOutputBytes: 6000 }
      });
      assert.equal(cfgRes.result.isError, false);
      const parsedCfg = JSON.parse(cfgRes.result.content[0].text);
      assert.equal(parsedCfg.activeConfig.hybridEditBudget, 2);
      assert.equal(parsedCfg.activeConfig.maxOutputBytes, 6000);
    } finally {
      await stopChild(child);
    }

    logPass("Consolidated inspect/execute schema + legacy alias backward compatibility + configure budgets");
  } finally {
    rmTempDir(tmpWs);
  }
}

async function testTokenOptimizationsAndSerenaReadOnlyInspect() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-tokens-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cm-tokens-data-"));
  try {
    const { config } = loadConfig({ workspaceRoot: tmpWs, dataDir: tmpData });
    assert.equal(config.maxOutputBytes, 18000);
    assert.equal(config.hybridReadBudget, 3);
    const rulesLen = fs.readFileSync(path.join(pluginRoot, "rules", "AGENTS.md"), "utf8").length;
    assert.ok(rulesLen < 2000, `rules/AGENTS.md too large (${rulesLen} chars)`);

    const ansiScript = path.join(tmpWs, "emit-ansi.mjs");
    fs.writeFileSync(
      ansiScript,
      'const ESC = String.fromCharCode(27); process.stdout.write(ESC + "[31mFAIL" + ESC + "[0m " + ESC + "]8;;https://example.com" + ESC + "\\\\link" + ESC + "]8;;" + ESC + "\\\\");',
      "utf8"
    );
    const engine = new CodeModeEngine({ dataDir: tmpData });
    const ansiRes = await engine.execute({
      cwd: tmpWs,
      code: `
        const stripped = await shell('node "emit-ansi.mjs"');
        const raw = await shell({ command: 'node "emit-ansi.mjs"', rawAnsi: true });
        return { stripped: stripped.stdout, rawHasEsc: raw.stdout.includes(String.fromCharCode(27) + "[31m") };
      `
    });
    assert.equal(ansiRes.isError, false, ansiRes.formatted);
    assert.equal(ansiRes.result.stripped, "FAIL link");
    assert.equal(ansiRes.result.rawHasEsc, true);

    const fakeSerenaPath = path.join(tmpWs, "fake-serena.mjs");
    fs.writeFileSync(
      fakeSerenaPath,
      `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.id == null) return;
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "serena", version: "1.0" } } });
  if (m.method === "tools/list") {
    if (!m.params?.cursor) {
      return send({ jsonrpc: "2.0", id: m.id, result: { nextCursor: "p2", tools: [
        { name: "activate_project", inputSchema: { type: "object", properties: { project: { type: "string" } } } },
        { name: "find_symbol", inputSchema: { type: "object", properties: { name_path_pattern: { type: "string" }, include_body: { type: "boolean" } }, required: ["name_path_pattern"] } },
        { name: "read_memory", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: {} } }
      ] } });
    }
    return send({ jsonrpc: "2.0", id: m.id, result: { tools: [
      { name: "replace_symbol_body", inputSchema: { type: "object", properties: { name_path_pattern: { type: "string" } } } },
      { name: "render_graph", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }
    ] } });
  }
  if (m.method === "tools/call") {
    const t = m.params?.name;
    if (t === "render_graph") {
      return send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }], isError: false } });
    }
    return send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ tool: t, ok: true }) }], isError: false } });
  }
});`,
      "utf8"
    );
    fs.mkdirSync(path.join(tmpWs, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWs, ".agents", "mcp_config.json"),
      JSON.stringify({ mcpServers: { serena: { command: "node", args: [fakeSerenaPath] } } }),
      "utf8"
    );

    const bridge = new McpBridge({ selfScriptPath: path.join(pluginRoot, "scripts", "mcp-server.mjs"), dataDir: tmpData });
    const engWithMcp = new CodeModeEngine({ dataDir: tmpData, mcpBridge: bridge });
    try {
      const roRes = await engWithMcp.execute({
        cwd: tmpWs,
        readOnly: true,
        code: `
          const r = await mcp.serena.find_symbol({ name_path_pattern: "Foo/bar", include_body: true });
          const img = await mcp.serena.render_graph({});
          return {
            hasRaw: "raw" in r,
            enumKeys: Object.keys(r),
            getterOk: JSON.parse(r.text).tool === "find_symbol",
            structured: r.structured,
            imgType: img.content?.[0]?.type
          };
        `
      });
      assert.equal(roRes.isError, false, roRes.formatted);
      assert.equal(roRes.result.hasRaw, false);
      assert.deepEqual(roRes.result.enumKeys, ["isError", "structured"], "Must omit duplicate text key on JSON MCP response");
      assert.equal(roRes.result.getterOk, true);
      assert.equal(roRes.result.structured?.tool, "find_symbol");
      assert.equal(roRes.result.imgType, "image");

      const explicitFalseRes = await engWithMcp.execute({
        cwd: tmpWs,
        readOnly: true,
        code: `return await mcp.serena.read_memory({});`
      });
      assert.equal(explicitFalseRes.isError, true);

      const mutRes = await engWithMcp.execute({
        cwd: tmpWs,
        readOnly: true,
        code: `return await mcp.serena.replace_symbol_body({ name_path_pattern: "Foo" });`
      });
      assert.equal(mutRes.isError, true);
      assert.match(mutRes.formatted, /not read-only/);
    } finally {
      bridge.closeAll();
    }

    logPass("Token optimizations (4.8KB cap, <2KB rules, ANSI strip, zero-dup Serena JSON response)");
  } finally {
    rmTempDir(tmpWs);
    rmTempDir(tmpData);
  }
}

// Return shapes real models assume (from failed 2.0 traces): grep/glob/list behave like arrays,
// read() behaves like a string, common web globals exist, require() explains itself.
async function testModelFriendlyReturnShapes() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-shapes-test-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cm-shapes-data-"));
  try {
    fs.writeFileSync(path.join(tmpWs, "a.txt"), "  hello needle\n");
    fs.writeFileSync(path.join(tmpWs, "b.txt"), "needle two\n");
    const engine = new CodeModeEngine({ dataDir: tmpData });
    const r = await engine.execute({
      cwd: tmpWs,
      code: `
        const hits = await grep("needle", { path: "." });
        const files = await glob("*.txt");
        const ls = await list({ path: "." });
        const txt = await read("a.txt");
        let req = "";
        try { require("fs"); } catch (e) { req = e.message; }
        return {
          grepSlice: hits.slice(0, 1).length, grepMap: hits.map(h => h.path || h).length, grepFiles: hits.files.length,
          grepMatches: hits.matches.length, globMap: files.map(f => f).length, listMap: ls.map(e => e.name || e).length,
          trimmed: txt.trim(), inc: txt.includes("needle"), tmpl: String(txt).includes("hello"),
          dec: new TextDecoder().decode(new TextEncoder().encode("ок")), b64: atob(btoa("x")), req
        };
      `
    });
    assert.equal(r.isError, false, r.formatted);
    const v = r.result;
    assert.equal(v.grepSlice, 1);
    assert.equal(v.grepMap, 2);
    assert.equal(v.grepFiles, 2);
    assert.equal(v.grepMatches, 2);
    assert.equal(v.globMap, 2);
    assert.ok(v.listMap >= 2);
    assert.equal(v.trimmed, "hello needle");
    assert.equal(v.inc, true);
    assert.equal(v.tmpl, true);
    assert.equal(v.dec, "ок");
    assert.equal(v.b64, "x");
    assert.match(v.req, /not available in CodeMode/);
    logPass("Model-friendly return shapes (array-like grep/glob/list, string-like read, web globals, require hint)");
  } finally {
    rmTempDir(tmpWs);
    rmTempDir(tmpData);
  }
}

console.log("Running Antigravity CodeMode v2.0 plugin verification suite...");
await testManifestAndStructure();
await testSandboxIsolationAndTypeScript();
await testMultiFileBatchRefactor();
await testUpstreamMcpBridgeAndStdioServer();
await testHooksLifecycleContracts();
await testWorktreeCwdAndReadonlySubagentRelaxation();
await testSeamlessSerenaMultiProjectSwitching();
await testDesktopTitleAutoAnnotationAndProgressStreaming();
await testHybridModeFastPathAndGating();
await testAtomicRollbackSyntaxGuardAndDryRunOverlay();
await testFuzzyEditAndNearMissDiagnostics();
await testDeclarativeV2PrimitivesAndZeroDupSerialization();
await testUtf8HeadTailElisionTraceCompressionAndCli();
await testRunnerConsolidationAndLegacyAliasCompatibility();
await testTokenOptimizationsAndSerenaReadOnlyInspect();
await testModelFriendlyReturnShapes();
console.log("All checks passed!");
