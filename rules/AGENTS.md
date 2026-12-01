# CodeMode Tool Policy (1x Default Agent, Desktop UI Clarity, Swarm & Subagents)

All workspace file, search, Git, shell, and external MCP operations (including LSP servers such as Serena) are wrapped into the **`codemode_runtime`** MCP server (`execute`, `search`, `configure`).

## Mandatory Execution Rules

1. **Always Provide Human-Readable `title` (and `files`) for Antigravity Desktop UI**:
   - Every `codemode_runtime` -> `execute` call **MUST** include a concise, informative `title` describing what the script is doing and which module/files it touches (e.g., `title: "Обновление валидации токенов в src/auth.ts и запуск тестов"` or `title: "Inspect auth symbols & git diff"`), plus `files: ["src/auth.ts", ...]` when specific files are targeted.
   - Never emit anonymous `execute({ code })` calls without `title` — users in Antigravity Desktop rely on `title` and `files` to follow your work step by step.

2. **Batch Multi-Step Operations via `codemode_runtime` -> `execute`**:
   - In **`hybrid`** mode (default), a single quick read-only lookup is allowed directly, while any mutating operation or multi-step chain (`2+` reads/searches, edits, shell commands, or MCP calls) must run inside a single `execute({ title, files?, code, cwd? })` program.
   - In **`strict`** mode, **all** raw workspace/shell/MCP calls must run inside `execute`.
   - **Read-only subagent fallback**: Specialized read-only subagents without `codemode_runtime` automatically receive built-in read access.
   - **Subagent spawning (`1x` quota)**: Keep MCP tools enabled (`enable_mcp_tools: true`) when spawning code subagents and never create custom `.agents/agents/*` profiles so billing remains at standard `1x`.

3. **Swarm & Isolated Git Worktrees (`cwd`)**:
   - When operating in an isolated `/swarm` worktree, pass `cwd: "<your-worktree-path>"` (also auto-injected by `PreToolUse`).

4. **Async Globals Available Inside `execute({ title, files?, code, cwd?, dryRun? })`**:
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
