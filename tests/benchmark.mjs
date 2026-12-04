#!/usr/bin/env node
/**
 * Repeatable offline benchmark suite for agy-codemode v2.0 (0 API cost).
 * Measures:
 *   1. Static per-turn prompt & MCP `tools/list` schema token footprint
 *   2. Context byte/token savings across 5 realistic coding scenarios (Raw vs CodeMode v2.0)
 *   3. Runtime latency (VM execute, readSymbol, mtime cache hit, PreToolUse hook)
 *
 * Usage:
 *   node tests/benchmark.mjs          # Human-readable Markdown report
 *   node tests/benchmark.mjs --json   # Machine-readable JSON output
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CodeModeEngine } from "../scripts/lib/engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const jsonMode = process.argv.includes("--json");

const utf8Bytes = (s) => Buffer.byteLength(String(s ?? ""), "utf8");
const estTokens = (bytes) => Math.ceil(bytes / 4);
const pctSaved = (raw, cm) => (raw > 0 ? Number(((1 - cm / raw) * 100).toFixed(1)) : 0);

function generateSyntheticModule(index, lines = 120) {
  const out = [
    `// Module ${index}: synthetic auth/service module`,
    `export interface Config${index} { retries: number; endpoint: string; }`,
    `export class Service${index} {`,
    `  constructor(private cfg: Config${index}) {}`,
    `  async verifyToken(token: string): Promise<boolean> {`,
    `    return token.startsWith("tok_") && token.length > 16;`,
    `  }`,
    `}`
  ];
  for (let i = 0; i < Math.max(0, lines - 10); i++) {
    out.push(`export function helper_${index}_${i}(x: number): number { return x * ${(i % 7) + 1} + ${index}; }`);
  }
  out.push(`export const TARGET_MARKER_${index} = "NEEDLE_V1";`);
  return out.join("\n") + "\n";
}

async function measureToolsListBytes(tmpWs, tmpData) {
  const serverPath = path.join(pluginRoot, "scripts", "mcp-server.mjs");
  const child = spawn("node", [serverPath, "--data-dir", tmpData], {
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
    const serialized = JSON.stringify(listRes.result.tools);
    return { toolCount: listRes.result.tools.length, bytes: utf8Bytes(serialized) };
  } finally {
    child.kill();
  }
}

async function main() {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "cm-bench-ws-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cm-bench-data-"));
  const tmpStreaks = path.join(tmpWs, ".cm-streaks");

  try {
    fs.mkdirSync(path.join(tmpWs, "src"), { recursive: true });
    let raw20FilesBytes = 0;
    for (let i = 0; i < 20; i++) {
      const content = generateSyntheticModule(i, 120);
      raw20FilesBytes += utf8Bytes(content);
      fs.writeFileSync(path.join(tmpWs, "src", `mod${i}.ts`), content, "utf8");
    }
    const bigContent = generateSyntheticModule(99, 600);
    const rawBigFileBytes = utf8Bytes(bigContent);
    fs.writeFileSync(path.join(tmpWs, "src", "large.ts"), bigContent, "utf8");

    const agentsMd = fs.readFileSync(path.join(pluginRoot, "rules", "AGENTS.md"), "utf8");
    const toolsListInfo = await measureToolsListBytes(tmpWs, tmpData);
    const staticFootprint = {
      agentsMdBytes: utf8Bytes(agentsMd),
      agentsMdTokens: estTokens(utf8Bytes(agentsMd)),
      toolsListCount: toolsListInfo.toolCount,
      toolsListBytes: toolsListInfo.bytes,
      toolsListTokens: estTokens(toolsListInfo.bytes)
    };

    const engine = new CodeModeEngine({ dataDir: tmpData });

    // Scenario A: 20-file codebase scan using filesOnly grep + outline
    const scanRes = await engine.execute({
      cwd: tmpWs,
      readOnly: true,
      code: `
        const hits = await grep("NEEDLE_V1", { path: "src", isRegex: false, filesOnly: true });
        const outlines = await Promise.all(
          hits.files.slice(0, 5).map((f) => outline(f))
        );
        return {
          totalFiles: hits.count,
          sampleMethods: outlines.map((o) => ({
            file: o.path,
            methods: o.symbols.filter((s) => s.kind === "method").map((s) => s.container + "." + s.name)
          }))
        };
      `
    });
    const cmScanBytes = utf8Bytes(scanRes.formatted);

    // Scenario B: readSymbol() on 600-line file (class method extraction with exact endLine)
    const symRes = await engine.execute({
      cwd: tmpWs,
      readOnly: true,
      code: `
        const sym = await readSymbol("src/large.ts", "Service99.verifyToken");
        return { symbol: sym.symbol, lines: sym.startLine + "-" + sym.endLine, body: sym.content };
      `
    });
    const cmSymBytes = utf8Bytes(symRes.formatted);

    // Scenario C: 6-file declarative batchEdit + noisy ANSI test output via check()
    const ansiLines = Array.from(
      { length: 80 },
      (_, i) => `\x1b[32mPASS\x1b[0m \x1b[90msrc/mod${i % 20}.test.ts\x1b[0m (${10 + i}ms)`
    ).join("\n");
    const rawRefactorBytes = 6 * 1200 + utf8Bytes(ansiLines);
    const refRes = await engine.execute({
      cwd: tmpWs,
      verifySyntax: true,
      code: `
        const edits = Array.from({ length: 6 }, (_, i) => ({
          path: "src/mod" + i + ".ts",
          oldString: "NEEDLE_V1",
          newString: "NEEDLE_V2"
        }));
        const patch = await batchEdit(edits);
        const testRun = await check("node -e 'for(let i=0;i<80;i++) console.log(\\"\\\\x1b[32mPASS\\\\x1b[0m src/mod\\"+(i%20)+\\".test.ts\\"); console.log(\\"80 tests passed\\")'");
        return { edited: patch.filesEdited, summary: testRun.summary };
      `
    });
    const cmRefactorBytes = utf8Bytes(refRes.formatted);

    // Scenario D: MCP / Serena payload (legacy 3x raw+text+structured vs v2.0 zero-dup structured-only)
    const serenaBody = JSON.stringify({
      symbols: Array.from({ length: 25 }, (_, i) => ({
        name: `Service${i}`,
        kind: "Class",
        body_location: { start_line: i * 10 + 1, end_line: i * 10 + 9 }
      }))
    });
    const legacyMcpObj = {
      text: serenaBody,
      structured: JSON.parse(serenaBody),
      isError: false,
      raw: { content: [{ type: "text", text: serenaBody }], structuredContent: JSON.parse(serenaBody), isError: false }
    };
    const v20McpObj = { structured: JSON.parse(serenaBody), isError: false };
    Object.defineProperty(v20McpObj, "text", { get: () => serenaBody, enumerable: false });
    const rawMcpBytes = utf8Bytes(JSON.stringify(legacyMcpObj));
    const cmMcpBytes = utf8Bytes(JSON.stringify(v20McpObj));

    // Latency measurements
    const tExec0 = performance.now();
    for (let i = 0; i < 5; i++) {
      await engine.execute({ cwd: tmpWs, readOnly: true, code: "return 1 + 1;" });
    }
    const execAvgMs = Number(((performance.now() - tExec0) / 5).toFixed(2));

    const tCold0 = performance.now();
    await engine.execute({ cwd: tmpWs, readOnly: true, sessionId: "bench-cache", code: `return (await read({ path: "src/large.ts", ifModified: true })).totalLines;` });
    const readColdMs = Number((performance.now() - tCold0).toFixed(2));

    const tHit0 = performance.now();
    await engine.execute({ cwd: tmpWs, readOnly: true, sessionId: "bench-cache", code: `return (await read({ path: "src/large.ts", ifModified: true })).unchanged;` });
    const readHitMs = Number((performance.now() - tHit0).toFixed(2));

    const hookScript = path.join(pluginRoot, "scripts", "hooks-handler.mjs");
    const tHook0 = performance.now();
    spawnSync("node", [hookScript, "pre-tool"], {
      cwd: pluginRoot,
      input: JSON.stringify({
        conversationId: "bench-hook",
        workspacePaths: [tmpWs],
        toolCall: { name: "call_mcp_tool", args: { ServerName: "codemode_runtime", ToolName: "inspect", Arguments: { code: "return await readSymbol('src/large.ts', 'Service99.verifyToken');" } } }
      }),
      encoding: "utf8",
      env: { ...process.env, CODEMODE_TEMP_DIR: tmpStreaks }
    });
    const hookMs = Number((performance.now() - tHook0).toFixed(2));

    const scenarios = [
      { name: "20-file codebase scan (grep filesOnly + outline methods)", rawBytes: raw20FilesBytes, cmBytes: cmScanBytes, rawTurns: 20, cmTurns: 1 },
      { name: "readSymbol(Class.method) on 600-line TS file", rawBytes: rawBigFileBytes, cmBytes: cmSymBytes, rawTurns: 1, cmTurns: 1 },
      { name: "6-file batchEdit + 80-line ANSI test suite via check()", rawBytes: rawRefactorBytes, cmBytes: cmRefactorBytes, rawTurns: 7, cmTurns: 1 },
      { name: "Upstream MCP / Serena JSON payload (zero-dup structured)", rawBytes: rawMcpBytes, cmBytes: cmMcpBytes, rawTurns: 1, cmTurns: 1 }
    ].map((s) => ({
      ...s,
      rawTokens: estTokens(s.rawBytes),
      cmTokens: estTokens(s.cmBytes),
      savedPct: pctSaved(s.rawBytes, s.cmBytes)
    }));

    const report = {
      version: JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8")).version,
      node: process.version,
      staticFootprint,
      scenarios,
      latencyMs: { execWarmAvg: execAvgMs, readCold: readColdMs, readMtimeCacheHit: readHitMs, preToolUseHook: hookMs }
    };

    if (jsonMode) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log(`# agy-codemode v${report.version} Benchmark (${report.node})\n`);
    console.log("## 1. Static Per-Turn Overhead");
    console.log("- rules/AGENTS.md: **" + staticFootprint.agentsMdBytes + " B** (~" + staticFootprint.agentsMdTokens + " tokens/turn)");
    console.log("- tools/list (" + staticFootprint.toolsListCount + " tools): **" + staticFootprint.toolsListBytes + " B** (~" + staticFootprint.toolsListTokens + " tokens)\n");

    console.log("## 2. Context Savings (Raw Tools vs CodeMode v2.0)");
    console.log("| Scenario | Turns (Raw -> CM) | Raw Tokens | CodeMode Tokens | Saved |");
    console.log("|---|---:|---:|---:|---:|");
    for (const s of scenarios) {
      console.log("| " + s.name + " | " + s.rawTurns + " -> " + s.cmTurns + " | " + s.rawTokens + " | " + s.cmTokens + " | **-" + s.savedPct + "%** |");
    }
    console.log("\n## 3. Runtime Latency");
    console.log("- Warm engine.execute() avg: **" + execAvgMs + " ms**");
    console.log("- read(ifModified) cold -> cache hit: **" + readColdMs + " ms -> " + readHitMs + " ms**");
    console.log("- PreToolUse hook (call_mcp_tool): **" + hookMs + " ms**");
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

await main();
