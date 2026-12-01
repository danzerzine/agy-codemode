---
name: codemode-strict
description: >-
  Switch CodeMode enforcement mode between hybrid (fast-path single read + enforced batching), strict (100% CodeMode gating), smart (streak nudges), and off, or inspect context-savings telemetry.
---

# Configure CodeMode Enforcement & Telemetry (`/codemode-strict`)

Call `codemode_runtime` -> `configure` to inspect or update how Antigravity routes tools through CodeMode (all modes run on the standard `1x` Antigravity agent without custom `4x` agent profiles):

- **`hybrid` mode** *(default in v1.4)*:
  - Allows `1` fast-path direct read-only call (`hybridReadBudget: 1`) without hook-denial overhead, while immediately gating mutating tools and multi-step read chains (`2+` reads) into `codemode_runtime` (`inspect`, `edit_files`, `run_checks`, `git_ops`, or `execute`).
- **`strict` mode**:
  - Blocks all direct calls to `view_file`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`, `list_dir`, `find_by_name`, `grep_search`, `run_command`, `read_url_content`, and upstream `mcp_*` tools via `PreToolUse`, requiring execution inside `codemode_runtime` -> `execute`. Automatically relaxes for MCP-less read-only subagents.
- **`smart` mode**:
  - Permits direct tool calls and injects a reminder on `PreInvocation` when consecutive tool streaks exceed `streakThreshold` (default `2`).
- **`off` mode**:
  - Disables hook gating while keeping `codemode_runtime` available on demand.

## Action

1. Call `configure` on `codemode_runtime` with the requested options:
   - `mode`: `"hybrid"` | `"strict"` | `"smart"` | `"off"`
   - `scope`: `"workspace"` (`.agents/codemode.json`) or `"global"` (`~/.gemini/config/codemode.json`)
   - `stats`: `true` (returns cumulative sandbox vs context byte/token savings)
   - `resetState`: `true` (clears session `state`) or `resetStats`: `true` (resets telemetry)
2. Report the active mode, active config file path, and cumulative token savings summary.
