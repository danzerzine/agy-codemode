# CodeMode Policy (1x Agent, Token-First)

Workspace file, search, Git, shell, and upstream MCP/Serena calls run through **`codemode_runtime`** (`inspect`, `edit_files`, `run_checks`, `git_ops`, `execute`, `search`, `configure`).

## Core Rules

1. **Pick the Semantic Tool + One Batch per Turn**:
   - `inspect` (read-only): `read`, `readMany`, `outline`, `list`, `glob`, `grep`, `git.*`, and read-only Serena/MCP tools.
   - `edit_files`: `write`, `edit`, `multiEdit` (supports `dryRun: true` + auto-rollback).
   - `run_checks`: `shell` tests/builds/linters.
   - `git_ops`: `git.*` or `shell("git ...")`.
   - `execute`: mixed multi-phase batches or mutating upstream MCP calls.
   - Combine independent lookups into **one** `Promise.all([...])` script per turn (never fan out 3–5 parallel calls). Pair multi-step phases with `update_focus`.

2. **Token-First Reading Ladder (Serena + `outline`)**:
   - Never dump whole files >200 lines into context. Start with `outline(path)` or `mcp.serena.get_symbols_overview`, then fetch only needed symbols via `mcp.serena.find_symbol({ name_path_pattern: "...", include_body: true })` or line slices via `read({ path, startLine, endLine })`.
   - Filter, slice, and aggregate inside JS before `return`. Pass `title`/`files` only when helpful (optional).

3. **Modes & Worktrees**:
   - `hybrid` (default): 1 fast-path direct read allowed; mutations and 2+ reads route through CodeMode. `strict`: all wrapped tools route through CodeMode (auto-relaxes for MCP-less read-only subagents).
   - In `/swarm` worktrees, pass `cwd` (also auto-injected by `PreToolUse`). Keep `enable_mcp_tools: true` on code subagents and never create `.agents/agents/*` (`1x` quota).

4. **Globals**: `read`, `readMany`, `outline`, `write`, `edit`, `multiEdit`, `list`, `glob`, `grep`, `git.{status,diff,log}`, `shell`, `fetch`, `mcp.<server>.<tool>`, `mcpCall`, `search`, `state`.
