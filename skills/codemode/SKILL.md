---
name: codemode
description: >-
  Orchestrate multi-file refactors, fan-out codebase searches, shell pipelines, and upstream MCP calls inside a single JavaScript CodeMode execution turn. Use whenever batching multiple tool operations or invoking /codemode.
---

# CodeMode Orchestration Guide

Use `codemode_runtime` (`execute`, `search`, `configure`) to collapse multi-turn tool chains into a single, deterministic JavaScript program.

## Core Workflows

### 1. Fan-Out Discovery & Context Slicing
Instead of calling `grep_search` and `view_file` across 10 separate turns, fan out inside one `execute` script and return only the distilled findings:

```javascript
const hits = await grep({ query: "authenticate", path: "src", includes: "*.ts" });
const uniqueFiles = [...new Set(hits.matches.map((m) => m.file))].slice(0, 12);

const summaries = await Promise.all(
  uniqueFiles.map(async (file) => {
    const doc = await read({ path: file });
    const exports = doc.content
      .split("\n")
      .filter((line) => line.startsWith("export "))
      .slice(0, 15);
    return { file, exports };
  })
);

state.authFiles = uniqueFiles;
return { hitCount: hits.matches.length, summaries };
```

### 2. Single-Call Multi-File Refactor + Verification
Once you know the exact target strings from your discovery call, apply every file creation, edit, cleanup, and test check in **one** `execute` call:

```javascript
await shell({ command: "rm -f src/legacy-auth.ts" });

await write({
  path: "src/token-verifier.ts",
  content: [
    "export function verifyToken(token: string): boolean {",
    "  return token.length > 16;",
    "}",
    ""
  ].join("\n")
});

await edit({
  path: "src/index.ts",
  oldString: "import { legacyVerify } from './legacy-auth';",
  newString: "import { verifyToken } from './token-verifier';"
});

const check = await shell({ command: "npm test -- --runInBand" });
return {
  ok: check.ok,
  exitCode: check.exitCode,
  tail: (check.stdout + "\n" + check.stderr).slice(-1500)
};
```

### 3. Chaining Connected MCP Servers
Discover connected MCP tools lazily with `search` (either as a standalone MCP tool or inside `execute`) and pipe outputs between MCP servers without intermediate LLM round-trips:

```javascript
const githubTools = await search({ namespace: "mcp" });
// Call any discovered upstream MCP server via mcp.<server>.<tool>(args):
// const issues = await mcp.github.list_issues({ owner: "org", repo: "app", state: "open" });
return githubTools;
```

For complete parameter aliases (Antigravity native names, Claude Code names, and OpenCode shorthand) and sandbox limits, read `references/api-reference.md`.
