---
name: codemode-strict
description: >-
  Switch CodeMode enforcement mode between hybrid (1 fast read + 1 fast edit, then enforced batching), strict (100% CodeMode gating), smart (streak nudges), and off, or inspect token-savings telemetry.
---

# Configure CodeMode Enforcement & Telemetry (`/codemode-strict`)

Call `codemode_runtime` -> `configure` to inspect or update how Antigravity routes tools through CodeMode (all modes run on the standard `1x` Antigravity agent with zero custom `agents/` profiles):

- **`hybrid` mode** *(default in v2.0)*:
  - Allows `1` fast-path direct read (`hybridReadBudget: 1`) and `1` direct single-file edit (`hybridEditBudget: 1`) per user turn without wrapper overhead, while immediately routing `2+` reads to `inspect` and `2+` edits, `run_command`, or MCP calls into a single atomic `execute` pipeline.
- **`strict` mode**:
  - Gates all wrapped built-in file/search/shell/fetch tools and upstream `mcp_*` tools via `PreToolUse` into `codemode_runtime` (`inspect` / `execute`), with automatic deadlock-free relaxation for MCP-less read-only subagents.
- **`smart` mode**:
  - Permits direct tool calls and injects a reminder on `PreInvocation` when consecutive raw tool streaks reach `streakThreshold` (default `2`).
- **`off` mode**:
  - Disables hook gating while keeping `codemode_runtime` available on demand.

## Action

1. Call `configure` on `codemode_runtime` with the requested options:
   - `mode`: `"hybrid"` | `"strict"` | `"smart"` | `"off"`
   - `scope`: `"workspace"` (`.agents/codemode.json`) or `"global"` (`~/.gemini/config/codemode.json`)
   - Optional tuning: `hybridReadBudget` (`0..10`), `hybridEditBudget` (`0..10`), `maxOutputBytes` (default `4800`), `suppressSuccessTrace` (`true`/`false`)
   - `stats`: `true` (returns cumulative sandbox vs context byte/token savings)
   - `resetState`: `true` (clears session `state`) or `resetStats`: `true` (resets telemetry)
2. Report the active mode, active config file path, budgets, and cumulative token savings summary.
