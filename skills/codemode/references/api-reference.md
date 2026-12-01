# CodeMode JavaScript API Reference

## 1. Execution Model (`execute`)

`execute({ code, cwd?, timeoutMs?, maxToolCalls? })` runs `code` as the body of an `async () => { ... }` function inside an isolated `node:vm` compartment:
- **No ambient host authority**: `process`, `require`, `fs`, and `child_process` are absent inside guest scripts, and all exposed callable wrappers live inside the guest realm so `.constructor` cannot escape to the host realm.
- **TypeScript tolerance**: Common TypeScript annotations (`: string`, `: number[]`, `interface ...`, `type ... = ...`, `as const`) are stripped automatically before execution.
- **Session Notebook (`state`)**: Assign JSON-serializable values to `state.<key> = ...` to persist data across `execute` calls within the active session (up to 1 MB total).
- **Execution Limits**:
  - `timeoutMs`: default `60000` ms (max `300000` ms)
  - `maxToolCalls`: default `200` nested tool calls per `execute` invocation
  - `maxOutputBytes`: default `102400` bytes (100 KB) for the returned payload

## 2. Built-in Workspace Tools

Every built-in tool is available on `tools.<name>(...)` and as a top-level convenience function `<name>(...)`. Both CodeMode shorthand, Antigravity native names, and Claude Code names are accepted:

| Canonical Call | Antigravity Alias | Claude Code Alias | Accepted Input Fields |
| :--- | :--- | :--- | :--- |
| `read(input)` | `tools.view_file` | `tools.Read` | `string` path OR `{ path \| AbsolutePath \| file_path, startLine?, endLine?, offset?, limit? }` |
| `write(input)` | `tools.write_to_file` | `tools.Write` | `{ path \| TargetFile \| file_path, content \| CodeContent, overwrite? }` |
| `edit(input)` | `tools.replace_file_content` | `tools.Edit` | `{ path \| TargetFile \| file_path, oldString \| TargetContent \| old_string, newString \| ReplacementContent \| new_string, replaceAll? \| AllowMultiple? \| replace_all? }` |
| `multiEdit(input)` | `tools.multi_replace_file_content` | `tools.MultiEdit` | `{ path \| TargetFile \| file_path, edits \| ReplacementChunks: [{ oldString \| TargetContent \| old_string, newString \| ReplacementContent \| new_string, replaceAll? }] }` |
| `list(input)` | `tools.list_dir` | `tools.LS` | `string` path OR `{ path \| DirectoryPath, recursive?, maxDepth? }` |
| `glob(input)` | `tools.find_by_name` | `tools.Glob` | `string` pattern OR `{ pattern \| Pattern, path \| SearchDirectory, excludes?, extensions?, maxDepth?, maxResults? }` |
| `grep(input)` | `tools.grep_search` | `tools.Grep` | `{ query \| Query \| pattern, path \| SearchPath, isRegex?, caseInsensitive?, includes?, maxResults? }` |
| `shell(input)` | `tools.run_command` | `tools.Bash` | `string` command OR `{ command \| CommandLine, cwd \| Cwd, timeoutMs?, env? }` |
| `fetch(input)` | `tools.read_url_content` | `tools.WebFetch` | `string` URL OR `{ url \| Url, method?, headers?, body?, maxBytes? }` |

## 3. Connected MCP Servers (`mcp.*` & `search`)

CodeMode automatically discovers MCP servers configured in:
- `<workspace>/.agents/mcp_config.json` (and `.mcp.json` if present)
- `~/.gemini/config/mcp_config.json`
- Other enabled Antigravity plugins (`~/.gemini/config/plugins/*/mcp_config.json` and `<workspace>/.agents/plugins/*/mcp_config.json`)

### Discovery
```javascript
// List all built-in + MCP tools matching a query
const found = await search({ query: "issue", namespace: "mcp" });
return found;
```

### Calling an MCP Tool
```javascript
// Safe identifier form (hyphens normalized to underscores, original key also preserved):
const res = await mcp.github.list_issues({ owner: "acme", repo: "web", state: "open" });

// Explicit string form for dynamic server/tool names:
const res2 = await mcpCall("github", "list_issues", { owner: "acme", repo: "web" });
```
Each MCP call resolves to `{ text, structured, raw, isError }` so scripts can parse `res.structured` (or `JSON.parse(res.text)`) directly without throwing on soft tool errors unless desired.
