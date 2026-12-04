# Changelog

All notable changes to **agy-codemode** are documented in this file.
Format follows Keep a Changelog and Semantic Versioning.

## [2.0.0] - 2026-12-03

### Added

- **Declarative Batching Primitives (`readSymbol`, `batchEdit`, `check`, `checkSyntax`)**:
  - `outline()` now extracts JS/TS class methods, Python class methods, arrow functions, and exact `endLine` boundaries (brace/indent/heading-aware).
  - `readSymbol(path, symbol, opts?)`: slices only the requested function, class, or `Class.method` with 1-indexed line numbers and closest-symbol error hints.
  - `grep()` adds `filesOnly: true` (`rg --files-with-matches`) and `contextLines` surrounding-line capture, eliminating follow-up `readMany()` turns.
  - `batchEdit(edits)`: groups multi-file fuzzy replacements per target path and commits atomically with a compact summary.
  - `check(cmd?)`: runs tests/typechecks/linters, collapsing noisy passing logs into a 1-line summary and parsing structured `{ file, line, message }` diagnostics + tail on failure.
  - `checkSyntax(paths?)` & `execute({ verifySyntax: true })`: validates modified `.json`/`.js`/`.mjs`/`.cjs`/`.ts` syntax in `<1ms` before commit and triggers automatic transaction rollback on syntax errors.
- **UTF-8 Head + Tail Middle Elision (`utf8HeadTailSlice`)**:
  - Preserves both leading context (35%) and trailing failure stack traces / summaries (65%) when capping output at `maxOutputBytes`, preventing lost test failure tails.
- **Compact Tool Discovery Index**:
  - `search()` without `query` returns a lightweight 1-line-per-server tool index (`summaryOnly: true`), expanding full TypeScript schemas only when `query` or `detailed: true` is passed.

### Changed

- **Eliminated Remaining 2x Payload Duplication Across `read`, `fetch`, and `McpBridge`**:
  - Converted duplicate `.text` and `.absolutePath` fields on `read()` / `readMany()` / `readSymbol()`, `.text` on JSON `fetch()`, and `.text` on JSON `McpBridge.call()` responses into non-enumerable getters inside both host and guest VM realms — cutting serialized return tokens by **50–55%** with 100% JS backward compatibility.
- **Consolidated `tools/list` Schema & Single-Turn Pipeline Steering**:
  - Slimmed `tools/list` from 7 tools to 4 (`inspect`, `execute`, `search`, `configure`) — saving ~48% static schema tokens per session and steering models to run `locate + edit + check` in one `execute` call instead of splitting phases across `edit_files` / `run_checks` / `git_ops` (legacy aliases remain supported on `tools/call`).
- **Unified `hybrid` Defaults & Expanded `configure` Controls**:
  - Aligned `DEFAULT_CONFIG` (`hybridReadBudget: 1`, `hybridEditBudget: 1`, `maxOutputBytes: 4800`) across code and docs, exposed `hybridEditBudget`, `maxOutputBytes`, and `suppressSuccessTrace` in `configure` / `saveConfig`, lowered trace `×N` run compression threshold from `5` to `3`, fast-pathed `PostToolUse`, and hardened per-turn `hybrid` budget resets.

## [1.5.0] - 2026-12-01

- Added read-only Serena/MCP support inside `inspect`, removed `raw` envelope from `McpBridge.call()`, added `tests/benchmark.mjs`, and hardened `/swarm` worktree pooling.
