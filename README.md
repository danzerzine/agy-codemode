<div align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="agy-codemode logo" />
  <h1>agy-codemode v2.0.0</h1>
  <p><strong>Token-first CodeMode plugin for Google Antigravity</strong> — collapse workspace discovery, symbol-sliced reads, multi-file edits, test checks, Git, and MCP calls into a single atomic JS/TS turn.</p>

  <p>
    <a href="README.md"><strong>English</strong></a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="docs/architecture.md">Architecture</a> ·
    <a href="skills/codemode/references/api-reference.md">API Reference</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>

  <p><code>Antigravity Plugin v2.0.0</code> · <code>Node.js 18+</code> · <code>0 Dependencies</code> · <code>MIT</code></p>
</div>

---

## Highlights in v2.0

- **Single-Turn Pipeline Architecture (`inspect` + `execute`)**: Cuts `tools/list` schema footprint in half while steering models to combine `locate -> readSymbol -> batchEdit -> check` in **one** atomic call instead of splitting read/edit/test across multiple turns (legacy `edit_files`, `run_checks`, and `git_ops` aliases remain supported on `tools/call`).
- **Declarative Batch Primitives**:
  - `outline()` now extracts **JS/TS class methods**, arrow functions, and exact `line..endLine` boundaries.
  - `readSymbol(path, "Class.method")` reads only the target method/function with line numbers.
  - `grep(query, { filesOnly: true, contextLines: 2 })` avoids follow-up `readMany()` turns.
  - `batchEdit([...])` applies fuzzy-aware replacements across N files atomically with a compact digest.
  - `check("npm test")` strips passing test spam and extracts structured `{ file, line, message }` diagnostics + tail on failure.
- **Zero 2x Serialization Bloat & Head+Tail Output Slicing**: Non-enumerable `.text`/`.absolutePath` getters cut `read`/`readMany`, `fetch`, and JSON MCP/Serena return payloads by **50%+**; `utf8HeadTailSlice` preserves trailing stack traces on truncation; `verifySyntax: true` auto-rolls back broken JS/TS/JSON edits.

---

## Quick Start

```bash
git clone https://github.com/danzerzine/agy-codemode.git ~/.gemini/config/plugins/codemode
node ~/.gemini/config/plugins/codemode/scripts/cli.mjs doctor
node ~/.gemini/config/plugins/codemode/tests/verify-plugin.mjs
node ~/.gemini/config/plugins/codemode/tests/benchmark.mjs
```

Monitor live Desktop file/shell actions or view cumulative token savings:

```bash
node ~/.gemini/config/plugins/codemode/scripts/cli.mjs watch
node ~/.gemini/config/plugins/codemode/scripts/cli.mjs stats
```

---

## License

[MIT](LICENSE)
