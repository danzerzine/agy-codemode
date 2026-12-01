# Architecture & Configuration (v1.4)

## 1. Execution Sandbox & Transaction Journal (`scripts/lib/engine.mjs`, `tools-builtin.mjs`)

Each `execute({ title?, files?, code, cwd?, dryRun?, rollbackOnError?, timeoutMs?, maxToolCalls? })` call runs inside an isolated `node:vm` compartment (`codeGeneration: { strings: false, wasm: false }`):
- **Desktop Visibility**: Combines schema-first `title`/`files` arguments, `<1ms` static code inference in `PreToolUse`, live MCP `notifications/progress` streaming, a first-line `[CodeMode · <title>]` file digest banner, and `live-activity.jsonl` (`node scripts/cli.mjs watch`).
- **Atomic File Transactions**: `TransactionJournal` snapshots files prior to mutation, writes via atomic temp-file + `rename`, rolls back automatically on unhandled script errors (`atomicTransactions: true`), and supports zero-disk `dryRun: true` unified diff previews.
- **3-Stage Fuzzy `edit()`**: Exact match -> trailing-whitespace match -> common-indentation match with automatic re-indentation, plus near-miss line hints on failure.
- **UTF-8 Context Budget & Telemetry**: Enforces `maxOutputBytes` safely across multibyte UTF-8 characters, collapses repetitive trace runs (`×N`), isolates `state` per `conversationId`, and logs cumulative savings in `telemetry.json`.

## 2. Lifecycle Hooks (`hooks.json`, `scripts/hooks-handler.mjs`)

- **`PreToolUse`**:
  - Auto-injects `cwd` for isolated Git worktrees and auto-populates `title`/`files` from `code` when omitted.
  - Enforces `hybrid` (1 fast-path read, then batching), `strict` (100% CodeMode with read-only subagent relaxation), `smart`, or `off`.
- **`PostToolUse`**: Scoped strictly to wrapped tools (zero cold Node spawns on unrelated tools).
- **`PreInvocation`**: Injects one-time worktree hints and `smart` streak nudges.

## 3. Upstream MCP Bridge (`scripts/lib/mcp-bridge.mjs`)

Uses binary `Buffer` framing in `StdioMcpClient`, pools single-project servers by `serverKey::workspaceRoot` (preventing `/swarm` Serena restarts), reaps idle child servers after `mcpIdleTimeoutMs` (default `300000` ms), and caches `tools/list` schemas on disk.

## 4. Configuration Schema (`~/.gemini/config/codemode.json` or `.agents/codemode.json`)

```json
{
  "mode": "hybrid",
  "hybridReadBudget": 1,
  "timeoutMs": 60000,
  "maxToolCalls": 200,
  "maxOutputBytes": 102400,
  "maxStateBytes": 1048576,
  "allowOutsideWorkspace": false,
  "strictBlockMcp": true,
  "streakThreshold": 2,
  "compactOutput": true,
  "atomicTransactions": true,
  "enableFileCache": true,
  "mcpIdleTimeoutMs": 300000,
  "autoAnnotateDesktopTitle": true
}
```
