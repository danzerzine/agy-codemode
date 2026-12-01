# Architecture & Configuration

## 1. Execution Sandbox (`scripts/lib/engine.mjs`)

Each `execute({ code, cwd?, timeoutMs?, maxToolCalls? })` call runs user code inside an isolated `node:vm` context:
- No ambient `process`, `require`, `fs`, or `child_process` inside guest scripts.
- All exposed tool wrappers are bound inside the guest realm to prevent `.constructor` escapes.
- Lightweight TypeScript type-stripping (`scripts/lib/ts-strip.mjs`) lets models write typed code without a build step.
- Guardrails: `timeoutMs` (default `60000`, max `300000`), `maxToolCalls` (default `200`), `maxOutputBytes` (default `102400`), and `maxStateBytes` (default `1048576`).

## 2. Lifecycle Hooks (`hooks.json`, `scripts/hooks-handler.mjs`)

- **`PreInvocation`**: injects workspace hints and streak nudges in `smart` mode.
- **`PreToolUse`**:
  - In `strict` mode, denies direct calls to wrapped workspace/shell/MCP tools and instructs the model to batch them via `codemode_runtime` → `execute`.
  - Automatically injects `cwd` from `workspacePaths[0]` when omitted, keeping `/swarm` workers and Git worktrees isolated.
  - Relaxes `strict` blocking automatically for read-only subagents that do not have `codemode_runtime` in their tool declarations.
- **`PostToolUse`**: tracks per-session tool streaks in `os.tmpdir()/antigravity-codemode-streaks/`.

## 3. Upstream MCP Bridge (`scripts/lib/mcp-bridge.mjs`)

`codemode_runtime` discovers sibling MCP servers configured in Antigravity and exposes them under `mcp.<server>.<tool>(args)` (and `mcpCall(server, tool, args)`). When Serena MCP is installed, project activation and workspace switching are handled automatically.

## 4. Configuration Schema

Create `~/.gemini/config/codemode.json` (global) or `.agents/codemode.json` (per workspace):

```json
{
  "mode": "strict",
  "timeoutMs": 60000,
  "maxToolCalls": 200,
  "maxOutputBytes": 102400,
  "maxStateBytes": 1048576,
  "allowOutsideWorkspace": false,
  "strictBlockMcp": true,
  "streakThreshold": 2
}
```
