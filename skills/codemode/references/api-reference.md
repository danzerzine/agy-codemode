# CodeMode v1.4 JavaScript/TypeScript API Reference

## 1. Execution Model (`execute`)

`execute({ title?, files?, code, cwd?, dryRun?, rollbackOnError?, timeoutMs?, maxToolCalls? })` runs `code` inside an isolated `node:vm` compartment:
- **Desktop UI Clarity (`title` & `files`)**: Populate `title` and `files` so Google Antigravity Desktop displays human-readable progress, file badges, and first-line activity digests. If omitted, `PreToolUse` statically infers them from `code`, and live MCP `notifications/progress` events stream each nested call.
- **Atomic File Transactions & `dryRun`**: Pre-write snapshots are captured automatically. If `code` throws an unhandled error, all modified and newly created files roll back atomically (`rollbackOnError: true` by default). Pass `dryRun: true` to execute against an in-memory overlay and return unified diffs without touching disk.
- **Conversation-Scoped `state`**: Assign JSON values to `state.<key> = ...` (up to 1 MB, isolated per `conversationId`).
- **UTF-8 Safe Context Budget**: `maxOutputBytes` (default `102400` bytes) safely slices at UTF-8 codepoint boundaries and collapses repetitive trace runs (`read ×20 [...]`).

## 2. Built-in Globals & `tools.*`

| Global / Call | Aliases | Input & Key Options |
| :--- | :--- | :--- |
| `read(input)` | `tools.view_file`, `tools.Read` | `string` OR `{ path, startLine?, endLine?, withLineNumbers?, ifModified? }` |
| `readMany(input)` | `tools.readMany` | `string[]` OR `{ paths: string[], withLineNumbers?, ifModified? }` |
| `outline(input)` | `tools.outline` | `string` OR `{ path }` -> `{ path, totalLines, symbols: [{ kind, name, line, signature }] }` |
| `write(input)` | `tools.write_to_file`, `tools.Write` | `{ path, content, overwrite? }` (atomic temp + rename) |
| `edit(input)` | `tools.replace_file_content`, `tools.Edit` | `{ path, oldString, newString, replaceAll? }` (exact -> trimmed -> indent-fuzzy + near-miss line hints) |
| `multiEdit(input)` | `tools.multi_replace_file_content`, `tools.MultiEdit` | `{ path, edits: [{ oldString, newString, replaceAll? }] }` |
| `list(input)` | `tools.list_dir`, `tools.LS` | `string` OR `{ path?, recursive?, maxDepth? }` |
| `glob(input)` | `tools.find_by_name`, `tools.Glob` | `string` OR `{ pattern, path?, excludes?, extensions?, maxResults? }` |
| `grep(input)` | `tools.grep_search`, `tools.Grep` | `string` OR `{ query, path?, isRegex?, caseInsensitive?, includes?, maxResults? }` |
| `git.status()` | `tools.gitStatus` | Returns `{ ok, branch, clean, staged, modified, untracked }` |
| `git.diff(opts?)` | `tools.gitDiff` | `string` path OR `{ path?, staged?, stat?, contextLines? }` |
| `git.log(opts?)` | `tools.gitLog` | `{ limit?, path? }` -> `{ ok, commits: [{ hash, author, date, subject }] }` |
| `shell(input)` | `tools.run_command`, `tools.Bash` | `string` OR `{ command, cwd?, timeoutMs?, env?, allowInDryRun? }` |
| `fetch(input)` | `tools.read_url_content`, `tools.WebFetch` | `string` OR `{ url, method?, headers?, body?, maxBytes? }` |

## 3. Connected MCP Servers (`mcp.*` & `search`)

- Discover tools lazily (backed by disk schema cache `mcp-catalog-cache.json`): `await search({ query: "symbol", namespace: "mcp", refresh: false })`.
- Call upstream tools: `await mcp.<server>.<tool>(args)` or `await mcpCall(server, tool, args)` -> `{ text, structured, isError, raw }`.
