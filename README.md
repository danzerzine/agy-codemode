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

## Benchmarks (Independent A/B Evaluation)

Evaluated in isolated Git worktrees comparing `hybrid` mode (default, zero-denial 2-turn compression) against a clean baseline with CodeMode disabled (`control_clean`), using raw transcript token/cost accounting and a blind cross-family pairwise diff judge:

### 6-Task Representative Suite (12 runs across Go, Python, TypeScript/Bun)

| Metric | Baseline (no plugin) | CodeMode `hybrid` | Delta |
|---|---:|---:|---:|
| **Pass rate** | `5/6` (83.3%) | `5/6` (83.3%) | parity |
| **Total cost** | `$0.1330` | `$0.0868` | **−34.8%** |
| **Cost / solved task** | `$0.0266` | `$0.0174` | **−34.6%** |
| **Uncached input tokens** | `438,338` | `262,485` | **−40.1%** |
| **Cache-read tokens** | `2,119,972` | `1,162,836` | **−45.1%** |
| **Output tokens** | `59,109` | `49,946` | **−15.5%** |
| **Turns (p50 / total)** | `11.0` / `65` | `7.0` / `45` | **−36.4% / −30.8%** |
| **Wall-clock (p50 / total)** | `73.8s` / `435.2s` | `58.2s` / `357.9s` | **−21.1% / −17.8%** |
| **Tool calls** | `85` | `39` | **−54.1%** |
| **Gate denials / rollbacks** | `0 / 0` | `0 / 0` | zero friction |
| **Blind diff judge** | `1` win | **`2` wins** (`1` tie, `1` split) | **2–1** |

<details>
<summary>Per-task breakdown &amp; 2-repeat confirmation</summary>

| Task | Pass | Turns | Wall-clock | Cost (USD) |
|---|---|---:|---:|---:|
| Go bugfix + unit test | `PASS → PASS` | `12 → 7` | `65.6s → 76.0s` | `$0.0220 → $0.0111` (**−49.8%**) |
| Python analytics fix | `PASS → PASS` | `15 → 13` | `113.3s → 96.7s` | `$0.0290 → $0.0256` (**−11.9%**) |
| TS/Bun CLI feature A | `PASS → PASS` | `14 → 7` | `90.9s → 54.4s` (**−40.2%**) | `$0.0296 → $0.0142` (**−52.0%**) |
| TS/Bun CLI feature B | `FAIL → FAIL` | `10 → 6` | `82.1s → 62.0s` (**−24.5%**) | `$0.0234 → $0.0154` (**−34.2%**) |
| Python validator guard + test | `PASS → PASS` | `9 → 7` | `58.9s → 45.6s` (**−22.6%**) | `$0.0195 → $0.0125` (**−35.9%**) |
| Go+Python codebase audit | `PASS → PASS` | `5 → 5` | `24.5s → 23.2s` | `$0.0094 → $0.0080` (**−14.9%**) |

On a 2-repeat run of the 3-task core suite (12 runs), `hybrid` achieved `6/6` (100%) vs `5/6` (83.3%) pass rate, **−33.0%** cost per solved task (`$0.0199` vs `$0.0297`), **−20.2%** total wall-clock (`501.0s` vs `627.8s`), and **3–0** blind judge wins.

</details>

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
