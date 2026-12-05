# CodeMode Policy (v2.3, 2-Turn Compression)

Use `call_mcp_tool` with `ServerName: "codemode_runtime"`, `ToolName: "inspect"` or `"execute"`, `Arguments: { title, code }`.
**Do NOT read `mcp/codemode_runtime/*.json` schema files** — the full contract is below:

1. **Turn 1 — `inspect`**: Batch `glob`/`grep` + targeted `read(p, {startLine, endLine})`/`outline`/`readSymbol` for ALL needed source & test files via `Promise.all` in **one** call. Return < 8 KB so output stays inline.
2. **Turn 2 — `execute`**: Batch ALL edits (`batchEdit`/`edit`) **and** verification (`check("<test cmd>")`) in **one** call.

Avoid mixing extra `read_file`/`edit_file`/`run_command` turns when `inspect`/`execute` can finish the phase in one shot. Use native tools only for a single trivial lookup/edit or new-file `write_file`.

Quick API:
- `read(p, {startLine, endLine}) -> {content, lines}` (alias `readFile`)
- `glob(pat, {path}) -> string[]` (alias `findFiles`)
- `grep(q, {path, filesOnly}) -> {matches, files}` (alias `searchFiles`)
- `git.status()` / `git.diff()` / `git.log()`
- `batchEdit([{path, oldString, newString}])` / `edit(p, old, new)`
- `check(cmd) -> {ok, summary, tail, diagnostics}`
