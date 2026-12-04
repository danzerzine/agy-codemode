---
name: codemode
description: >-
  Batch multi-file discovery, symbol-sliced reads, atomic edits, smart test checks, Git ops, and Serena/MCP calls into a single JavaScript/TypeScript turn with <1 KB context footprint.
---

# CodeMode v2.0 Single-Turn Playbook

Collapse multi-step tool chains into **one** deterministic JavaScript/TypeScript call on `codemode_runtime`:
- **`inspect` (read-only)**: batch `outline()`, `readSymbol()`, `grep({ filesOnly, contextLines })`, `glob()`, `git.*`, and read-only `mcp.serena.*` in a single `Promise.all([...])`.
- **`execute` (transactional pipeline)**: combine `locate -> readSymbol -> batchEdit -> check("npm test") -> git.status()` in **one** atomic turn (auto-rolls back all touched files if any edit, `verifySyntax`, or test throws).

Pair multi-step phases with Antigravity `update_focus` and pass concise `title` + `files` (auto-inferred by `PreToolUse` if omitted). Never emit parallel `inspect`/`execute` calls in the same turn — merge them with `Promise.all([...])`.

## 4 Canonical Single-Turn Recipes

### 1. Structural Map + Exact Symbol Slice (`inspect`)
`outline()` extracts classes, class methods, functions, arrow functions, and `line..endLine` boundaries; `readSymbol()` reads only the target method with line numbers:

```javascript
// inspect({ title: "Map auth module & read TokenService.verify", files: ["src/auth"] })
const { matches } = await glob("**/*.ts", { path: "src/auth" });
const maps = await Promise.all(matches.slice(0, 12).map((f) => outline(f)));
const target = await readSymbol("src/auth/token.ts", "TokenService.verify");
state.authSymbols = maps.map((m) => ({ path: m.path, symbols: m.symbols.map((s) => `${s.name}:${s.line}-${s.endLine}`) }));
return { files: state.authSymbols, method: target.content };
```

### 2. Context-Aware Search Without Follow-Up Reads (`inspect`)
Use `filesOnly: true` to list candidate paths or `contextLines: 2` to inspect surrounding code in one shot:

```javascript
// inspect({ title: "Find legacy token callers with surrounding lines" })
const hits = await grep("verifyLegacyToken", { path: "src", isRegex: false, contextLines: 2 });
return { count: hits.count, samples: hits.matches.slice(0, 10).map((m) => ({ file: m.file, line: m.line, ctx: m.context })) };
```

### 3. Atomic Multi-File Refactor + Smart Verification (`execute`)
`batchEdit()` groups replacements per file atomically, `verifySyntax: true` guards against broken brackets/imports, and `check()` strips passing test spam while extracting `{ file, line, message }` diagnostics + tail on failure:

```javascript
// execute({ title: "Rename verifyLegacyToken -> verifySessionToken & run tests", verifySyntax: true })
const { files } = await grep("verifyLegacyToken", { path: "src", isRegex: false, filesOnly: true });
const patch = await batchEdit(
  files.map((path) => ({
    path,
    oldString: "verifyLegacyToken",
    newString: "verifySessionToken",
    replaceAll: true
  }))
);
const test = await check("npm test -- --runInBand");
if (!test.ok) {
  throw new Error(`Tests failed — rollback triggered:\n${JSON.stringify(test.diagnostics)}\n${test.tail}`);
}
return { edited: patch.filesEdited, replacements: patch.totalReplacements, summary: test.summary };
```

### 4. Serena LSP References -> Atomic Edit -> Check (`execute`)
Upstream MCP JSON responses expose `res.structured` directly without 2x `text`/`raw` duplication:

```javascript
// execute({ title: "Update symbol callers via Serena + verify build" })
const sym = await mcp.serena.find_symbol({ name_path_pattern: "AuthService/verify", include_body: true });
const refs = await mcp.serena.find_referencing_symbols({ name_path: "AuthService/verify", relative_path: "src/auth.ts" });
const build = await check("npx tsc --noEmit");
return { symbol: sym.structured, refCount: refs.structured?.length ?? 0, typecheck: build };
```

## Radical Token-Saving Rules
- **Project before returning (`< 1 KB` target)**: never `return await read(path)` on `> 150`-line files or `return await shell(cmd)` on noisy test suites — use `readSymbol()`, `read(path, { startLine, endLine })`, and `check()`.
- **Reuse `state` & `ifModified` cache**: save symbol maps in `state.*` across turns; pass `ifModified: true` to `read()` to short-circuit unchanged files (`{ unchanged: true }`).
- **Compact MCP discovery**: `await search({ namespace: "mcp" })` returns a lightweight tool index; pass `query: "symbol"` or `await describe("mcp.serena.find_symbol")` only for specific TypeScript signatures.

See `references/api-reference.md` for full signatures, `dryRun` diff previews, and fuzzy `edit` rules.
