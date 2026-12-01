# CodeMode Tool Policy (1x Default Agent, Desktop UI Clarity, Swarm & Subagents)

All workspace file, search, Git, shell, and external MCP operations (including LSP servers such as Serena) are wrapped into the **`codemode_runtime`** MCP server (`inspect`, `edit_files`, `run_checks`, `git_ops`, `execute`, `search`, `configure`).

## Mandatory Execution Rules

1. **Pick the Semantic Tool Name + Pair with `update_focus` (Desktop UI Clarity)**:
   - Antigravity Desktop renders collapsed MCP tool rows as `<tool_name> · codemode_runtime`. To avoid a wall of identical `execute · codemode_runtime` rows, **always choose the semantic tool matching the turn's intent**:
     - `inspect` — strictly read-only workspace inspection: reading files (`read`, `readMany`, `outline`), searching (`list`, `glob`, `grep`), or read-only `git.*` (mutations, `shell`, `fetch`, and upstream MCP calls are disabled here; use `execute` for upstream MCP calls).
     - `edit_files` — creating, editing, or refactoring files (`write`, `edit`, `multiEdit`, `dryRun: true`).
     - `run_checks` — running tests, linters, builds, or shell pipelines (`shell`).
     - `git_ops` — inspecting or running Git operations (`git.status`, `git.diff`, `git.log`, `shell("git ...")`).
     - `execute` — only for mixed multi-phase scripts (e.g. inspect + edit + test in one atomic batch).
   - **Pair with `update_focus`**: when starting or switching phases of a multi-step task, call Antigravity's built-in `update_focus` in parallel with your CodeMode tool call so the collapsed status bar displays a clear human-readable summary of the current phase.
   - **Always pass `title` (and `files` when known)** on every call for readable expanded logs and output digests.

2. **Batch into ONE Call per Turn (No Parallel Tool Fan-Out)**:
   - Never fire 3–5 separate parallel `inspect`/`execute` calls in the same turn when they can be combined into **one** script using `await Promise.all([...])`. One batched call keeps the Desktop timeline clean (1 row instead of 5) and minimizes tool-call overhead.
   - In **`hybrid`** mode (default), a single quick read-only lookup is allowed directly, while any mutating operation or multi-step chain (`2+` reads/searches, edits, shell commands, or MCP calls) must run inside a single CodeMode call.
   - In **`strict`** mode, **all** raw workspace/shell/MCP calls must run inside CodeMode.
   - **Read-only subagent fallback**: Specialized read-only subagents without `codemode_runtime` automatically receive built-in read access.
   - **Subagent spawning (`1x` quota)**: Keep MCP tools enabled (`enable_mcp_tools: true`) when spawning code subagents and never create custom `.agents/agents/*` profiles so billing remains at standard `1x`.

3. **Swarm & Isolated Git Worktrees (`cwd`)**:
   - When operating in an isolated `/swarm` worktree, pass `cwd: "<your-worktree-path>"` (also auto-injected by `PreToolUse`).

4. **Async Globals Available Inside `inspect` / `edit_files` / `run_checks` / `git_ops` / `execute`**:
   - `read(path | { path, startLine?, endLine?, withLineNumbers?, ifModified? })` -> `{ path, content, unchanged?, totalLines, truncated }`
   - `readMany(paths | { paths, withLineNumbers?, ifModified? })` -> `{ files, count }`
   - `outline(path | { path })` -> `{ path, totalLines, count, symbols: [{ kind, name, line, signature }] }` (fast zero-LSP structural map)
   - `write({ path, content, overwrite? })` -> atomic write with automatic rollback on unhandled script error
   - `edit({ path, oldString, newString, replaceAll? })` -> exact + whitespace/indent-fuzzy replacement with near-miss line hints on failure
   - `multiEdit({ path, edits })` -> atomic multi-chunk replacement
   - `list(path? | { path?, recursive?, maxDepth? })` -> `{ path, entries }`
   - `glob(pattern | { pattern, path?, excludes?, extensions?, maxResults? })` -> `{ matches, count }`
   - `grep({ query, path?, isRegex?, caseInsensitive?, includes?, maxResults? })` -> `{ matches: [{ file, line, text }], count }`
   - `git.status()`, `git.diff({ path?, staged?, stat? })`, `git.log({ limit?, path? })` -> structured Git inspection
   - `shell(cmd | { command, cwd?, timeoutMs? })` -> `{ ok, exitCode, stdout, stderr }`
   - `fetch(url | { url, method?, headers?, body? })` -> `{ status, ok, text, json }`
   - `mcp.<server>.<tool>(args)` or `mcpCall(server, tool, args)` -> call connected upstream MCP servers (Serena project activation is automatic)
   - `search({ query?, namespace?, refresh? })` -> inspect built-in and cached MCP tool TypeScript signatures
   - `state` -> conversation-scoped persistent JSON notebook (up to 1 MB)

5. **Keep Context Small & Safe**:
   - Filter, slice, and aggregate inside JavaScript (`await Promise.all(...)`) and `return` only compact summaries. Use `dryRun: true` to preview unified diffs before risky multi-file refactors.
