#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import moduleBuiltin from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getDefaultPluginDataDir,
  loadConfig,
  saveConfig,
  VALID_MODES
} from "./lib/config.mjs";
import { CodeModeEngine } from "./lib/engine.mjs";
import { McpBridge } from "./lib/mcp-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");

function hasBinary(cmd) {
  const res = spawnSync(cmd, ["--version"], { stdio: "ignore" });
  return res.status === 0;
}

function formatBytes(n) {
  if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function printHelp() {
  console.log(`agy-codemode v2.0.0 CLI

Usage:
  node scripts/cli.mjs doctor            Verify Node, ripgrep, git, configs & upstream MCP servers
  node scripts/cli.mjs stats [--reset]   Show cumulative sandbox vs context token savings
  node scripts/cli.mjs watch             Live real-time HUD of Desktop CodeMode file & shell actions
  node scripts/cli.mjs mode <mode> [--global]
                                         Set mode: hybrid | strict | smart | off
  node scripts/cli.mjs init              Initialize .agents/codemode.json in current workspace
`);
}

const args = process.argv.slice(2);
const subcmd = args[0] || "help";
const dataDir = getDefaultPluginDataDir();

if (subcmd === "doctor") {
  const { config, paths } = loadConfig({ dataDir });
  const nodeVer = process.versions.node;
  const nativeTs = typeof moduleBuiltin.stripTypeScriptTypes === "function";
  const rgOk = hasBinary("rg");
  const gitOk = hasBinary("git");
  const home = os.homedir();
  const installedPluginDir = path.join(home, ".gemini", "config", "plugins", "codemode");
  const isInstalledGlobally = fs.existsSync(path.join(installedPluginDir, "plugin.json"));

  const bridge = new McpBridge({
    workspaceRoot: paths.workspaceRoot,
    selfScriptPath: path.join(__dirname, "mcp-server.mjs"),
    dataDir
  });
  const mcpSpecs = bridge.discoverServerSpecs();

  console.log("=== agy-codemode v2.0.0 Environment Doctor ===");
  console.log(`  Plugin Root     : ${pluginRoot}`);
  console.log(`  Global Install  : ${isInstalledGlobally ? `OK (${installedPluginDir})` : `Not linked at ${installedPluginDir}`}`);
  console.log(`  Node.js Runtime : v${nodeVer} (${nativeTs ? "native stripTypeScriptTypes" : "fallback TS lexer"})`);
  console.log(`  Ripgrep (rg)    : ${rgOk ? "OK (accelerated grep + filesOnly)" : "Missing (using pure Node fallback)"}`);
  console.log(`  Git CLI         : ${gitOk ? "OK" : "Missing"}`);
  console.log(`  Workspace Root  : ${paths.workspaceRoot}`);
  console.log(`  Active Config   : ${paths.activeSource} (mode=${config.mode}, readBudget=${config.hybridReadBudget}, editBudget=${config.hybridEditBudget}, maxOut=${config.maxOutputBytes}B)`);
  console.log(`  Discovered MCPs : ${mcpSpecs.size === 0 ? "(none)" : [...mcpSpecs.keys()].join(", ")}`);
  process.exit(0);
}

if (subcmd === "stats") {
  const engine = new CodeModeEngine({ dataDir });
  if (args.includes("--reset")) {
    engine.resetStats();
    console.log("CodeMode telemetry counters reset.");
    process.exit(0);
  }
  const s = engine.getStats();
  const ratio =
    s.totalSandboxBytes > 0
      ? Math.max(0, Math.round(((s.totalSandboxBytes - s.totalReturnedBytes) / s.totalSandboxBytes) * 100))
      : 0;

  console.log("=== agy-codemode v2.0 Savings Telemetry ===");
  console.log(`  Execute Runs        : ${s.runs}`);
  console.log(`  Nested Calls Batched: ${s.totalToolCalls}`);
  console.log(`  Processed in Sandbox: ${formatBytes(s.totalSandboxBytes)}`);
  console.log(`  Returned to Context : ${formatBytes(s.totalReturnedBytes)} (−${ratio}%)`);
  console.log(`  Filtered output    : ~${s.filteredOutputTokensEstimate.toLocaleString()} tokens (bytes/3.8 kept out of model context; an estimate, not a measured saving)`);
  console.log(`  Fuzzy Edits Rescued : ${s.fuzzyEditsMatched}`);
  console.log(`  Mtime Cache Hits    : ${s.cacheHits}`);
  console.log(`  Atomic Rollbacks    : ${s.rollbacks}`);
  if (s.updatedAt) console.log(`  Last Run            : ${s.updatedAt}`);
  process.exit(0);
}

if (subcmd === "mode") {
  const nextMode = (args[1] || "").toLowerCase();
  if (!VALID_MODES.has(nextMode)) {
    console.error(`Error: mode must be one of: ${[...VALID_MODES].join(", ")}`);
    process.exit(1);
  }
  const scope = args.includes("--global") ? "global" : "workspace";
  const res = saveConfig({ mode: nextMode }, { scope, dataDir });
  console.log(`Updated mode="${nextMode}" in ${res.savedTo}`);
  process.exit(0);
}

if (subcmd === "init") {
  const res = saveConfig(
    {
      mode: "hybrid",
      hybridReadBudget: 1,
      hybridEditBudget: 1,
      maxOutputBytes: 4800,
      atomicTransactions: true,
      compactOutput: true,
      autoAnnotateDesktopTitle: true
    },
    { scope: "workspace", dataDir }
  );
  console.log(`Initialized workspace CodeMode config at ${res.savedTo}`);
  process.exit(0);
}

if (subcmd === "watch") {
  const feedPath = path.join(dataDir, "live-activity.jsonl");
  fs.mkdirSync(path.dirname(feedPath), { recursive: true });
  if (!fs.existsSync(feedPath)) fs.writeFileSync(feedPath, "", "utf8");

  console.log(`Watching live Desktop CodeMode activity (${feedPath})... Press Ctrl+C to exit.`);
  let offset = fs.statSync(feedPath).size;

  const poll = () => {
    try {
      const st = fs.statSync(feedPath);
      if (st.size < offset) offset = 0;
      if (st.size > offset) {
        const fd = fs.openSync(feedPath, "r");
        const buf = Buffer.alloc(st.size - offset);
        fs.readSync(fd, buf, 0, buf.length, offset);
        fs.closeSync(fd);
        offset = st.size;
        const lines = buf.toString("utf8").split("\n").filter(Boolean);
        for (const line of lines) {
          try {
            const ev = JSON.parse(line);
            const time = ev.ts ? ev.ts.slice(11, 19) : "";
            if (ev.phase === "start") {
              console.log(`[${time}] ▶ START ${ev.title}${ev.dryRun ? " [DRY-RUN]" : ""}`);
            } else if (ev.phase === "step") {
              console.log(`[${time}]   #${ev.call} ${ev.step}`);
            } else if (ev.phase === "done") {
              console.log(
                `[${time}] ${ev.ok ? "✓ DONE" : "✗ FAIL"} ${ev.title || ""} (${ev.durationMs}ms)`
              );
            }
          } catch {
            // ignore partial line
          }
        }
      }
    } catch {
      // ignore stat race
    }
  };

  setInterval(poll, 250);
} else {
  printHelp();
}
