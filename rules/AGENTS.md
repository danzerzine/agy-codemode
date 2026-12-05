# CodeMode Policy (v2.1, Right-Tool-First)

Use **native tools** where they are faster and cheaper, and **\`codemode_runtime\`** where JS batching/filtering genuinely saves tokens:
- **Native tools (\`hybrid\` fast-path)**: 1–3 quick \`read_file\` calls, creating new files (\`write_file\`), 1–2 local \`edit_file\` calls, and a single short \`run_command\`.
- **\`inspect\` (read-only)**: multi-file repo search & filtering (\`grep\`, \`outline\`, \`readSymbol\`, \`readMany\`, \`Promise.all\`), \`git.*\`, safe read-only \`check(cmd)\`, and read-only \`mcp.serena.*\`.
- **\`execute\`**: 3+ file refactors (\`batchEdit\`), noisy test/build runners (\`check\`), and multi-step \`mcp.*\` chains. Keep scripts focused—do not pack unrelated phases into fragile 20 KB scripts.

Rules:
1. **Symbol-first, filter in JS**: never return raw dumps; use \`outline(path)\`, \`readSymbol(path, "Class.method")\`, \`grep(q, { filesOnly: true })\`, and \`check(cmd)\` (collapses passing logs and extracts failure diagnostics).
2. **\`hybrid\` budgets per turn**: 3 direct reads, 2 direct edits, 1 direct \`run_command\`, plus unlimited new-file \`write_file\`. Larger batches route through \`inspect\` / \`execute\`.
3. **Worktrees & 1x quota**: \`cwd\`, \`title\`, and \`files\` auto-inject via hook when omitted; keep \`enable_mcp_tools: true\` and never create \`.agents/agents/*\`.
