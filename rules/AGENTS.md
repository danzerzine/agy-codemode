# CodeMode Policy (v2.3, 2-Turn Compression)

Use `call_mcp_tool` with `ServerName: "codemode_runtime"`, `ToolName: "inspect"` or `"execute"`, `Arguments: { title, code }`.
**Do NOT read `mcp/codemode_runtime/*.json` schema files** — the full contract is below:

1. **Turn 1 — `inspect`**: Batch `glob`/`grep` + targeted `read(p, {startLine, endLine})`/`outline`/`readSymbol` for ALL needed source & test files via `Promise.all` in **one** call. Return < 8 KB so output stays inline.
2. **Turn 2 — `execute`**: Batch ALL edits (`batchEdit`/`edit`) **and** verification (`check("<test cmd>")`) in **one** call.

When to batch: count tool calls, not files. If the task needs 3+ reads/searches or 2+ edits/checks, do it as one `inspect` + one `execute`, even in 1–2 files. Native tools only for one isolated lookup or one edit.

Quick API:
- `read(p, {startLine, endLine}) -> {content, lines}` (alias `readFile`)
- `glob(pat, {path}) -> string[]` (alias `findFiles`)
- `grep(q, {path, filesOnly}) -> {matches, files}` (alias `searchFiles`)
- `git.status()` / `git.diff()` / `git.log()`
- `batchEdit([{path, oldString, newString}])` / `edit(p, old, new)`
- `check(cmd) -> {ok, summary, tail, diagnostics}`
