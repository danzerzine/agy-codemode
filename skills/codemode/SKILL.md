---
name: codemode
description: >-
  Orchestrate multi-file refactors, structural code outlines, Git inspections, shell pipelines, and upstream MCP calls inside a single JavaScript/TypeScript CodeMode execution turn with clear Desktop UI labels.
---

# CodeMode v1.4 Orchestration Guide

Use `codemode_runtime` semantic runners (`inspect`, `edit_files`, `run_checks`, `git_ops`, `execute`, plus `search` and `configure`) to collapse multi-turn tool chains into one deterministic, transactional JavaScript/TypeScript program. Always pick the matching semantic tool name and pair multi-step phases with `update_focus` + `title`/`files` so Antigravity Desktop displays clear activity rows instead of a wall of `execute`.

## Core Workflows

### 1. Zero-LSP Structural Mapping + Batched Read
Map large files with `outline()` and `readMany()` in one call instead of 10 sequential `view_file` turns:

```javascript
// Call execute with:
// title: "Map symbols & exports across src/auth", files: ["src/auth"]
const found = await glob({ pattern: "**/*.ts", path: "src/auth" });
const maps = await Promise.all(
  found.matches.slice(0, 15).map((file) => outline(file))
);
state.authMap = maps;
return maps.map((m) => ({ path: m.path, symbols: m.symbols.slice(0, 10) }));
```

### 2. Transactional Multi-File Refactor + Test Verification
All `write`, `edit`, and `multiEdit` operations inside `execute` are backed by an atomic rollback journal (and support `dryRun: true` for unified diff previews):

```javascript
// title: "Rename verifyLegacyToken -> verifySessionToken & run tests"
// files: ["src/token-verifier.ts", "src/index.ts"]
await write({
  path: "src/token-verifier.ts",
  content: "export function verifySessionToken(token: string): boolean {\n  return token.length > 16;\n}\n"
});

await edit({
  path: "src/index.ts",
  oldString: "import { verifyLegacyToken } from './legacy-auth';",
  newString: "import { verifySessionToken } from './token-verifier';"
});

const status = await git.status();
const check = await shell("npm test -- --runInBand");
if (!check.ok) {
  throw new Error("Tests failed — trigger automatic rollback: " + check.stderr.slice(-600));
}
return { branch: status.branch, modified: status.modified, testsOk: check.ok };
```

### 3. Chaining Connected MCP Servers (Including Serena)
```javascript
// title: "Query upstream MCP catalog"
const mcpTools = await search({ namespace: "mcp" });
return mcpTools;
```

See `references/api-reference.md` for complete signatures, `dryRun`, `ifModified` caching, and fuzzy `edit` rules.
