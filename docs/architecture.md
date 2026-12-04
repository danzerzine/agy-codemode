# Architecture & Configuration (v2.0)

## 1. Execution Sandbox, Declarative Primitives & Transaction Journal (`scripts/lib/engine.mjs`, `tools-builtin.mjs`)

`codemode_runtime` exposes two focused execution entrypoints (`inspect` for read-only batches, `execute` for full transactional pipelines) plus `search` and `configure` (legacy `edit_files`, `run_checks`, and `git_ops` aliases remain accepted on `tools/call` for backward compatibility):
- **Zero-Duplication Guest Hydration**: `read()`, `readMany()`, `readSymbol()`, `fetch()`, and `McpBridge.call()` expose `.text` and `.absolutePath` as non-enumerable getters inside the `node:vm` guest compartment, eliminating 2x JSON serialization bloat (`content` + `text`, `structured` + `text`) when scripts return tool results.
- **Symbol-First & Declarative Batching**:
  - `outline(path)`: extracts classes, JS/TS class methods, functions, arrow functions, interfaces, and Markdown headings with exact `line` and `endLine` boundaries.
  - `readSymbol(path, "Class.method")`: slices only the requested symbol with 1-indexed line numbers.
  - `grep(query, { filesOnly, contextLines })`: ripgrep-accelerated file discovery or inline context snippets without follow-up `readMany` turns.
  - `batchEdit(edits)`: groups multi-file fuzzy replacements per file and commits atomically with a compact digest.
  - `check(cmd?)`: runs tests/typechecks/linters, returning a 1-line summary on pass and structured `{ file, line, message }` diagnostics + tail on failure.
- **Head + Tail Output Budget & Syntax Guard**: `utf8HeadTailSlice` enforces `maxOutputBytes` (default `4800` B) via middle elision so trailing stack traces and test failures are never lost; `verifySyntax: true` (and `checkSyntax()`) validates modified `.json`/`.js`/`.mjs`/`.cjs`/`.ts` files prior to commit and rolls back automatically on syntax errors.

## 2. Lifecycle Hooks (`hooks.json`, `scripts/hooks-handler.mjs`)

- **`PreToolUse`**:
  - Auto-injects `cwd`, `title`, and `files` (detecting `readSymbol`, `batchEdit`, `check`, `outline`, `grep`, `shell`, and `mcp.*`).
  - Enforces `hybrid` (`hybridReadBudget: 1`, `hybridEditBudget: 1`, immediate `run_command` and MCP routing to `execute`), `strict`, `smart`, or `off`.
- **`PostToolUse`**: Fast-exits in `<1ms` without disk I/O outside `smart` mode and `codemode_runtime` resets.
- **`PreInvocation`**: Reliably resets per-turn `hybrid` budgets on fresh user turns, emits one-time worktree hints, and delivers `smart` streak nudges.

## 3. Upstream MCP Bridge (`scripts/lib/mcp-bridge.mjs`)

Uses binary `Buffer` framing in `StdioMcpClient`, pools single-project servers by `serverKey::workspaceRoot` (up to 8 concurrent worktrees), reaps idle child processes after `mcpIdleTimeoutMs` (`300000` ms), caches schemas on disk, and returns a compact tool index when `search()` is called without `query`.

## 4. Configuration Schema (`~/.gemini/config/codemode.json` or `.agents/codemode.json`)

```json
{
  "mode": "hybrid",
  "hybridReadBudget": 1,
  "hybridEditBudget": 1,
  "timeoutMs": 60000,
  "maxToolCalls": 200,
  "maxOutputBytes": 4800,
  "maxStateBytes": 1048576,
  "allowOutsideWorkspace": false,
  "strictBlockMcp": true,
  "streakThreshold": 2,
  "compactOutput": true,
  "suppressSuccessTrace": false,
  "atomicTransactions": true,
  "enableFileCache": true,
  "mcpIdleTimeoutMs": 300000,
  "autoAnnotateDesktopTitle": true
}
```
