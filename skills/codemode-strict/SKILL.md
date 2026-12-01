---
name: codemode-strict
description: >-
  Switch CodeMode enforcement mode between strict (all direct workspace/MCP tool calls blocked by PreToolUse hook, forcing 100% CodeMode execution), smart (allows single calls and nudges on multi-turn streaks), and off.
---

# Toggle CodeMode Enforcement (`/codemode-strict`)

Call `codemode_runtime` -> `configure` to inspect or change how aggressively Antigravity routes tools through CodeMode:

- **`strict` mode** ("all tools in codemode"):
  - Blocks direct calls to `view_file`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`, `list_dir`, `find_by_name`, `grep_search`, `run_command`, `read_url_content`, and upstream `mcp_*` tools via the `PreToolUse` hook, instructing the model to execute them inside `codemode_runtime` -> `execute`.
  - Pair with the bundled `codemode` agent (`/agents` -> `codemode` or `agy --agent codemode`) to also remove raw built-in file/shell tool schemas from the prompt context entirely.
- **`smart` mode** (default):
  - Permits quick single-file reads or single edits directly, while tracking consecutive single-tool turns and injecting a lightweight reminder when multi-step tool chains occur.
- **`off` mode**:
  - Disables hook gating and streak hints while keeping `codemode_runtime` (`execute`, `search`, `configure`) available on demand.

## Action

1. If the user specified a mode (`strict`, `smart`, or `off`) or asked to reset session state, call `configure` on `codemode_runtime` with:
   - `mode`: `"strict"` | `"smart"` | `"off"`
   - `scope`: `"workspace"` (writes `.agents/codemode.json`) or `"global"` (writes `~/.gemini/config/codemode.json`, default `"workspace"`)
   - `resetState`: `true` (only if asked to clear the `state` notebook)
2. Report the active mode, active config file path, and how to switch to the pure `codemode` agent (`agy --agent codemode` or `/agents`).
