# CodeMode Policy (v2.0, Single-Turn Token-First)

Batch multi-step lookups, edits, checks, Git, and MCP/Serena calls into **one** `codemode_runtime` turn:
- `inspect` (read-only): `outline`, `readSymbol`, `read`, `readMany`, `grep` (`contextLines`, `filesOnly`), `glob`, `list`, `git.*`, read-only `mcp.serena.*`.
- `execute` (transactional): full pipeline combining reads + `batchEdit` / `edit` / `multiEdit` / `write` + `check` / `shell` + `git.*` + `mcp.*` (`dryRun`, auto-rollback on error).

Rules:
1. **One pipeline per turn, never split phases**: combine `locate -> readSymbol -> batchEdit -> check("npm test")` inside a single `execute({ title, files, code })` instead of separate read/edit/test turns, and use `Promise.all([...])` instead of parallel CodeMode calls.
2. **Symbol-first, zero raw dumps (< 1 KB output)**: never return whole `read()`/`shell()` payloads. Use `outline(path)` (returns `line..endLine` + class methods), `readSymbol(path, "Class.method")`, `grep(q, { contextLines: 2 })`, and `check(cmd)` (returns structured failure diagnostics + tail).
3. **`hybrid` mode (default)**: permits at most 1 fast single-file read and 1 single-file edit; 2+ reads, 2+ edits, `run_command`, and MCP calls route through `inspect` / `execute`. Reuse `state` across turns to avoid re-reading unchanged files.
4. **Worktrees & 1x quota**: `cwd`, `title`, and `files` auto-inject via hook when omitted; keep `enable_mcp_tools: true` and never create `.agents/agents/*`.
