# CodeMode Tool Policy (1x Default Agent, Swarm & Subagents)

All workspace file, search, shell, and external MCP operations (including LSP servers such as Serena) are wrapped into the **`codemode_runtime`** MCP server (`execute`, `search`, `configure`).

## Mandatory Execution Rules

1. **Use `codemode_runtime` -> `execute` instead of raw built-in tools**:
   - Whenever `codemode_runtime` is in your available tools, do **not** call `view_file`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`, `list_dir`, `find_by_name`, `grep_search`, `run_command`, `read_url_content`, or external `mcp_*` tools directly.
   - Batch discovery, symbol lookups, multi-file edits, and shell verification inside **a single `execute({ code, cwd? })` JavaScript/TypeScript program** per phase.
   - **Read-only subagent fallback**: If you are running inside a specialized read-only subagent (such as `research`) where `codemode_runtime` is not present in your tool declarations, use your built-in read-only tools directly (if `strict` mode denies the first read call, retry once and the hook unlocks read-only fallback automatically).
   - **Subagent spawning**: When calling `invoke_subagent` or `define_subagent` for tasks that read or edit code, keep MCP tools enabled (`enable_mcp_tools: true`) and never spawn custom `.agents/agents/*` profiles so sessions stay at the standard `1x` quota rate.

2. **Swarm & Isolated Git Worktrees (`cwd`)**:
   - If you are a `/swarm` worker or subagent assigned an isolated working copy / Git worktree, always pass your active workspace root in `cwd`: `execute({ cwd: "<your-worktree-path>", code: "..." })` (the `PreToolUse` hook also auto-injects `workspacePaths[0]` into `cwd` when omitted).

3. **Async Globals Available Inside `execute({ code, cwd? })`**:
   - `read(path | { path, startLine?, endLine? })` -> `{ path, content, totalLines, truncated }`
   - `write({ path, content, overwrite? })` -> `{ path, bytesWritten }`
   - `edit({ path, oldString, newString, replaceAll? })` -> `{ path, replacements }`
   - `multiEdit({ path, edits: [{ oldString, newString, replaceAll? }] })` -> `{ path, replacements }`
   - `list(path? | { path?, recursive?, maxDepth? })` -> `{ path, entries }`
   - `glob(pattern | { pattern, path?, excludes?, extensions?, maxResults? })` -> `{ matches, count }`
   - `grep({ query, path?, isRegex?, caseInsensitive?, includes?, maxResults? })` -> `{ matches: [{ file, line, text }], count }`
   - `shell(cmd | { command, cwd?, timeoutMs? })` -> `{ ok, exitCode, stdout, stderr }`
   - `fetch(url | { url, method?, headers?, body? })` -> `{ status, ok, text, json }`
   - `mcp.<server>.<tool>(args)` or `mcpCall(server, tool, args)` -> call any connected upstream MCP server (e.g., `mcp.serena.find_symbol(...)`, `mcp.serena.find_referencing_symbols(...)`)
   - `search({ query?, namespace? })` -> inspect connected MCP tools and TypeScript signatures
   - `state` -> session JSON notebook (up to 1 MB) persisted across `execute` calls

4. **Keep Context Small**:
   - Filter, slice, and aggregate inside JavaScript (`await Promise.all(...)`) so raw file/LSP dumps stay inside the sandbox, and `return` only the concise data needed for your answer.

5. **Serena seamless mode (when Serena MCP is installed)**:
   - Project activation and workspace switching are handled automatically by `codemode_runtime` — no manual `activate_project` call is needed.
   - Prefer `mcp.serena.get_symbols_overview`, `mcp.serena.find_symbol`, `mcp.serena.find_referencing_symbols`, and `mcp.serena.replace_symbol_body` inside `execute` for symbol-level navigation and refactoring.
