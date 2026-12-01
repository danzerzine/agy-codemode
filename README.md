<div align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="agy-codemode logo" />
  <h1>agy-codemode</h1>
  <p><strong>CodeMode plugin for Google Antigravity</strong> — batch workspace, shell, and MCP tool calls into a single isolated JavaScript/TypeScript execution turn.</p>

  <p>
    <a href="README.md"><strong>English</strong></a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="docs/architecture.md">Architecture</a> ·
    <a href="skills/codemode/references/api-reference.md">API Reference</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Antigravity-Plugin%20v1.3.1-blue" alt="Antigravity Plugin v1.3.1" />
    <img src="https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white" alt="Node.js 18+" />
    <img src="https://img.shields.io/badge/Dependencies-0-brightgreen" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/License-MIT-yellow" alt="MIT License" />
  </p>
</div>

---

## Why agy-codemode?

Inspired by [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode), `@opencode/codemode`, and `cc-codemod`, **agy-codemode** wraps all workspace file/search/shell tools and connected upstream MCP servers into a single programmable `codemode_runtime` MCP server for **Google Antigravity** (App, `agy` CLI, and IDE).

Instead of burning 15–30 sequential LLM turns on `read_file` → `grep_search` → `edit_file` → `run_command` (where every step re-sends the full conversation history and dumps raw stdout/file contents into context), the agent runs the entire pipeline **in one `execute` call**. Intermediate data stays inside the isolated `node:vm` sandbox, and only a compact result is returned to the model.

- **Standard 1x quota rate**: runs on Antigravity's default agent via rules + lifecycle hooks (no 4x custom agent profiles).
- **Zero external dependencies**: pure Node.js 18+ (`node:vm`, `node:fs`, `node:child_process`).
- **Automatic upstream MCP bridging**: discovers and exposes other connected MCP servers (e.g., Serena LSP) as `mcp.<server>.<tool>(...)` inside `execute`.
- **Swarm & Git worktree ready**: automatically injects `cwd` from active workspace/worktree and relaxes `strict` mode for read-only subagents.

---

## Quick Start

### 1. Install the plugin

Clone directly into your Antigravity plugins directory:

```bash
git clone https://github.com/danzerzine/agy-codemode.git ~/.gemini/config/plugins/codemode
```

Restart Google Antigravity (or reload plugins in the Plugins Manager).

### 2. Verify installation

Run the built-in end-to-end verification suite (7 checks):

```bash
node ~/.gemini/config/plugins/codemode/tests/verify-plugin.mjs
```

---

## Example: Multi-File Refactor in 1 Turn

Instead of 10+ separate tool calls, the agent executes one JavaScript/TypeScript program:

```ts
// 1. Find all references in parallel with file inspection
const refs = await grep({ query: "verifyLegacyToken", path: "src" });
const files = [...new Set(refs.matches.map(m => m.file))];

// 2. Edit every matching file in parallel
const edits = await Promise.all(
  files.map(file =>
    edit({
      path: file,
      oldString: "verifyLegacyToken",
      newString: "verifySessionToken",
      replaceAll: true
    })
  )
);

// 3. Run tests and return only a compact summary
const testRes = await shell("npm test -- --runInBand");
return {
  updatedFiles: edits.length,
  testsPassed: testRes.ok,
  tail: testRes.stdout.split("\n").slice(-10).join("\n")
};
```

---

## Enforcement Modes (`/codemode-strict`)

Control how aggressively `PreToolUse` / `PostToolUse` hooks route calls through CodeMode via `codemode_runtime` → `configure` or the `/codemode-strict` skill:

| Mode | Behavior |
| :--- | :--- |
| **`strict`** *(default)* | Blocks direct calls to raw workspace/shell/MCP tools in `PreToolUse`, requiring execution inside `codemode_runtime` → `execute`. Read-only subagents without `codemode_runtime` automatically fall back to built-in read tools. |
| **`smart`** | Allows single ad-hoc tool calls; nudges the model toward `execute` once a multi-turn tool streak exceeds `streakThreshold` (default: `2`). |
| **`off`** | Disables hook enforcement while keeping `codemode_runtime` available on demand. |

Configuration can be set globally (`~/.gemini/config/codemode.json`) or per repository (`.agents/codemode.json`).

---

## Available Globals Inside `execute`

| Global | Description |
| :--- | :--- |
| `read(path \| opts)` | Read file contents with optional `startLine` / `endLine` |
| `write({ path, content, overwrite? })` | Create or overwrite a file |
| `edit({ path, oldString, newString, replaceAll? })` | Replace text in a file |
| `multiEdit({ path, edits })` | Apply multiple edits to a single file |
| `list(path? \| opts)` | List directory entries (optional `recursive`, `maxDepth`) |
| `glob(pattern \| opts)` | Find files by glob pattern |
| `grep({ query, path?, isRegex?, ... })` | Search text or regex across files |
| `shell(cmd \| opts)` | Run a shell command with `timeoutMs` and `cwd` |
| `fetch(url \| opts)` | HTTP requests returning `{ status, ok, text, json }` |
| `mcp.<server>.<tool>(args)` | Call any connected upstream MCP server |
| `search({ query?, namespace? })` | Inspect available built-in and upstream MCP tools |
| `state` | Session-scoped JSON notebook persisted across `execute` calls (up to 1 MB) |

Full signatures and aliases are documented in [API Reference](skills/codemode/references/api-reference.md).

---

## Plugin Layout

| Component | Path | Purpose |
| :--- | :--- | :--- |
| **Manifest** | `plugin.json` | Antigravity plugin metadata |
| **MCP Server** | `mcp_config.json`, `scripts/mcp-server.mjs` | Local stdio MCP server (`execute`, `search`, `configure`) |
| **Sandbox Engine** | `scripts/lib/engine.mjs`, `ts-strip.mjs` | Isolated `node:vm` compartment + lightweight TS stripping |
| **MCP Bridge** | `scripts/lib/mcp-bridge.mjs` | Auto-discovery and bridging of upstream MCP servers (incl. Serena) |
| **Lifecycle Hooks** | `hooks.json`, `scripts/hooks-handler.mjs` | `PreInvocation`, `PreToolUse`, `PostToolUse` enforcement & worktree `cwd` injection |
| **Agent Policy** | `rules/AGENTS.md` | Instructions loaded into the standard 1x agent & subagents |
| **Skills** | `skills/codemode/`, `skills/codemode-strict/` | `/codemode` and `/codemode-strict` workflows |
| **Tests** | `tests/verify-plugin.mjs` | 7-part end-to-end verification suite |

---

## License

[MIT](LICENSE)
