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

  // Validate mcp_config.json
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(pluginRoot, "mcp_config.json"), "utf8"));
  assert.ok(mcpCfg.mcpServers?.runtime, "mcpServers.runtime must exist");
  assert.equal(mcpCfg.variables, undefined, "variables must not be at root of mcp_config.json");

  // Validate hooks.json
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

  // Validate skills folder names match SKILL.md frontmatter `name`
  const skillsDir = path.join(pluginRoot, "skills");
  for (const d of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const skillMd = fs.readFileSync(path.join(skillsDir, d.name, "SKILL.md"), "utf8");
    const m = /^---\n([\s\S]*?)\n---/.exec(skillMd);
    assert.ok(m, `SKILL.md in ${d.name} must have YAML frontmatter`);
    assert.ok(m[1].includes(`name: ${d.name}`), `SKILL.md name must match directory ${d.name}`);
  }

  // Verify zero custom agents exist so Antigravity strictly bills at 1x standard quota
  assert.equal(fs.existsSync(path.join(pluginRoot, "agents")), false, "agents/ must not exist in 1x build");

  logPass("Antigravity strict manifest, skills, agents, MCP, and hooks schema validation");
}

async function testSandboxIsolationAndTypeScript() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-sandbox-test-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cm-data-test-"));

  try {
    const engine = new CodeModeEngine({ dataDir: tmpData });

    // 1. Verify no host realm escape via globals or .constructor
    const sec = await engine.execute({
      cwd: tmpWs,
      code: `
        const hasProcess = typeof process !== "undefined";
        const hasRequire = typeof require !== "undefined";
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

    // 2. Verify TypeScript annotations strip cleanly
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

    // 3. Verify persistent session `state` across runs
    const stateCheck = await engine.execute({
      cwd: tmpWs,
      code: `return state.savedLabels;`
    });
    assert.deepEqual(stateCheck.result, ["alpha", "beta"]);

    logPass("VM sandbox isolation (realm/eval/process lock) + TypeScript support + session state");
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

async function testMultiFileBatchRefactor() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-refactor-test-"));
  try {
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
    fs.rmSync(tmpWs, { recursive: true, force: true });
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

  // Spawn our actual `scripts/mcp-server.mjs` over stdio and test JSON-RPC end-to-end!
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

    const listRes = await rpc("tools/list", {});
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ["inspect", "edit_files", "run_checks", "git_ops", "execute", "search", "configure"]);

    // Search upstream MCP tools
    const searchRes = await rpc("tools/call", {
      name: "search",
      arguments: { namespace: "mcp", cwd: tmpWs }
    });
    assert.match(searchRes.result.content[0].text, /mcp\.demo_math\.add_numbers/);

    // Execute script calling upstream MCP server + built-in tool together
    const execRes = await rpc("tools/call", {
      name: "execute",
      arguments: {
        cwd: tmpWs,
        code: `
          const r = await mcp.demo_math.add_numbers({ a: 19, b: 23 });
          return r.structured.sum;
        `
      }
    });
    assert.equal(execRes.result.isError, false, execRes.result.content[0].text);
    assert.match(execRes.result.content[0].text, /Output:\n42/);

    logPass("End-to-end stdio MCP server + automatic upstream MCP discovery and bridging");
  } finally {
    child.kill("SIGTERM");
    fs.rmSync(tmpWs, { recursive: true, force: true });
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
    // 1. Strict mode blocks raw view_file & upstream mcp_*, allows codemode_runtime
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

    // 2. Smart mode allows direct calls, tracks streak, and injects reminder on PreInvocation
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
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
}

console.log("Running Antigravity CodeMode plugin verification suite...");
await testManifestAndStructure();
await testSandboxIsolationAndTypeScript();
await testMultiFileBatchRefactor();
await testUpstreamMcpBridgeAndStdioServer();
await testHooksLifecycleContracts();

async function testWorktreeCwdAndReadonlySubagentRelaxation() {
  const mainRepo = fs.mkdtempSync(path.join(os.tmpdir(), "cm-main-repo-"));
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-worktree-"));
  // Simulate a Git worktree where `.git` is a file pointing to gitdir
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
    // A. Worktree auto-injects `overwrite: { cwd: worktreeDir }` on codemode execute when `cwd` is omitted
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

    // Respects explicit `cwd` if worker already passed one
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

    // PreInvocation notifies worker once about isolated worktree
    const wtPreInv = runHook(
      "pre-invocation",
      { conversationId: `wt-note-${Date.now()}`, invocationNum: 0, workspacePaths: [worktreeDir] },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(wtPreInv.injectSteps?.length, 1);
    assert.match(wtPreInv.injectSteps[0].systemMessage.systemMessage, /worktree detected/);

    // B. Explicit `research` subagent in strict mode immediately gets read-only access, while write_to_file stays denied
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

    // C. Deadlock-breaker for unmarked MCP-less subagents: 1st view_file denies, 2nd view_file (without codemode usage) unlocks read-only fallback, while run_command stays denied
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

    // D. Once a conversation HAS used codemode_runtime, strict mode never unlocks direct view_file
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
    fs.rmSync(mainRepo, { recursive: true, force: true });
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
}

await testWorktreeCwdAndReadonlySubagentRelaxation();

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

  // Simulate a colliding ~/.gemini/config/mcp_config.json with a broken `serena` command to verify CODEMODE_MCP_CONFIG wins!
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
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(projA, { recursive: true, force: true });
    fs.rmSync(projB, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
}

await testSeamlessSerenaMultiProjectSwitching();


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
    // 1. PreToolUse auto-infers `title` and `files` from code when omitted by the LLM!
    const inferredHook = runHook("pre-tool", {
      conversationId: `desk-${Date.now()}`,
      workspacePaths: [tmpWs],
      toolCall: {
        name: "mcp_codemode_runtime_execute",
        args: {
          code: `
            const doc = await read("src/auth/token.ts");
            await edit({ path: "src/auth/token.ts", oldString: "a", newString: "b" });
            await shell("npm test");
          `
        }
      }
    });
    assert.equal(inferredHook.decision, "allow");
    assert.equal(inferredHook.overwrite.cwd, tmpWs);
    assert.match(inferredHook.overwrite.title, /edit token\.ts/);
    assert.match(inferredHook.overwrite.title, /read token\.ts/);
    assert.match(inferredHook.overwrite.title, /shell "npm test"/);
    assert.deepEqual(inferredHook.overwrite.files, ["src/auth/token.ts"]);

    // 2. Preserves explicit LLM `title` when provided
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

    // 3. Verify live MCP `notifications/progress` + first-line `[CodeMode · ...]` Desktop banner over stdio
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
      child.kill("SIGTERM");
    }

    logPass("Desktop UI clarity (auto title/files hook inference + live notifications/progress + first-line file banner)");
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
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
    // 1st read-only call is allowed directly (zero-penalty fast path)
    const r1 = runHook("pre-tool", {
      conversationId: convId,
      workspacePaths: [tmpWs],
      toolCall: { name: "view_file", args: { AbsolutePath: "a.ts" } }
    });
    assert.equal(r1.decision, "allow");

    // 2nd consecutive read-only call is gated into CodeMode execute
    const r2 = runHook("pre-tool", {
      conversationId: convId,
      workspacePaths: [tmpWs],
      toolCall: { name: "grep_search", args: { Query: "foo" } }
    });
    assert.equal(r2.decision, "deny");
    assert.match(r2.reason, /\[CodeMode hybrid\]/);

    // Mutating call is always gated immediately even on fresh conversation
    const m1 = runHook("pre-tool", {
      conversationId: `hybrid-mut-${Date.now()}`,
      workspacePaths: [tmpWs],
      toolCall: { name: "edit_file", args: {} }
    });
    assert.equal(m1.decision, "deny");

    logPass("Hybrid enforcement mode (1st read fast-path allow, 2nd read & mutations gated to CodeMode)");
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
}

async function testAtomicRollbackAndDryRunOverlay() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-tx-test-"));
  try {
    const existingFile = path.join(tmpWs, "existing.ts");
    const createdFile = path.join(tmpWs, "created.ts");
    fs.writeFileSync(existingFile, "export const count = 1;\n", "utf8");

    const engine = new CodeModeEngine({});

    // 1. Atomic rollback when multi-file batch fails mid-flight
    const failedRun = await engine.execute({
      title: "Failing multi-file transaction",
      cwd: tmpWs,
      code: `
        await edit({ path: "existing.ts", oldString: "count = 1", newString: "count = 999" });
        await write({ path: "created.ts", content: "export const temp = true;\\n" });
        throw new Error("Simulated test failure after modifying disk");
      `
    });
    assert.equal(failedRun.isError, true);
    assert.equal(fs.readFileSync(existingFile, "utf8"), "export const count = 1;\n", "existing.ts must roll back");
    assert.equal(fs.existsSync(createdFile), false, "created.ts must be removed on rollback");
    assert.match(failedRun.formatted, /Rolled back 2/);

    // 2. dryRun: true stages edits in virtual memory, leaves disk untouched, and emits unified diff preview
    const dry = await engine.execute({
      title: "Preview refactor in dryRun",
      cwd: tmpWs,
      dryRun: true,
      code: `
        await edit({ path: "existing.ts", oldString: "count = 1", newString: "count = 42" });
        const after = await read("existing.ts");
        const sh = await shell("rm -rf existing.ts");
        return { virtualText: after.content.trim(), shellSkipped: sh.skippedInDryRun };
      `
    });
    assert.equal(dry.isError, false, dry.formatted);
    assert.equal(dry.result.virtualText, "export const count = 42;");
    assert.equal(dry.result.shellSkipped, true);
    assert.equal(fs.readFileSync(existingFile, "utf8"), "export const count = 1;\n", "Disk must stay untouched in dryRun");
    assert.match(dry.formatted, /Dry-Run Diff Preview/);
    assert.match(dry.formatted, /-export const count = 1;/);
    assert.match(dry.formatted, /\+export const count = 42;/);

    logPass("Atomic transaction rollback on script error + zero-disk dryRun unified diff preview");
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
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

    // 1. Fuzzy indentation + trailing-space tolerant edit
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

    // 2. Near-miss line hint when oldString does not match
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
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
}

async function testOutlineReadManyGitAndMtimeCache() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-builtins-v2-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cm-builtins-data-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: tmpWs });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpWs });
    spawnSync("git", ["config", "user.name", "Tester"], { cwd: tmpWs });

    fs.writeFileSync(
      path.join(tmpWs, "modA.ts"),
      "export interface Config { port: number; }\nexport async function startServer(c: Config) { return c.port; }\n",
      "utf8"
    );
    fs.writeFileSync(path.join(tmpWs, "modB.ts"), "export const VERSION = '1.4.0';\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: tmpWs });
    spawnSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: tmpWs });

    fs.writeFileSync(path.join(tmpWs, "modB.ts"), "export const VERSION = '1.4.1';\n", "utf8");

    const engine = new CodeModeEngine({ dataDir: tmpData });
    const res = await engine.execute({
      cwd: tmpWs,
      sessionId: "sess-alpha",
      code: `
        const sym = await outline("modA.ts");
        const batch = await readMany({ paths: ["modA.ts", "modB.ts"], withLineNumbers: true });
        const secondReadCached = await read({ path: "modA.ts", ifModified: true });
        const st = await git.status();
        const lg = await git.log({ limit: 1 });
        return {
          symbolNames: sym.symbols.map((s) => s.name),
          numberedFirstLine: batch.files[1].content.split("\\n")[0],
          unchangedHit: Boolean(secondReadCached.unchanged),
          modifiedFiles: st.modified,
          lastCommit: lg.commits[0].subject
        };
      `
    });
    assert.equal(res.isError, false, res.formatted);
    assert.deepEqual(res.result.symbolNames, ["Config", "startServer"]);
    assert.equal(res.result.numberedFirstLine, "1: export const VERSION = '1.4.1';");
    assert.equal(res.result.unchangedHit, true);
    assert.deepEqual(res.result.modifiedFiles, ["modB.ts"]);
    assert.equal(res.result.lastCommit, "initial commit");

    logPass("Built-in outline(), readMany(withLineNumbers), mtime cache (ifModified), and structured git.*");
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

async function testUtf8BudgetTraceCompressionScopedStateAndCli() {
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

    // 1. Conversation-scoped state isolation
    await engine.execute({ cwd: tmpWs, sessionId: "chat-1", code: `state.tag = "one";` });
    await engine.execute({ cwd: tmpWs, sessionId: "chat-2", code: `state.tag = "two";` });
    const s1 = await engine.execute({ cwd: tmpWs, sessionId: "chat-1", code: `return state.tag;` });
    const s2 = await engine.execute({ cwd: tmpWs, sessionId: "chat-2", code: `return state.tag;` });
    assert.equal(s1.result, "one");
    assert.equal(s2.result, "two");

    // 2. Trace compression (`read ×8`) + Cyrillic UTF-8 safe truncation without replacement char `\uFFFD` + template TS strip
    const heavy = await engine.execute({
      cwd: tmpWs,
      code: `
        const prefix = \`Префикс-\${"ТС" satisfies string}\`;
        const docs = [];
        for (let i = 0; i < 8; i++) {
          const d = await read(\`f\${i}.txt\`);
          docs.push(d.content);
        }
        return prefix + ":" + docs.join("|");
      `
    });
    assert.equal(heavy.isError, false, heavy.formatted);
    assert.match(heavy.formatted, /> read ×8 \[/);
    assert.equal(heavy.formatted.includes("\uFFFD"), false, "Must never split multibyte Cyrillic UTF-8 codepoints");
    assert.match(heavy.formatted, /in-sandbox →/);

    // 3. Verify `scripts/cli.mjs doctor` and `stats`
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

    logPass("UTF-8 safe Cyrillic truncation + trace ×N compression + scoped state + CLI doctor/stats");
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

await testDesktopTitleAutoAnnotationAndProgressStreaming();
await testHybridModeFastPathAndGating();
await testAtomicRollbackAndDryRunOverlay();
await testFuzzyEditAndNearMissDiagnostics();
await testOutlineReadManyGitAndMtimeCache();
async function testSemanticToolAliasesAndHookRouting() {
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

    // 1. Hook recognizes semantic aliases for cwd + title auto-injection
    for (const alias of ["inspect", "edit_files", "run_checks", "git_ops"]) {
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
      assert.match(res.overwrite?.title || "", /read sample\.txt/, `Expected title inference for ${alias}`);
    }

    // 1b. Lazy `call_mcp_tool` wrapper receives nested `Arguments` overwrite + independent `files` inference when `title` is explicit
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

    // 1c. Desktop `read_file` is gated in strict mode -> `inspect`
    const denyReadFile = runHook(
      "pre-tool",
      {
        conversationId: `alias-readfile-${Date.now()}`,
        workspacePaths: [tmpWs],
        toolCall: { name: "read_file", args: { Path: path.join(tmpWs, "sample.txt") } }
      },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(denyReadFile.decision, "deny");
    assert.match(denyReadFile.reason, /-> `inspect\(/);

    // 2. Hook denial hints steer direct tools to the matching semantic alias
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
    assert.match(denyEdit.reason, /-> `edit_files\(/);

    const denyShell = runHook(
      "pre-tool",
      {
        conversationId: convStrict,
        workspacePaths: [tmpWs],
        toolCall: { name: "run_command", args: { CommandLine: "echo hi" } }
      },
      { CODEMODE_MODE: "strict" }
    );
    assert.equal(denyShell.decision, "deny");
    assert.match(denyShell.reason, /-> `run_checks\(/);

    // 3. MCP server exposes and executes all semantic aliases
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
      const listRes = await rpc("tools/list", {});
      const names = listRes.result.tools.map((t) => t.name);
      for (const expected of ["inspect", "edit_files", "run_checks", "git_ops", "execute", "search", "configure"]) {
        assert.ok(names.includes(expected), `Missing tool ${expected} in tools/list`);
      }
      const inspectSpec = listRes.result.tools.find((t) => t.name === "inspect");
      assert.equal(inspectSpec.annotations.readOnlyHint, true);

      const inspectRes = await rpc("tools/call", {
        name: "inspect",
        arguments: { title: "Read sample", cwd: tmpWs, code: `return (await read("sample.txt")).content.trim();` }
      });
      assert.equal(inspectRes.result.isError, false);
      assert.match(inspectRes.result.content[0].text, /hello/);

      // `inspect` strictly rejects writes & shell (enforcing readOnlyHint: true)
      const inspectWriteRes = await rpc("tools/call", {
        name: "inspect",
        arguments: { title: "Attempt write in inspect", cwd: tmpWs, code: `await write({ path: "pwned.txt", content: "x" });` }
      });
      assert.equal(inspectWriteRes.result.isError, true);
      assert.equal(fs.existsSync(path.join(tmpWs, "pwned.txt")), false);

      const inspectShellRes = await rpc("tools/call", {
        name: "inspect",
        arguments: { title: "Attempt shell in inspect", cwd: tmpWs, code: `await shell("echo nope");` }
      });
      assert.equal(inspectShellRes.result.isError, true);

      // Parallel `Promise.all` edit + failure awaits in-flight writes before rollback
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

      const editRes = await rpc("tools/call", {
        name: "edit_files",
        arguments: { title: "Edit sample", cwd: tmpWs, code: `await edit({ path: "sample.txt", oldString: "hello", newString: "world" }); return "ok";` }
      });
      assert.equal(editRes.result.isError, false);
      assert.equal(fs.readFileSync(path.join(tmpWs, "sample.txt"), "utf8").trim(), "world");

      const checkRes = await rpc("tools/call", {
        name: "run_checks",
        arguments: { title: "Check echo", cwd: tmpWs, code: `return (await shell("echo alias-ok")).stdout.trim();` }
      });
      assert.equal(checkRes.result.isError, false);
      assert.match(checkRes.result.content[0].text, /alias-ok/);

      const gitRes = await rpc("tools/call", {
        name: "git_ops",
        arguments: { title: "Git status", cwd: tmpWs, code: `return await git.status();` }
      });
      assert.equal(gitRes.result.isError, false);
    } finally {
      child.kill();
    }

    logPass("Semantic tool aliases (inspect, edit_files, run_checks, git_ops) + hook steering");
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
}

await testUtf8BudgetTraceCompressionScopedStateAndCli();
async function testTokenOptimizationsAndSerenaReadOnlyInspect() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-tokens-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cm-tokens-data-"));
  try {
    // 1. Default maxOutputBytes lowered to 32KB & rules/AGENTS.md stays lean
    const { config } = loadConfig({ workspaceRoot: tmpWs, dataDir: tmpData });
    assert.equal(config.maxOutputBytes, 32_768);
    const rulesLen = fs.readFileSync(path.join(pluginRoot, "rules", "AGENTS.md"), "utf8").length;
    assert.ok(rulesLen < 2600, `rules/AGENTS.md too large (${rulesLen} chars)`);

    // 2. shell() strips ANSI + OSC 8 escape codes by default (Windows-safe script), preserves when rawAnsi: true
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

    // 3. Mock Serena MCP server with nextCursor pagination, explicit readOnlyHint: false override, and image content block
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
    if (t === "find_symbol" && !m.params?.arguments?.name_path_pattern) {
      return send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "missing name_path_pattern" }], isError: true } });
    }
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
      // Read-only Serena find_symbol allowed inside inspect (readOnly: true) and has NO `raw` key!
      const roRes = await engWithMcp.execute({
        cwd: tmpWs,
        readOnly: true,
        code: `
          const r = await mcp.serena.find_symbol({ name_path_pattern: "Foo/bar", include_body: true });
          const img = await mcp.serena.render_graph({});
          return { hasRaw: "raw" in r, structured: r.structured, imgType: img.content?.[0]?.type, imgHasRaw: "raw" in img };
        `
      });
      assert.equal(roRes.isError, false, roRes.formatted);
      assert.equal(roRes.result.hasRaw, false, "McpBridge.call must not duplicate raw payload");
      assert.equal(roRes.result.structured?.tool, "find_symbol");
      assert.equal(roRes.result.imgType, "image", "Non-text image block from page 2 tool must be preserved");
      assert.equal(roRes.result.imgHasRaw, false);

      // Explicit readOnlyHint: false overrides Serena fallback
      const explicitFalseRes = await engWithMcp.execute({
        cwd: tmpWs,
        readOnly: true,
        code: `return await mcp.serena.read_memory({});`
      });
      assert.equal(explicitFalseRes.isError, true, "Explicit readOnlyHint: false must be blocked in inspect");

      // Mutating Serena replace_symbol_body is blocked inside inspect (readOnly: true)!
      const mutRes = await engWithMcp.execute({
        cwd: tmpWs,
        readOnly: true,
        code: `return await mcp.serena.replace_symbol_body({ name_path_pattern: "Foo" });`
      });
      assert.equal(mutRes.isError, true, "Mutating Serena tool must be blocked in read-only inspect");
      assert.match(mutRes.formatted, /not read-only/);
    } finally {
      bridge.closeAll();
    }

    logPass("Token optimizations (32KB default, ANSI strip, no MCP raw dup, lean rules, Serena read-only in inspect)");
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

await testSemanticToolAliasesAndHookRouting();
await testTokenOptimizationsAndSerenaReadOnlyInspect();
console.log("All checks passed!");
