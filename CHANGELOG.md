# Changelog

All notable changes to **agy-codemode** are documented in this file.
Format follows Keep a Changelog and Semantic Versioning.

## [1.5.0] - 2026-12-01

### Added

- **Read-Only Serena & MCP Support Inside `inspect`**:
  - Added `McpBridge.isReadOnlyTool()` so `inspect` (`readOnlyHint: true`) permits upstream MCP tools annotated with `readOnlyHint: true` as well as Serena's strictly read-only symbolic tools (`get_symbols_overview`, `find_symbol`, `find_referencing_symbols`, `find_implementations`, `find_declaration`, `search_for_pattern`, `get_diagnostics_for_file`, `list_memories`, `read_memory`, `get_current_config`), while still blocking mutating MCP tools, file writes, `shell`, and `fetch`.
- **Token-First Reading Ladder**:
  - Updated `rules/AGENTS.md` to guide symbol-first navigation (`outline()` / `mcp.serena.get_symbols_overview` → `mcp.serena.find_symbol({ name_path_pattern, include_body: true })` → sliced `read()`) instead of dumping whole large files into context.
- **Offline Token & Latency Benchmark Suite (`tests/benchmark.mjs`)**:
  - Added repeatable zero-API-cost benchmark measuring per-turn prompt/schema overhead, context savings across 4 realistic scenarios (raw tools vs CodeMode), and runtime/hook latency (`node tests/benchmark.mjs` / `--json`).
- **Multi-Worker `/swarm` Hardening**:
  - Added worktree-scoped `state` fallback (`ws-<hash>`) when concurrent workers share a host and overwrite `last-workspace.json`, and raised the per-worktree MCP client LRU pool cap from `3` to `8`.
  - Added `nextCursor` pagination support in both stdio and HTTP MCP `listTools()`, preserved non-text MCP content blocks (`image`/`audio`/`resource`) without duplicating `raw`, and switched ANSI stripping to Node's built-in `stripVTControlCharacters`.

### Changed

- **Eliminated 3× MCP/Serena Payload Duplication**:
  - Removed the redundant `raw` envelope from `McpBridge.call()` return values and omitted `structured` when `null`, cutting 55–70% of tokens on every upstream MCP / Serena call.
- **Halved Per-Turn System Prompt & Slimmed Tool Schemas**:
  - Compressed `rules/AGENTS.md` from ~4.9 KB to ~1.9 KB (~650–700 input tokens saved per turn), separated `INSPECT_INPUT_SCHEMA` (removing unused `dryRun`/`rollbackOnError` fields), and tightened `TOOLS_SPEC` parameter descriptions.
- **Tighter Output & Shell Token Hygiene**:
  - Lowered default `maxOutputBytes` from `102_400` (100 KB) to `32_768` (32 KB) to prevent accidental 30k-token context spikes.
  - Compacted nested JSON serialization in `serializeSmartResult`, capped successful compact trace output to 8 lines (full 55 lines preserved on errors), and stripped ANSI color escape codes from `shell()` `stdout`/`stderr` by default (opt out via `rawAnsi: true`).

## [1.4.1] - 2026-12-01

### Added

- **Semantic MCP Tool Aliases for Antigravity Desktop Timeline**:
  - Exposed `inspect` (`readOnlyHint: true`), `edit_files`, `run_checks`, and `git_ops` alongside `execute` on `codemode_runtime` so collapsed Antigravity Desktop rows display the operation category instead of an opaque wall of `execute · codemode_runtime`.
  - Updated `PreToolUse` / `PostToolUse` matchers and `scripts/hooks-handler.mjs` to auto-inject `cwd` / `title` / `files` on all semantic aliases and steer blocked direct tools to the matching alias (`view_file` → `inspect`, `edit_file` → `edit_files`, `run_command` → `run_checks`).
- **Desktop Focus Pairing & Anti-Fan-Out Rules**:
  - Updated `rules/AGENTS.md` and skills to pair multi-step CodeMode phases with Antigravity's built-in `update_focus` and batch independent operations into a single `Promise.all([...])` call per turn instead of parallel tool fan-out.

### Fixed

- **Plugin Overview Badge Layout**: Replaced external `shields.io` SVG `<img>` badges in `README.md` and `README.ru.md` with compact inline `<code>` pills so Antigravity Desktop's Plugin Overview tab no longer stretches badges to 100% full-width banners.
- **Strict Read-Only Enforcement for `inspect`**: Enforced `readOnly: true` inside `CodeModeEngine.execute()` for `inspect` calls (blocking `write`, `edit`, `multiEdit`, `shell`, `fetch`, upstream MCP calls, and session-state persistence) so `annotations.readOnlyHint: true` is honored at runtime.
- **Lazy `call_mcp_tool` & `read_file` Hook Coverage**: Added `call_mcp_tool` and `read_file` to `PreToolUse`/`PostToolUse` matchers so lazy Desktop MCP calls receive nested `Arguments` `cwd`/`title`/`files` injection (with independent `files` inference even when `title` is explicit) and direct `read_file` calls respect `hybrid`/`strict` gating.
- **Parallel Write Rollback Safety**: Awaits all in-flight host calls via `Promise.allSettled` before executing `journal.rollback()` so concurrent `Promise.all` writes cannot commit after an earlier sibling rejects.

## [1.4.0] - 2026-12-01

### Added

- **Antigravity Desktop Rich Activity Visibility (4-Layer UI Integration)**:
  - Added `title` and `files` as top-level leading properties on `codemode_runtime` `execute` so Google Antigravity Desktop displays human-readable step descriptions and target filenames on collapsed tool cards instead of generic `codemode execute` blocks.
  - Added sub-millisecond static code analysis (`inferDesktopSummaryFromCode` in `scripts/hooks-handler.mjs`) that automatically extracts target files, searches, shell commands, and MCP calls into `overwrite.title` and `overwrite.files` via `PreToolUse` whenever the model omits `title`.
  - Added real-time MCP `notifications/progress` streaming in `scripts/mcp-server.mjs` (when `_meta.progressToken` is supplied by the client) so Desktop spinners update live on every nested `read`, `edit`, `grep`, `shell`, and `mcp.*` call.
  - Added a structured first-line `[CodeMode · <title>]` activity digest banner in `execute` results summarizing `Edited`, `Written`, `Read`, `Search`, `Shell`, and `MCP` operations for instant collapsed-card scanning.
- **`hybrid` Enforcement Mode (New Default)**:
  - Permits up to `hybridReadBudget` (default `1`) fast-path direct read-only tool calls per turn without `PreToolUse` denial overhead, while immediately gating mutating tools and multi-step read chains into `codemode_runtime` `execute`.
  - Full backward compatibility preserved for `strict`, `smart`, and `off` modes (`CODEMODE_MODE=strict` behaves identically to v1.3.1).
- **Atomic File Transactions & `dryRun` Overlay (`TransactionJournal`)**:
  - Automatic pre-mutation snapshots across `write`, `edit`, and `multiEdit` with atomic temp-file + `rename` writes (preserving file permissions).
  - Automatic workspace rollback on unhandled runtime errors (`rollbackOnError` / `atomicTransactions: true`) so multi-file `Promise.all` refactors never leave half-applied edits on disk.
  - Added `dryRun: true` on `execute` to run scripts against an in-memory virtual filesystem overlay and return unified diff previews (`Dry-Run Diff Preview`) without modifying disk or executing mutating shell commands.
- **3-Stage Fuzzy `edit()` & Diagnostic Near-Miss Line Hints**:
  - Falls back from exact substring matching to trailing-whitespace-normalized matching (`trimmed`) and common-indent-normalized matching (`indent-fuzzy`) with automatic re-indentation when uniquely matched.
  - Appends closest matching file lines with 1-indexed line numbers (`L42: ...`) on `oldString not found` errors, eliminating extra recovery `read()` turns.
- **New Zero-Dependency Built-in Globals (`outline`, `readMany`, `git.*`) & Mtime Cache**:
  - `outline(path)`: fast structural symbol extractor (classes, functions, interfaces, types, headings with line numbers) for JS/TS, Python, Go, Rust, and Markdown without requiring an external LSP.
  - `readMany(paths, opts)`: concurrent batched file reader (concurrency 16) with per-file error resilience.
  - `read({ path, withLineNumbers: true, ifModified: true })`: optional line-numbered output and session-scoped `mtimeMs + size` short-circuit cache (`unchanged: true`).
  - `git.status()`, `git.diff()`, and `git.log()`: structured, shell-free `spawn("git", ...)` helpers.
- **User CLI & Live Desktop Monitor (`scripts/cli.mjs`)**:
  - Added `doctor`, `stats`, `watch` (real-time tail of `live-activity.jsonl`), `mode`, and `init` subcommands.
- **Cumulative Context & Token Savings Telemetry**:
  - Tracks bytes processed inside the VM vs bytes returned to LLM context, estimated tokens saved, fuzzy edits rescued, cache hits, and atomic rollbacks (`configure({ stats: true })` and `node scripts/cli.mjs stats`).

### Changed

- **Narrowed `PostToolUse` Hook Matcher (`hooks.json`)**:
  - Replaced wildcard `".*"` with the exact wrapped-tool regex so Antigravity no longer spawns a cold Node.js process after unrelated non-workspace tools.
- **UTF-8 Safe Output Budgeting, Trace Compression & Smart Serialization (`scripts/lib/engine.mjs`)**:
  - Enforced `maxOutputBytes` across the entire response (including logs and diffs) using codepoint-safe `utf8SafeSlice` so multibyte Cyrillic/Unicode text is never split into `\uFFFD`.
  - Consecutive repetitive trace lines (5+ calls to the same tool) automatically collapse into `tool ×N [sample1; sample2; ...]`.
  - Arrays of flat objects serialize one record per line (`compactOutput: true`), cutting JSON token overhead by 25–40%.
- **Session-Scoped `state` Isolation**:
  - Scoped persistent `state` files by `conversationId` (`session-state-<id>.json`) to prevent parallel `/swarm` workers and concurrent chats from overwriting each other's state.
- **Binary `Buffer` Framing, Worktree Pool & Disk Schema Cache in `McpBridge` (`scripts/lib/mcp-bridge.mjs`)**:
  - Rewrote `StdioMcpClient` stdout framing on `Buffer` instead of string slicing to eliminate quadratic re-allocations and multibyte boundary bugs on large LSP responses.
  - Added per-worktree pool keys (`serverKey::workspaceRoot`, LRU capped at 3) for single-project stdio MCP servers and `mcpIdleTimeoutMs` (default 5 min) child process reaping.
  - Added persistent disk caching (`mcp-catalog-cache.json`) for `search()` with `refresh: true` override.
- **Enhanced Fallback TypeScript Stripper (`scripts/lib/ts-strip.mjs`)**:
  - Added recursive stripping inside template literal `${...}` interpolations, `satisfies` expressions, chained `as unknown as T` casts, generic function calls `fn<T>(...)`, and destructured parameter annotations.

### Fixed

- Fixed documentation drift in `skills/codemode-strict/SKILL.md` where `smart` was listed as the default mode and removed custom `agy --agent codemode` instructions that conflicted with Antigravity's strict `1x` quota rule (zero `agents/` folder).

## [1.3.1] - Prior Release

- Initial `1x`-quota Google Antigravity plugin with isolated `node:vm` sandbox, built-in file/search/shell/fetch tools, Serena auto-activation bridge, worktree `cwd` injection, and read-only subagent fallback.
