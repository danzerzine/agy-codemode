# CodeMode v2.0 JavaScript/TypeScript API Reference

## 1. MCP Tools Exposed on `codemode_runtime`

- **`inspect({ title?, files?, code, cwd?, timeoutMs?, maxToolCalls? })`** (`readOnlyHint: true`):
  Read-only sandbox batch. Supports `outline`, `readSymbol`, `read`, `readMany`, `grep`, `glob`, `list`, `checkSyntax`, `git.*`, and read-only `mcp.*` / Serena tools. Blocks file mutations, `shell`, `check`, and `fetch`.
- **`execute({ title?, kind?, files?, code, cwd?, dryRun?, verifySyntax?, rollbackOnError?, timeoutMs?, maxToolCalls? })`**:
  Full transactional JS/TS pipeline. Snapshots all touched files before mutation and automatically rolls back modified/created files if `code` throws (`rollbackOnError: true` by default) or if `verifySyntax: true` detects invalid `.json`/`.js`/`.mjs`/`.cjs`/`.ts` syntax. Pass `dryRun: true` to preview unified diffs in memory without touching disk.
- **`search({ query?, namespace?, detailed?, refresh?, cwd? })`**:
  Returns a compact 1-line-per-server tool index when `query` is omitted; returns full TypeScript signatures when `query` is non-empty or `detailed: true`.
- **`configure({ mode?, scope?, hybridReadBudget?, hybridEditBudget?, maxOutputBytes?, suppressSuccessTrace?, stats?, resetState?, resetStats? })`**:
  Updates `.agents/codemode.json` or `~/.gemini/config/codemode.json` and returns cumulative token-savings telemetry.

Output is bounded by `maxOutputBytes` (default `4800` bytes) using UTF-8-safe **head + tail middle elision** (`utf8HeadTailSlice`), preserving both leading context and trailing error stack traces.

## 2. Built-in Sandbox Globals & `tools.*`

| Global / Call | Aliases & Shorthands | Return Shape & Key Options |
| :--- | :--- | :--- |
| `outline(pathOrOpts)` | `tools.outline` | `string` OR `{ path, kind? }` -> `{ path, totalLines, count, symbols: [{ kind, name, container?, line, endLine, signature }] }` (includes JS/TS class methods & arrow functions) |
| `readSymbol(path, sym, opts?)` | `tools.readSymbol` | `(path, "Class.method", { contextLines?, withLineNumbers? })` -> `{ path, symbol, kind, startLine, endLine, totalLines, content }` |
| `read(path, opts?)` | `tools.view_file`, `tools.Read` | `(path, { startLine?, endLine?, withLineNumbers?, ifModified? })` -> `{ path, content, totalLines, startLine?, endLine?, sliced, truncated }` (`ifModified: true` -> `{ path, unchanged: true }`; `.text` is a non-enumerable getter) |
| `readMany(pathsOrOpts)` | `tools.readMany` | `string[]` OR `{ paths, withLineNumbers?, ifModified? }` -> `{ files, count }` (concurrency 16) |
| `grep(query, opts?)` | `tools.grep_search`, `tools.Grep` | `(query, { path?, isRegex?, caseInsensitive?, includes?, filesOnly?, contextLines?, maxResults? })` -> `{ files, count }` when `filesOnly: true`, else `{ matches: [{ file, line, text, context? }], count }` |
| `glob(pattern, opts?)` | `tools.find_by_name`, `tools.Glob` | `(pattern, { path?, excludes?, extensions?, maxResults? })` -> `{ matches: string[], count, truncated }` |
| `list(pathOrOpts?)` | `tools.list_dir`, `tools.LS` | `string` OR `{ path?, recursive?, maxDepth? }` -> `{ path, entries: [{ name, path, type }] }` |
| `batchEdit(edits)` | `tools.batchEdit` | `Array<{ path, oldString, newString, replaceAll? }>` -> `{ filesEdited, totalReplacements, files: [{ path, replacements, matchMode }], dryRun }` |
| `edit(opts)` | `tools.replace_file_content`, `tools.Edit` | `{ path, oldString, newString, replaceAll? }` (exact -> trimmed -> indent-fuzzy + near-miss `L<n>` hints) |
| `multiEdit(opts)` | `tools.multi_replace_file_content`, `tools.MultiEdit` | `{ path, edits: [{ oldString, newString, replaceAll? }] }` -> `{ path, replacements, dryRun }` |
| `write(opts)` | `tools.write_to_file`, `tools.Write` | `{ path, content, overwrite? }` (atomic temp-file + `rename`) |
| `check(cmdOrOpts?)` | `tools.check` | `string` OR `{ command?, cwd?, timeoutMs?, tailLines? }` -> `{ ok: true, summary }` on pass; `{ ok: false, exitCode, diagnostics: [{ file?, line?, message }], tail }` on failure |
| `checkSyntax(paths?)` | `tools.checkSyntax` | Validates modified (default) or given `.json`/`.js`/`.mjs`/`.cjs`/`.ts` files -> `{ ok, checkedCount, errors }` |
| `git.status()` / `diff()` / `log()` | `tools.gitStatus`, `gitDiff`, `gitLog` | Structured porcelain status, head+tail bounded diff, and parsed commit log |
| `shell(cmd, opts?)` | `tools.run_command`, `tools.Bash`, `bash` | `(command, { cwd?, timeoutMs?, env?, rawAnsi? })` -> `{ ok, exitCode, timedOut, stdout, stderr }` (strips ANSI/OSC escapes by default) |
| `fetch(url, opts?)` | `tools.read_url_content`, `tools.WebFetch` | `(url, { method?, headers?, body?, maxBytes? })` -> `{ status, ok, headers, json?, text?, truncated }` (omits duplicate `text` on JSON responses; `.text` getter preserved) |

## 3. Connected MCP Servers (`mcp.*`, `search`, `describe`)

- Compact index: `await search({ namespace: "mcp" })` (cached on disk in `mcp-catalog-cache.json`).
- Targeted schema lookup: `await search({ query: "find_symbol", namespace: "mcp" })` or `await describe("mcp.serena.find_symbol")`.
- Invoke upstream tools: `const res = await mcp.<server>.<tool>(args)`:
  - Returns `{ structured, isError, content? }` when the tool output is JSON (`.text` remains accessible in JS via a non-enumerable getter without 2x serialization overhead), or `{ text, isError }` for plain-text tools.
