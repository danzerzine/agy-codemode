#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
    assert.deepEqual(toolNames, ["execute", "search", "configure"]);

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
console.log("All checks passed!");
