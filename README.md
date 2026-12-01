<div align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="agy-codemode logo" />
  <h1>agy-codemode v1.4</h1>
  <p><strong>CodeMode plugin for Google Antigravity</strong> — batch workspace, Git, shell, and MCP calls into one atomic JavaScript/TypeScript turn with rich Desktop UI visibility.</p>

  <p>
    <a href="README.md"><strong>English</strong></a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="docs/architecture.md">Architecture</a> ·
    <a href="skills/codemode/references/api-reference.md">API Reference</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Antigravity-Plugin%20v1.4.0-blue" alt="Antigravity Plugin v1.4.0" />
    <img src="https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white" alt="Node.js 18+" />
    <img src="https://img.shields.io/badge/Dependencies-0-brightgreen" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/License-MIT-yellow" alt="MIT License" />
  </p>
</div>

---

## Highlights in v1.4

- **Clear Antigravity Desktop Activity**: Eliminates opaque `codemode execute` walls via `title` & `files` schema fields, `<1ms` automatic code-to-title synthesis in `PreToolUse`, live MCP `notifications/progress` updates, and a first-line `[CodeMode · <title>]` touched-files digest.
- **`hybrid` Enforcement Mode (Default)**: Permits 1 fast-path read-only call with zero hook denial penalty while gating mutating calls and multi-read chains into `execute`.
- **Atomic File Transactions & `dryRun` Diffs**: Automatically rolls back modified/created files if an `execute` script throws; `dryRun: true` previews unified diffs in memory without touching disk.
- **3-Stage Fuzzy `edit()` + Built-in `outline()`, `readMany()`, `git.*`**: Tolerates whitespace/indentation drift, reports closest line numbers on miss, and maps symbols without external LSP overhead.
- **Leaner Memory & Context**: Binary `Buffer` MCP framing, `server::cwd` multi-worktree pooling with idle TTL reaping, disk tool-schema caching, UTF-8 safe output budgeting, trace deduplication, and `scripts/cli.mjs` (`doctor`, `stats`, `watch`).

---

## Quick Start

```bash
git clone https://github.com/danzerzine/agy-codemode.git ~/.gemini/config/plugins/codemode
node ~/.gemini/config/plugins/codemode/scripts/cli.mjs doctor
node ~/.gemini/config/plugins/codemode/tests/verify-plugin.mjs
```

Monitor live Desktop file/shell actions or view cumulative token savings:

```bash
node ~/.gemini/config/plugins/codemode/scripts/cli.mjs watch
node ~/.gemini/config/plugins/codemode/scripts/cli.mjs stats
```

---

## License

[MIT](LICENSE)
