import moduleBuiltin from "node:module";

/**
 * Strips TypeScript type syntax from a script body so LLM-authored scripts
 * containing type annotations (`: string`, `interface Foo {}`, `type Bar = ...`,
 * `as const`, `satisfies Foo`, template interpolations `${x as string}`)
 * run cleanly in Node.js 18+ without external dependencies.
 * Uses native `module.stripTypeScriptTypes` automatically on Node >= 22.6.
 */
export function stripTypeScript(source) {
  if (typeof source !== "string" || source.length === 0) {
    return "";
  }

  if (typeof moduleBuiltin.stripTypeScriptTypes === "function") {
    try {
      const wrapped = `async function __cm_wrap__() {\n${source}\n}\n`;
      const stripped = moduleBuiltin.stripTypeScriptTypes(wrapped, { mode: "strip" });
      const startIdx = stripped.indexOf("{\n");
      const endIdx = stripped.lastIndexOf("\n}");
      if (startIdx !== -1 && endIdx > startIdx) {
        return stripped.slice(startIdx + 2, endIdx);
      }
    } catch {
      // Fall back to lightweight lexer-aware stripper below
    }
  }

  return fallbackStripTypeScript(source);
}

function stripTemplateInterpolations(tplLiteral) {
  // Recursively strip TypeScript inside `${ ... }` spans while keeping static template chunks intact
  let out = "`";
  let i = 1;
  const end = tplLiteral.length - 1; // assuming closing backtick
  const hasClosing = tplLiteral.endsWith("`") && tplLiteral.length >= 2;
  const limit = hasClosing ? end : tplLiteral.length;

  while (i < limit) {
    if (tplLiteral[i] === "\\") {
      out += tplLiteral.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (tplLiteral[i] === "$" && tplLiteral[i + 1] === "{") {
      let j = i + 2;
      let depth = 1;
      while (j < limit && depth > 0) {
        const ch = tplLiteral[j];
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
          const q = ch;
          j++;
          while (j < limit) {
            if (tplLiteral[j] === "\\") {
              j += 2;
              continue;
            }
            if (tplLiteral[j] === q) {
              j++;
              break;
            }
            j++;
          }
          continue;
        }
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
        j++;
      }
      const exprBody = tplLiteral.slice(i + 2, j - 1);
      out += "${" + fallbackStripTypeScript(exprBody) + "}";
      i = j;
      continue;
    }
    out += tplLiteral[i];
    i++;
  }

  if (hasClosing) out += "`";
  return out;
}

function fallbackStripTypeScript(code) {
  const placeholders = [];
  let masked = "";
  let i = 0;
  const n = code.length;

  const stash = (segment) => {
    const id = `\x00__CM_LIT_${placeholders.length}__\x00`;
    placeholders.push(segment);
    return id;
  };

  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      let end = code.indexOf("\n", i + 2);
      if (end === -1) end = n;
      masked += stash(code.slice(i, end));
      i = end;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      let end = code.indexOf("*/", i + 2);
      end = end === -1 ? n : end + 2;
      masked += stash(code.slice(i, end));
      i = end;
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      masked += stash(code.slice(i, j));
      i = j;
      continue;
    }

    // Template literal (recursively strip TS inside `${...}` before stashing)
    if (ch === "`") {
      let j = i + 1;
      let depth = 0;
      let hasInterp = false;
      while (j < n) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === "$" && code[j + 1] === "{") {
          hasInterp = true;
          depth++;
          j += 2;
          continue;
        }
        if (depth > 0 && code[j] === "{") {
          depth++;
          j++;
          continue;
        }
        if (depth > 0 && code[j] === "}") {
          depth--;
          j++;
          continue;
        }
        if (depth === 0 && code[j] === "`") {
          j++;
          break;
        }
        j++;
      }
      const rawTpl = code.slice(i, j);
      masked += stash(hasInterp ? stripTemplateInterpolations(rawTpl) : rawTpl);
      i = j;
      continue;
    }

    masked += ch;
    i++;
  }

  // 1. Strip standalone `interface Name { ... }` blocks
  masked = stripBalancedKeywordBlocks(
    masked,
    /\b(?:export\s+)?interface\s+[A-Za-z_$][\w$]*(?:\s*<[^>{]*>)?\s*(?:extends\s+[^{]+)?\{/g
  );

  // 2. Strip standalone `type Name = ...;` declarations (single-line and object-type blocks)
  masked = stripBalancedKeywordBlocks(
    masked,
    /^[ \t]*(?:export\s+)?type\s+[A-Za-z_$][\w$]*(?:<[^>=]*>)?\s*=\s*\{/gm,
    true
  );
  masked = masked.replace(
    /^[ \t]*(?:export\s+)?type\s+[A-Za-z_$][\w$]*(?:<[^>=]*>)?\s*=\s*[^;\n]+;?[ \t]*$/gm,
    ""
  );

  // 3. Strip `as const`, `satisfies Type`, and chained `as unknown as Type` casts
  const typeExprPattern =
    "(?:any|unknown|never|string|number|boolean|object|void|null|undefined|Record<[^>]+>|Array<[^>]+>|Promise<[^>]+>|Partial<[^>]+>|Readonly<[^>]+>|[A-Z][\\w$]*(?:<[^>]+>)?(?:\\[\\])*)";
  const castRe = new RegExp(`\\b(?:as|satisfies)\\s+${typeExprPattern}\\b`, "g");
  masked = masked.replace(/\bas\s+const\b/g, "");
  // Run twice to peel chained `as unknown as TargetType`
  masked = masked.replace(castRe, "");
  masked = masked.replace(castRe, "");

  // 4. Strip explicit generic type arguments on function calls: `fn<MyType>(...)`
  masked = masked.replace(
    /\b([A-Za-z_$][\w$]*)\s*<(?:string|number|boolean|any|unknown|Record<[^>]+>|Array<[^>]+>|[A-Z][\w$]*(?:\[\])?)(?:\s*,\s*(?:string|number|boolean|any|unknown|[A-Z][\w$]*(?:\[\])?))*>\s*(?=\()/g,
    "$1"
  );

  // 5. Strip variable declarations' type annotations: `const x: Type =` -> `const x =`
  masked = masked.replace(
    /\b(const|let|var)\s+([A-Za-z_$][\w$]*|\{[^{}=]+\}|\[[^[\]=]+\])\s*:\s*(?:[A-Za-z_$][\w$.<>[\]|&\s]*|\{[^{}=]*\})(?=\s*=)/g,
    "$1 $2"
  );

  // 6. Strip parameter & function/arrow return annotations
  masked = masked.replace(
    /(\([^{};=\n]*?\))\s*:\s*[A-Za-z_$][\w$.<>[\]|&\s]*(?=\s*(?:=>|\{))/g,
    "$1"
  );
  masked = masked.replace(
    /([,(]\s*(?:[A-Za-z_$][\w$]*|\{[^{}:]+\}))\??\s*:\s*(?:string|number|boolean|any|unknown|void|never|object|Record<[^,)>]+>|Array<[^,)>]+>|Promise<[^,)>]+>|[A-Z][\w$]*(?:<[^,)>]+>)?)(?:\[\])*(?=\s*[,)=])/g,
    "$1"
  );

  // Restore stashed literals
  return masked.replace(/\x00__CM_LIT_(\d+)__\x00/g, (_, idx) => placeholders[Number(idx)]);
}

function stripBalancedKeywordBlocks(text, headerRegex, swallowTrailingSemi = false) {
  let out = "";
  let lastIndex = 0;
  headerRegex.lastIndex = 0;
  let match;
  while ((match = headerRegex.exec(text)) !== null) {
    out += text.slice(lastIndex, match.index);
    let idx = match.index + match[0].length;
    let depth = 1;
    while (idx < text.length && depth > 0) {
      if (text[idx] === "{") depth++;
      else if (text[idx] === "}") depth--;
      idx++;
    }
    if (swallowTrailingSemi) {
      while (idx < text.length && (text[idx] === " " || text[idx] === "\t")) idx++;
      if (text[idx] === ";") idx++;
    }
    lastIndex = idx;
    headerRegex.lastIndex = idx;
  }
  out += text.slice(lastIndex);
  return out;
}
