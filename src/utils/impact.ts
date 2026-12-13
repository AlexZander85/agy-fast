import { promises as fs } from "node:fs";
import path from "node:path";
import {
  extractSymbolsFromLines,
  type SymbolEntry,
} from "../tools/outliners/index.js";
import { execBinaryAsync, withNonInteractiveGitEnv } from "./exec-utils.js";
import {
  decodeTextBuffer,
  isLikelyBinary,
  resolvePath,
  toPosixPath,
} from "./fs-utils.js";
import {
  GRAPH_CODE_EXTS,
  JS_TS_EXTS,
  extractLocalAliasesForSymbols,
  getWorkspaceModuleResolver,
  isInsideDir,
  stripCommentsPreservingStrings,
  type WorkspaceModuleResolver,
} from "./module-graph.js";
import { formatDidYouMeanSuffix } from "./path-suggest.js";
import {
  buildSymbolRegexPattern,
  findGitCoChanges,
  findMatchingTests,
  findReverseImporterDetails,
  isCommentLine,
  isTestFilePath,
  type RenderedSmartSection,
  type SmartFileMatches,
} from "./smart-search.js";
import { splitSymbolShorthandSpec } from "./symbol-shorthand.js";
import { getCachedOutline, setCachedOutline } from "./workspace-cache.js";

type ImpactHitRole = "import" | "call" | "type" | "ident" | "comment";

const DOCS_PATH_RE =
  /(?:^|\/)(?:docs?|documentation)\/|\.(?:md|mdx|markdown|rst|txt)$|(?:^|\/)(?:README|CHANGELOG|CONTRIBUTING|LICENSE)(?:\.[^/]+)?$/i;
const isDocsFilePath = (rel: string): boolean => DOCS_PATH_RE.test(rel);

const IMPACT_IMPORT_RE =
  /^(?:import\b|export\s+(?:type\s+)?\{|export\s+\*|from\s+\S+\s+import\b|(?:pub(?:\([^)]*\))?\s+)?use\s+|(?:module\.)?exports\b|#include\b)|\brequire\s*\(/;

function createImpactRoleClassifier(unionPattern: string): (relPath: string, lineText: string) => ImpactHitRole {
  const callRe = new RegExp(`(?:^|[^A-Za-z0-9_$])${unionPattern}\\s*(?:<[^>()]{1,60}>)?\\s*\\(`);
  const typeRe = new RegExp(
    `(?:\\)\\s*:\\s*(?:readonly\\s+)?${unionPattern}(?![A-Za-z0-9_$])|[A-Za-z_$][A-Za-z0-9_$]*<\\s*(?:readonly\\s+)?${unionPattern}(?![A-Za-z0-9_$])|\\b(?:extends|implements|as|impl|instanceof)\\s+${unionPattern}(?![A-Za-z0-9_$])|->\\s*${unionPattern}(?![A-Za-z0-9_$]))`,
  );
  return (rel, line) => {
    const t = line.trim();
    if (!t || isCommentLine(t, rel) || isDocsFilePath(rel)) return "comment";
    if (IMPACT_IMPORT_RE.test(t)) return "import";
    if (callRe.test(t)) return "call";
    if (typeRe.test(t)) return "type";
    return "ident";
  };
}

const bLen = (s: string): number => Buffer.byteLength(s, "utf8");
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_SHOW_BYTES = 512 * 1024;
const MAX_DIFF_FILES = 12;
const MAX_CONE_READ_FILES = 600;
const MAX_TOTAL_CONCURRENT_READS = 16;

export type StructuralChangeKind =
  | "SIGNATURE_CHANGED"
  | "BODY_ONLY_CHANGED"
  | "COSMETIC";

export interface StructuralDiffResult {
  fileKind: StructuralChangeKind;
  symbolKinds: Map<string, StructuralChangeKind>;
  addedSymbols: string[];
  removedSymbols: string[];
}

const HASH_COMMENT_EXTS = new Set([
  ".py",
  ".pyi",
  ".sh",
  ".bash",
  ".zsh",
  ".rb",
  ".yaml",
  ".yml",
  ".tf",
  ".tfvars",
  ".hcl",
  ".gd",
]);
const INDENT_SENSITIVE_EXTS = new Set([".py", ".pyi", ".yaml", ".yml", ".gd"]);
const PYTHON_LIKE_EXTS = new Set([".py", ".pyi", ".gd"]);

const TYPE_SYMBOL_KINDS = new Set([
  "class",
  "interface",
  "type",
  "struct",
  "enum",
  "trait",
  "record",
  "protocol",
  "union",
]);
const CONTRACT_ONLY_KINDS = new Set([
  "interface",
  "type",
  "enum",
  "struct",
  "trait",
  "record",
  "protocol",
  "union",
]);
const CONTAINER_KINDS = new Set(["class", "impl", "namespace", "mod"]);
const CALLABLE_KINDS = new Set(["function", "method", "fn", "constructor", "component"]);
const SKIP_ROLLUP_METHODS = new Set([
  "constructor",
  "toString",
  "valueOf",
  "toJSON",
  "Symbol",
  "__init__",
  "__str__",
  "__repr__",
]);
const INTERFACE_METHOD_CONTROL_KW = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "else",
  "return",
  "throw",
  "new",
  "function",
  "class",
  "interface",
  "type",
  "enum",
  "const",
  "let",
  "var",
  "import",
  "export",
  "readonly",
  "get",
  "set",
]);
const SAFE_SPACE_DELIMS = new Set(["(", ")", "[", "]", "{", "}", ",", ";", ":"]);

export function formatStructuralChangeBadge(kind: StructuralChangeKind): string {
  if (kind === "SIGNATURE_CHANGED") return "[SIGNATURE_CHANGED]";
  if (kind === "BODY_ONLY_CHANGED") return "[BODY_ONLY]";
  return "[COSMETIC]";
}

function stripHashCommentsPreservingStrings(content: string): string {
  let out = "";
  const len = content.length;
  let i = 0;
  while (i < len) {
    const ch = content[i]!;
    if (
      (ch === '"' && content[i + 1] === '"' && content[i + 2] === '"') ||
      (ch === "'" && content[i + 1] === "'" && content[i + 2] === "'")
    ) {
      const triple = content.slice(i, i + 3);
      out += triple;
      i += 3;
      while (i < len) {
        if (content[i] === "\\" && i + 1 < len) {
          out += content[i]! + content[i + 1]!;
          i += 2;
          continue;
        }
        if (content.startsWith(triple, i)) {
          out += triple;
          i += 3;
          break;
        }
        out += content[i]!;
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = content[i]!;
        if (c === "\\" && i + 1 < len) {
          out += c + content[i + 1]!;
          i += 2;
          continue;
        }
        out += c;
        i += 1;
        if (c === quote || c === "\n") break;
      }
      continue;
    }
    if (ch === "#") {
      while (i < len && content[i] !== "\n") i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripSqlCommentsPreservingStrings(content: string): string {
  let out = "";
  const len = content.length;
  let i = 0;
  while (i < len) {
    const ch = content[i]!;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = content[i]!;
        out += c;
        i += 1;
        if (c === quote) {
          if (content[i] === quote) {
            out += content[i]!;
            i += 1;
            continue;
          }
          break;
        }
      }
      continue;
    }
    if (ch === "-" && content[i + 1] === "-") {
      while (i < len && content[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && content[i + 1] === "*") {
      i += 2;
      while (i < len && !(content[i] === "*" && content[i + 1] === "/")) {
        if (content[i] === "\n") out += "\n";
        i += 1;
      }
      if (i + 1 < len) i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function collapseSpacesOutsideStrings(text: string, allowBacktick: boolean): string {
  let out = "";
  const len = text.length;
  let i = 0;
  let pendingSpace = false;
  let lastNonSpace = "";

  const flushSpaceIfNeeded = (nextChar: string): void => {
    if (!pendingSpace) return;
    pendingSpace = false;
    if (out.length === 0) return;
    if (SAFE_SPACE_DELIMS.has(lastNonSpace) || SAFE_SPACE_DELIMS.has(nextChar)) return;
    out += " ";
  };

  while (i < len) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pendingSpace = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || (allowBacktick && ch === "`")) {
      flushSpaceIfNeeded(ch);
      const quote = ch;
      if (
        !allowBacktick &&
        (quote === '"' || quote === "'") &&
        text[i + 1] === quote &&
        text[i + 2] === quote
      ) {
        const triple = text.slice(i, i + 3);
        out += triple;
        i += 3;
        while (i < len) {
          if (text[i] === "\\" && i + 1 < len) {
            out += text[i]! + text[i + 1]!;
            i += 2;
            continue;
          }
          if (text.startsWith(triple, i)) {
            out += triple;
            i += 3;
            break;
          }
          out += text[i]!;
          i += 1;
        }
        lastNonSpace = quote;
        continue;
      }
      out += ch;
      i += 1;
      while (i < len) {
        const c = text[i]!;
        if (c === "\\" && i + 1 < len) {
          out += c + text[i + 1]!;
          i += 2;
          continue;
        }
        out += c;
        i += 1;
        if (c === quote) break;
        if (quote !== "`" && c === "\n") break;
      }
      lastNonSpace = quote;
      continue;
    }
    flushSpaceIfNeeded(ch);
    out += ch;
    lastNonSpace = ch;
    i += 1;
  }
  return out.trim();
}

/**
 * Strips comments and normalizes whitespace outside string literals in O(N) time
 * so cosmetic edits (comments, blank lines, formatting) hash identically while
 * string literal edits and indentation changes in Python/YAML remain significant.
 */
export function normalizeCodeForStructuralDiff(content: string, filePath: string): string {
  const clean = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const unix = clean.replace(/\r\n/g, "\n");
  const base = path.posix.basename(filePath.replace(/\\/g, "/")).toLowerCase();
  const ext = path.posix.extname(base);
  const isDockerfile =
    base === "dockerfile" ||
    base.startsWith("dockerfile.") ||
    base === "containerfile" ||
    base.startsWith("containerfile.");

  let stripped: string;
  if (isDockerfile || HASH_COMMENT_EXTS.has(ext)) {
    stripped = stripHashCommentsPreservingStrings(unix);
  } else if (ext === ".sql") {
    stripped = stripSqlCommentsPreservingStrings(unix);
  } else {
    stripped = stripCommentsPreservingStrings(unix, JS_TS_EXTS.has(ext));
  }

  if (INDENT_SENSITIVE_EXTS.has(ext)) {
    const outLines: string[] = [];
    for (const rawLine of stripped.split("\n")) {
      const m = /^([ \t]*)(.*)$/.exec(rawLine);
      const indent = m?.[1] ?? "";
      const body = collapseSpacesOutsideStrings(m?.[2] ?? "", false);
      if (!body) continue;
      outLines.push(`${indent}${body}`);
    }
    return outLines.join("\n");
  }

  return collapseSpacesOutsideStrings(stripped, ext !== ".sql" && !HASH_COMMENT_EXTS.has(ext));
}

function stripGenericSuffix(name: string): string {
  const idx = name.search(/[<[]/);
  return idx === -1 ? name.trim() : name.slice(0, idx).trim();
}

function toSnakeCase(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

function isFactoryForType(candidateName: string, typeName: string): boolean {
  if (!candidateName || candidateName === typeName) return false;
  if (
    candidateName === `New${typeName}` ||
    candidateName === `new${typeName}` ||
    candidateName === `create${typeName}` ||
    candidateName === `Create${typeName}` ||
    candidateName === `make${typeName}` ||
    candidateName === `Make${typeName}` ||
    candidateName === `build${typeName}` ||
    candidateName === `Build${typeName}`
  ) {
    return true;
  }
  const snake = toSnakeCase(typeName);
  return (
    candidateName === `new_${snake}` ||
    candidateName === `create_${snake}` ||
    candidateName === `make_${snake}` ||
    candidateName === `build_${snake}`
  );
}

function extractInterfaceOrTypeMethods(
  lines: readonly string[],
  sym: SymbolEntry,
): string[] {
  const methods = new Set<string>();
  const startIdx = Math.max(0, sym.startLine); // line after opening header
  const endIdx = Math.min(lines.length - 1, sym.endLine - 1);
  const methodCallRe =
    /^[ \t]*(?:readonly\s+)?(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*(?:<[^>()]{0,80}>)?\s*\(/;
  const arrowPropRe =
    /^[ \t]*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*:\s*(?:<[^>()]{0,80}>)?\s*\([^)]*\)\s*=>/;
  const rustTraitFnRe =
    /^[ \t]*(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<|\()/;

  for (let i = startIdx; i <= endIdx; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("*") ||
      trimmed.startsWith("#") ||
      trimmed === "}" ||
      trimmed === "};"
    ) {
      continue;
    }
    const m = rustTraitFnRe.exec(line) ?? arrowPropRe.exec(line) ?? methodCallRe.exec(line);
    const name = m?.[1];
    if (
      name &&
      name.length >= 2 &&
      !INTERFACE_METHOD_CONTROL_KW.has(name) &&
      !SKIP_ROLLUP_METHODS.has(name)
    ) {
      methods.add(name);
    }
  }
  return [...methods];
}

/**
 * Given target type symbol names in a file, rolls up their member methods and
 * co-located factory/constructor helpers (`New<T>`, `create<T>`, `make<T>`, `build<T>`)
 * so callers invoking methods or factories of the type are included in impact cones.
 */
export function collectTypeRollupSeeds(
  lines: readonly string[],
  symbols: readonly SymbolEntry[],
  seedNames: readonly string[],
): { methodNames: string[]; factoryNames: string[] } {
  const methodSet = new Set<string>();
  const factorySet = new Set<string>();
  const bareNames = [...new Set(seedNames.filter((n) => Boolean(n) && !n.includes(".")))];
  if (bareNames.length === 0) return { methodNames: [], factoryNames: [] };

  const addMethod = (raw: string): void => {
    const clean = raw.trim();
    if (
      clean.length < 2 ||
      clean.startsWith("#") ||
      SKIP_ROLLUP_METHODS.has(clean) ||
      !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)
    ) {
      return;
    }
    methodSet.add(clean);
  };

  for (const typeName of bareNames) {
    const matchingTypes = symbols.filter(
      (s) => TYPE_SYMBOL_KINDS.has(s.kind) && stripGenericSuffix(s.name) === typeName,
    );
    if (matchingTypes.length === 0) continue;

    for (const typeSym of matchingTypes) {
      // 1. Direct child methods from outliner (TS/JS/Python/Java/C#/C++ classes, etc.)
      for (const s of symbols) {
        if (
          s.depth > 0 &&
          s.startLine > typeSym.startLine &&
          s.endLine <= typeSym.endLine &&
          (s.kind === "method" || s.kind === "function" || s.kind === "fn")
        ) {
          addMethod(s.name);
        }
      }

      // 2. Interface / type-literal / trait / protocol member method signatures
      if (
        typeSym.kind === "interface" ||
        typeSym.kind === "type" ||
        typeSym.kind === "trait" ||
        typeSym.kind === "protocol"
      ) {
        for (const mName of extractInterfaceOrTypeMethods(lines, typeSym)) {
          addMethod(mName);
        }
      }
    }

    // 3. Go receiver methods (`TypeName.Method`)
    for (const s of symbols) {
      if (s.kind === "method" && s.name.startsWith(`${typeName}.`)) {
        addMethod(s.name.slice(typeName.length + 1));
      }
    }

    // 4. Rust `impl TypeName` / `impl Trait for TypeName` blocks
    const implTailRe = new RegExp(`(?:^|\\s)${typeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:<|$)`);
    for (const implSym of symbols) {
      if (implSym.kind === "impl" && implTailRe.test(implSym.name)) {
        for (const child of symbols) {
          if (
            child.depth > 0 &&
            child.startLine > implSym.startLine &&
            child.endLine <= implSym.endLine &&
            (child.kind === "fn" || child.kind === "method")
          ) {
            addMethod(child.name);
          }
        }
      }
    }

    // 5. Common factory / constructor helpers in the same file
    for (const s of symbols) {
      if (s.depth !== 0) continue;
      const cleanName = stripGenericSuffix(s.name);
      if (isFactoryForType(cleanName, typeName)) {
        factorySet.add(cleanName);
      }
    }
  }

  // Avoid repeating names already in seedNames
  const seedSet = new Set(bareNames);
  for (const s of seedSet) {
    methodSet.delete(s);
    factorySet.delete(s);
  }
  return {
    methodNames: [...methodSet],
    factoryNames: [...factorySet],
  };
}

function extractPythonCallableSignature(lines: readonly string[], sym: SymbolEntry): string {
  const startIdx = Math.max(0, sym.startLine - 1);
  const endIdx = Math.min(lines.length - 1, sym.endLine - 1);
  let defIdx = startIdx;
  for (let k = startIdx; k <= Math.min(endIdx, startIdx + 12); k++) {
    if (/^[ \t]*(?:async\s+def|def|func|class)\b/.test(lines[k]!)) {
      defIdx = k;
      break;
    }
  }
  const parts: string[] = [];
  for (let k = startIdx; k < defIdx; k++) {
    const t = lines[k]!.trim();
    if (t.startsWith("@")) parts.push(lines[k]!);
  }
  let bracketDepth = 0;
  let quote: string | null = null;
  const maxIdx = Math.min(endIdx, defIdx + 15);
  for (let i = defIdx; i <= maxIdx; i++) {
    const line = lines[i]!;
    let colonPos = -1;
    for (let j = 0; j < line.length; ) {
      if (quote) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line.startsWith(quote, j)) {
          j += quote.length;
          quote = null;
          continue;
        }
        j += 1;
      } else {
        const ch = line[j]!;
        if (ch === "#") break;
        if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
          quote = line.slice(j, j + 3);
          j += 3;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          j += 1;
          continue;
        }
        if (ch === "(" || ch === "[" || ch === "{") bracketDepth += 1;
        else if (ch === ")" || ch === "]" || ch === "}") bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === ":" && bracketDepth === 0) {
          colonPos = j;
          break;
        }
        j += 1;
      }
    }
    if (quote && quote.length === 1) quote = null;
    if (colonPos >= 0) {
      parts.push(line.slice(0, colonPos + 1));
      return parts.join("\n");
    }
    parts.push(line);
  }
  return parts.join("\n");
}

function extractBraceCallableSignature(
  lines: readonly string[],
  sym: SymbolEntry,
  allowRegex: boolean,
): string {
  const startIdx = Math.max(0, sym.startLine - 1);
  const endIdx = Math.min(lines.length - 1, sym.endLine - 1);
  const rawSlice = lines.slice(startIdx, endIdx + 1).join("\n");
  const stripped = stripCommentsPreservingStrings(rawSlice, allowRegex);
  const firstLine = (lines[startIdx] ?? "").trimStart();
  const isVarArrow = /^(?:export\s+)?(?:const|let|var)\s+/.test(firstLine);

  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let sawTopEq = false;
  let lastTopOpenBraceIdx = -1;
  const len = stripped.length;

  for (let i = 0; i < len; i++) {
    const ch = stripped[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i += 1;
      while (i < len) {
        if (stripped[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (stripped[i] === q) break;
        i += 1;
      }
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === "{") {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        lastTopOpenBraceIdx = i;
      }
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (
      isVarArrow &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      ch === "="
    ) {
      const prev = i > 0 ? stripped[i - 1] : "";
      const next = stripped[i + 1];
      if (!sawTopEq && prev !== "=" && prev !== "!" && prev !== "<" && prev !== ">" && next !== "=" && next !== ">") {
        sawTopEq = true;
      } else if (sawTopEq && next === ">") {
        return stripped.slice(0, i + 2);
      }
    }
  }

  if (lastTopOpenBraceIdx >= 0) {
    return stripped.slice(0, lastTopOpenBraceIdx);
  }
  return stripped;
}

function extractSymbolSignature(
  lines: readonly string[],
  sym: SymbolEntry,
  children: readonly SymbolEntry[],
  filePath: string,
): string {
  const startIdx = Math.max(0, sym.startLine - 1);
  const endIdx = Math.min(lines.length - 1, sym.endLine - 1);
  const ext = path.posix.extname(filePath.replace(/\\/g, "/")).toLowerCase();

  if (CONTRACT_ONLY_KINDS.has(sym.kind)) {
    return normalizeCodeForStructuralDiff(lines.slice(startIdx, endIdx + 1).join("\n"), filePath);
  }

  if (CONTAINER_KINDS.has(sym.kind)) {
    // Include container header, fields/properties, and child callable signatures while
    // excluding child callable implementation bodies.
    const childByStart = new Map<number, SymbolEntry>();
    for (const c of children) {
      if (CALLABLE_KINDS.has(c.kind) && !childByStart.has(c.startLine)) {
        childByStart.set(c.startLine, c);
      }
    }
    const parts: string[] = [];
    for (let ln = sym.startLine; ln <= sym.endLine && ln <= lines.length; ln++) {
      const child = childByStart.get(ln);
      if (child) {
        const sig = PYTHON_LIKE_EXTS.has(ext)
          ? extractPythonCallableSignature(lines, child)
          : extractBraceCallableSignature(lines, child, JS_TS_EXTS.has(ext));
        parts.push(sig);
        ln = Math.max(ln, child.endLine);
        continue;
      }
      parts.push(lines[ln - 1]!);
    }
    return normalizeCodeForStructuralDiff(parts.join("\n"), filePath);
  }

  if (CALLABLE_KINDS.has(sym.kind)) {
    const rawSig = PYTHON_LIKE_EXTS.has(ext)
      ? extractPythonCallableSignature(lines, sym)
      : extractBraceCallableSignature(lines, sym, JS_TS_EXTS.has(ext));
    return normalizeCodeForStructuralDiff(rawSig, filePath);
  }

  if (sym.kind === "const") {
    const raw = lines.slice(startIdx, endIdx + 1).join("\n");
    const stripped = stripCommentsPreservingStrings(raw, JS_TS_EXTS.has(ext));
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let angle = 0;
    for (let i = 0; i < stripped.length; i++) {
      const ch = stripped[i]!;
      const prev = i > 0 ? stripped[i - 1] : "";
      const next = stripped[i + 1];
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "{") brace += 1;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === "<") angle += 1;
      else if (ch === ">" && prev !== "=") angle = Math.max(0, angle - 1);
      else if (
        ch === "=" &&
        paren === 0 &&
        bracket === 0 &&
        brace === 0 &&
        angle === 0 &&
        prev !== "=" &&
        prev !== "!" &&
        next !== "=" &&
        next !== ">"
      ) {
        return normalizeCodeForStructuralDiff(stripped.slice(0, i), filePath);
      }
    }
  }

  return normalizeCodeForStructuralDiff(lines.slice(startIdx, endIdx + 1).join("\n"), filePath);
}

interface SymbolFingerprintBucket {
  kind: string;
  signatures: string[];
  bodies: string[];
  topLevel: boolean;
}

function buildSymbolFingerprintMap(
  lines: readonly string[],
  symbols: readonly SymbolEntry[],
  filePath: string,
): Map<string, SymbolFingerprintBucket> {
  const map = new Map<string, SymbolFingerprintBucket>();
  const topLevel = symbols.filter(
    (s) => s.depth === 0 && s.name && /^[A-Za-z_$][A-Za-z0-9_$.[\]<> ]*$/.test(s.name),
  );
  const findParent = (sym: SymbolEntry): SymbolEntry | null => {
    let best: SymbolEntry | null = null;
    for (const top of topLevel) {
      if (top.startLine <= sym.startLine && top.endLine >= sym.endLine) {
        if (!best || top.endLine - top.startLine <= best.endLine - best.startLine) {
          best = top;
        }
      }
    }
    return best;
  };

  for (const sym of symbols) {
    if (!sym.name) continue;
    let key = sym.name;
    let isTop = sym.depth === 0;
    if (sym.depth > 0) {
      const parent = findParent(sym);
      if (parent && parent.name !== sym.name) {
        key = `${parent.name}.${sym.name}`;
        isTop = false;
      }
    }
    const children =
      sym.depth === 0 && CONTAINER_KINDS.has(sym.kind)
        ? symbols.filter(
            (c) => c.depth > 0 && c.startLine > sym.startLine && c.endLine <= sym.endLine,
          )
        : [];
    const sig = extractSymbolSignature(lines, sym, children, filePath);
    const body = normalizeCodeForStructuralDiff(
      lines.slice(Math.max(0, sym.startLine - 1), Math.min(lines.length, sym.endLine)).join("\n"),
      filePath,
    );
    const existing = map.get(key);
    if (existing) {
      existing.signatures.push(`${sym.kind}:${sig}`);
      existing.bodies.push(body);
    } else {
      map.set(key, {
        kind: sym.kind,
        signatures: [`${sym.kind}:${sig}`],
        bodies: [body],
        topLevel: isTop,
      });
    }
  }
  return map;
}

const EXPORT_SURFACE_LINE_RE =
  /^(?:export\s+(?:type\s+)?(?:\*|\{|default\b)|(?:module\.)?exports(?:\.[A-Za-z0-9_$]+)?\s*=|pub(?:\([^)]*\))?\s+use\b)/;

function extractNormalizedExportSurface(content: string, filePath: string): string {
  const ext = path.posix.extname(filePath.replace(/\\/g, "/")).toLowerCase();
  if (HASH_COMMENT_EXTS.has(ext) || ext === ".sql") return "";
  const stripped = stripCommentsPreservingStrings(
    content.replace(/\r\n/g, "\n"),
    JS_TS_EXTS.has(ext),
  );
  const lines = stripped.split("\n");
  const exportLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith(" ") || line.startsWith("\t")) continue;
    const trimmed = line.trim();
    if (!EXPORT_SURFACE_LINE_RE.test(trimmed)) continue;
    let stmt = trimmed;
    let j = i;
    while (
      j + 1 < lines.length &&
      stmt.includes("{") &&
      !stmt.includes("}") &&
      j - i < 20
    ) {
      j += 1;
      stmt += " " + lines[j]!.trim();
    }
    i = j;
    exportLines.push(collapseSpacesOutsideStrings(stmt, true));
  }
  return exportLines.join("\n");
}

/**
 * Classifies a before/after file diff as `SIGNATURE_CHANGED`, `BODY_ONLY_CHANGED`,
 * or `COSMETIC` at both file and per-symbol granularity using the existing outliners.
 */
export function classifyStructuralDiff(params: {
  filePath: string;
  beforeContent: string | null;
  afterContent: string;
  beforeSymbols?: readonly SymbolEntry[];
  afterSymbols?: readonly SymbolEntry[];
}): StructuralDiffResult {
  const { filePath, beforeContent, afterContent } = params;
  const normAfter = normalizeCodeForStructuralDiff(afterContent, filePath);

  if (beforeContent === null) {
    const afterLines = afterContent.replace(/\r\n/g, "\n").split("\n");
    const afterSyms = params.afterSymbols ?? extractSymbolsFromLines(filePath, afterLines);
    const afterMap = buildSymbolFingerprintMap(afterLines, afterSyms, filePath);
    const addedSymbols = [...afterMap.keys()];
    const symbolKinds = new Map<string, StructuralChangeKind>();
    const kind: StructuralChangeKind = normAfter.length === 0 ? "COSMETIC" : "SIGNATURE_CHANGED";
    for (const key of addedSymbols) symbolKinds.set(key, kind);
    return { fileKind: kind, symbolKinds, addedSymbols, removedSymbols: [] };
  }

  const normBefore = normalizeCodeForStructuralDiff(beforeContent, filePath);
  if (normBefore === normAfter) {
    return {
      fileKind: "COSMETIC",
      symbolKinds: new Map(),
      addedSymbols: [],
      removedSymbols: [],
    };
  }

  const beforeLines = beforeContent.replace(/\r\n/g, "\n").split("\n");
  const afterLines = afterContent.replace(/\r\n/g, "\n").split("\n");
  const beforeSyms = params.beforeSymbols ?? extractSymbolsFromLines(filePath, beforeLines);
  const afterSyms = params.afterSymbols ?? extractSymbolsFromLines(filePath, afterLines);
  const beforeMap = buildSymbolFingerprintMap(beforeLines, beforeSyms, filePath);
  const afterMap = buildSymbolFingerprintMap(afterLines, afterSyms, filePath);

  const symbolKinds = new Map<string, StructuralChangeKind>();
  const addedSymbols: string[] = [];
  const removedSymbols: string[] = [];
  let hasSignatureChange = false;

  for (const [key, afterEntry] of afterMap) {
    const beforeEntry = beforeMap.get(key);
    if (!beforeEntry) {
      addedSymbols.push(key);
      symbolKinds.set(key, "SIGNATURE_CHANGED");
      hasSignatureChange = true;
      continue;
    }
    const sigEqual =
      beforeEntry.signatures.length === afterEntry.signatures.length &&
      beforeEntry.signatures.every((s, idx) => s === afterEntry.signatures[idx]);
    if (!sigEqual) {
      symbolKinds.set(key, "SIGNATURE_CHANGED");
      hasSignatureChange = true;
      continue;
    }
    const bodyEqual =
      beforeEntry.bodies.length === afterEntry.bodies.length &&
      beforeEntry.bodies.every((b, idx) => b === afterEntry.bodies[idx]);
    symbolKinds.set(key, bodyEqual ? "COSMETIC" : "BODY_ONLY_CHANGED");
  }

  for (const key of beforeMap.keys()) {
    if (!afterMap.has(key)) {
      removedSymbols.push(key);
      symbolKinds.set(key, "SIGNATURE_CHANGED");
      hasSignatureChange = true;
    }
  }

  // Also check top-level re-export / barrel export statements outside symbol spans
  if (
    !hasSignatureChange &&
    extractNormalizedExportSurface(beforeContent, filePath) !==
      extractNormalizedExportSurface(afterContent, filePath)
  ) {
    hasSignatureChange = true;
  }

  return {
    fileKind: hasSignatureChange ? "SIGNATURE_CHANGED" : "BODY_ONLY_CHANGED",
    symbolKinds,
    addedSymbols,
    removedSymbols,
  };
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@~^:-]+$/;
const LIKELY_FILE_EXT_RE = /\.[A-Za-z0-9]{1,8}$/;

function createSemaphore(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const next = queue.shift();
      if (next) next();
    }
  };
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  deadline: number,
  worker: (item: T) => Promise<void>,
): Promise<boolean> {
  if (items.length === 0) return false;
  let nextIdx = 0;
  let timedOut = false;
  const count = Math.min(Math.max(1, Math.trunc(concurrency)), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (nextIdx < items.length) {
        if (Date.now() >= deadline) {
          timedOut = true;
          return;
        }
        const idx = nextIdx++;
        await worker(items[idx]!);
      }
    }),
  );
  return timedOut;
}

async function readLinesAndSymbols(
  absPath: string,
  withFd: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<{ lines: string[]; symbols: SymbolEntry[] } | null> {
  return withFd(async () => {
    try {
      const st = await fs.stat(absPath);
      if (!st.isFile() || st.size > MAX_READ_BYTES) return null;
      const buf = await fs.readFile(absPath);
      if (isLikelyBinary(buf)) return null;
      const decoded = decodeTextBuffer(buf);
      const lines = decoded.content.replace(/\r\n/g, "\n").split("\n");
      const cached = getCachedOutline(absPath, st);
      if (cached) {
        return { lines, symbols: cached.symbols };
      }
      const symbols = extractSymbolsFromLines(absPath, lines);
      setCachedOutline(absPath, st, {
        lineCount: lines.length,
        encoding: decoded.encoding,
        symbols,
      });
      return { lines, symbols };
    } catch {
      return null;
    }
  });
}

export interface ParsedDiffFileHunks {
  relFile: string;
  ranges: Array<[number, number]>;
}

/**
 * Parses `git diff --relative -U0 --no-renames` stdout into per-file changed line ranges.
 */
export function parseUnifiedDiffZeroContext(diffOutput: string): ParsedDiffFileHunks[] {
  const byFile = new Map<string, Array<[number, number]>>();
  let currentFile: string | null = null;

  for (const rawLine of diffOutput.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = null;
        continue;
      }
      const clean = target.startsWith("b/") ? target.slice(2) : target;
      currentFile = clean.replace(/\\/g, "/");
      if (!byFile.has(currentFile)) byFile.set(currentFile, []);
      continue;
    }
    if (rawLine.startsWith("@@ ") && currentFile) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(rawLine);
      if (!m) continue;
      const start = Math.max(1, Number.parseInt(m[1]!, 10));
      const count = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
      const end = count === 0 ? start : start + count - 1;
      byFile.get(currentFile)!.push([start, end]);
    }
  }

  return [...byFile.entries()].map(([relFile, ranges]) => ({ relFile, ranges }));
}

function isExplicitDiffKeyword(raw: string): boolean {
  if (raw.startsWith(".") || raw.includes("../") || raw.includes("..\\")) return false;
  return (
    raw === "HEAD" ||
    raw === "staged" ||
    raw === "--staged" ||
    raw === "--cached" ||
    raw === "working" ||
    /^HEAD[~^]\d*$/.test(raw) ||
    raw.includes("..")
  );
}

/**
 * Build validated `["--no-pager", "diff", ...]` arguments ready for shared `hardenGitExecArgs`.
 * Always passes `--relative` (subdirectory cwd safety) and trailing `--` (prevents raw
 * strings from being misinterpreted as pathspecs).
 */
export function buildImpactGitDiffArgs(raw: string): string[] | null {
  if (raw === "HEAD") {
    return ["--no-pager", "diff", "--relative", "-U0", "--no-renames", "HEAD", "--"];
  }
  if (raw === "staged" || raw === "--staged" || raw === "--cached") {
    return ["--no-pager", "diff", "--relative", "-U0", "--no-renames", "--cached", "--"];
  }
  if (raw === "working") {
    return ["--no-pager", "diff", "--relative", "-U0", "--no-renames", "--"];
  }
  if (raw.startsWith("-") || !SAFE_GIT_REF_RE.test(raw)) return null;
  return ["--no-pager", "diff", "--relative", "-U0", "--no-renames", raw, "--"];
}

/**
 * Collects changed symbols AND their enclosing top-level exported symbols across full diff
 * hunks in O(symbols * hunks) without truncating hunks past line 80.
 */
function collectChangedSymbolsForHunks(
  symbols: readonly SymbolEntry[],
  ranges: ReadonlyArray<[number, number]>,
): { displaySymbols: string[]; scanSymbols: string[]; barrelSymbols: string[] } {
  const displaySet = new Set<string>();
  const scanSet = new Set<string>();
  const barrelSet = new Set<string>();

  const topLevelSymbols = symbols.filter(
    (s) => s.depth === 0 && s.name && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s.name),
  );

  const findEnclosingTopLevel = (sym: SymbolEntry): SymbolEntry | null => {
    let best: SymbolEntry | null = null;
    for (const top of topLevelSymbols) {
      if (top.startLine <= sym.startLine && top.endLine >= sym.endLine) {
        if (!best || top.endLine - top.startLine <= best.endLine - best.startLine) {
          best = top;
        }
      }
    }
    return best;
  };

  for (const [lo, hi] of ranges) {
    // Find all symbols whose span overlaps `[lo, hi]`.
    const overlapping = symbols.filter(
      (s) =>
        s.startLine <= hi &&
        s.endLine >= lo &&
        s.name &&
        /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s.name),
    );
    if (overlapping.length === 0) continue;

    // Prefer innermost (deepest) overlapping symbols, while also recording their enclosing
    // top-level export (e.g. `AuthService` for `validate` or `constructor`) so barrel checks
    // (`export { AuthService } from "./auth"`) never drop class-method callers.
    let maxDepth = 0;
    for (const s of overlapping) {
      if (s.depth > maxDepth) maxDepth = s.depth;
    }
    const deepest = overlapping.filter((s) => s.depth === maxDepth);
    for (const sym of deepest) {
      if (sym.depth > 0) {
        const parent = findEnclosingTopLevel(sym);
        if (parent && parent.name !== sym.name) {
          barrelSet.add(parent.name);
          if (sym.name === "constructor") {
            displaySet.add(parent.name);
            scanSet.add(parent.name);
          } else {
            displaySet.add(`${parent.name}.${sym.name}`);
            scanSet.add(sym.name);
            scanSet.add(parent.name);
          }
          continue;
        }
      }
      displaySet.add(sym.name);
      scanSet.add(sym.name);
      barrelSet.add(sym.name);
    }
  }

  return {
    displaySymbols: [...displaySet],
    scanSymbols: [...scanSet],
    barrelSymbols: [...barrelSet],
  };
}

interface ImpactTarget {
  relFile: string;
  absFile: string;
  /** Human-readable symbols for the target header (e.g. `AuthService.validate`). */
  displaySymbols: string[];
  /** Symbols searched inside cone files (e.g. `validate` + optional class fallback). */
  scanSymbols: string[];
  /** Top-level exported symbol names checked against barrel `export { ... }` lists. */
  barrelSymbols: string[];
  /** Structural diff classification for git diff targets. */
  changeKind?: StructuralChangeKind;
  /** Per-symbol structural classification for git diff targets. */
  symbolChangeKinds?: Map<string, StructuralChangeKind>;
  /** Extra method/factory symbols rolled up from targeted type definitions. */
  rollupSymbols?: string[];
}

interface ConeHitSummary {
  file: string;
  viaBarrel?: string;
  depth: number;
  isDirectTest?: boolean;
  hitCount: number;
  callCount: number;
  sampleHits: string[];
}

async function scanConeFileForSymbols(
  absPath: string,
  relPath: string,
  symbols: readonly string[],
  withFd: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<{ hitCount: number; callCount: number; sampleHits: string[] } | null> {
  return withFd(async () => {
    try {
      const st = await fs.stat(absPath);
      if (!st.isFile() || st.size > MAX_READ_BYTES) return null;
      const buf = await fs.readFile(absPath);
      if (isLikelyBinary(buf)) return null;
      const text = decodeTextBuffer(buf).content;
      const { aliases, namespaces } = extractLocalAliasesForSymbols(text, symbols);
      const allNames = [...new Set([...symbols, ...aliases])];
      if (allNames.length === 0) return { hitCount: 0, callCount: 0, sampleHits: [] };

      const unionPattern = `(?:${allNames.map(buildSymbolRegexPattern).join("|")})`;
      const matchRe = new RegExp(unionPattern);
      const nsRe =
        namespaces.length > 0
          ? new RegExp(
              `\\b(?:${namespaces.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\.(?:${symbols.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
            )
          : null;
      const classifyRole = createImpactRoleClassifier(unionPattern);

      const lines = text.replace(/\r\n/g, "\n").split("\n");
      let hitCount = 0;
      let callCount = 0;
      const sampleHits: string[] = [];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!matchRe.test(line) && !(nsRe && nsRe.test(line))) continue;
        const role: ImpactHitRole = classifyRole(relPath, line);
        if (role === "comment") continue;
        hitCount += 1;
        if (role === "call" || role === "type" || role === "ident") {
          callCount += 1;
        }
        if (sampleHits.length < 3) {
          sampleHits.push(`L${i + 1} ${role}`);
        }
      }
      return { hitCount, callCount, sampleHits };
    } catch {
      return null;
    }
  });
}

function renderBudgetedMultiSection(
  header: string,
  metaLines: string[],
  sections: Array<{ label: string; items: string[]; emptyText?: string }>,
): RenderedSmartSection {
  const render = (cb: number, bb: number): string | null => {
    const bounded = Number.isFinite(cb) || Number.isFinite(bb);
    const fmt = (cnts: number[], includeMeta: boolean): string => {
      const out = [header];
      if (includeMeta) {
        for (const m of metaLines) out.push(m);
      }
      for (let i = 0; i < sections.length; i++) {
        const s = sections[i]!;
        if (s.items.length === 0) {
          if (s.emptyText !== undefined) {
            out.push(`${s.label} ${s.emptyText}`);
          }
          continue;
        }
        out.push(`${s.label} (${s.items.length}):`);
        const shown = cnts[i]!;
        for (let j = 0; j < shown; j++) {
          out.push(`  ${s.items[j]!}`);
        }
        if (s.items.length > shown) {
          out.push(`  ... (+${s.items.length - shown} more)`);
        }
      }
      return out.join("\n");
    };

    const fullCounts = sections.map((s) => s.items.length);
    const full = fmt(fullCounts, true);
    if (!bounded || (full.length <= cb && bLen(full) <= bb)) return full;

    const tryFit = (includeMeta: boolean): string | null => {
      const cnts = sections.map(() => 0);
      let best = fmt(cnts, includeMeta);
      if (best.length > cb || bLen(best) > bb) return null;
      for (let moved = true; moved; ) {
        moved = false;
        for (let i = 0; i < sections.length; i++) {
          if (cnts[i]! >= sections[i]!.items.length) continue;
          cnts[i]! += 1;
          const cand = fmt(cnts, includeMeta);
          if (cand.length <= cb && bLen(cand) <= bb) {
            best = cand;
            moved = true;
          } else {
            cnts[i]! -= 1;
          }
        }
      }
      return best;
    };

    return tryFit(true) ?? tryFit(false);
  };

  return { text: render(Infinity, Infinity)!, customFit: render };
}

interface DiffSnapshotRefs {
  beforeRef: string | null;
  afterRef: string | null;
  repoPrefix: string;
}

async function resolveDiffSnapshotRefs(
  raw: string,
  cwd: string,
  deadline: number,
  hardenGitArgs: (validatedArgs: string[]) => string[],
): Promise<DiffSnapshotRefs> {
  const prefixRes = await execBinaryAsync(
    "git",
    hardenGitArgs(["--no-pager", "rev-parse", "--show-prefix"]),
    {
      cwd,
      timeoutMs: Math.min(1_000, Math.max(250, deadline - Date.now())),
      maxOutputBytes: 16 * 1024,
      env: withNonInteractiveGitEnv(),
    },
  );
  const repoPrefix =
    !prefixRes.error && !prefixRes.timedOut && prefixRes.exitCode === 0
      ? prefixRes.stdout.trim().replace(/\\/g, "/")
      : "";

  if (raw === "HEAD") {
    return { beforeRef: "HEAD", afterRef: null, repoPrefix };
  }
  if (raw === "staged" || raw === "--staged" || raw === "--cached") {
    return { beforeRef: "HEAD", afterRef: "", repoPrefix };
  }
  if (raw === "working") {
    return { beforeRef: "", afterRef: null, repoPrefix };
  }

  const tripleIdx = raw.indexOf("...");
  if (tripleIdx !== -1) {
    const left = raw.slice(0, tripleIdx) || "HEAD";
    const right = raw.slice(tripleIdx + 3) || "HEAD";
    const mbRes = await execBinaryAsync(
      "git",
      hardenGitArgs(["--no-pager", "merge-base", left, right]),
      {
        cwd,
        timeoutMs: Math.min(1_200, Math.max(250, deadline - Date.now())),
        maxOutputBytes: 16 * 1024,
        env: withNonInteractiveGitEnv(),
      },
    );
    const mergeBase =
      !mbRes.error && !mbRes.timedOut && mbRes.exitCode === 0 ? mbRes.stdout.trim() : "";
    return {
      beforeRef: mergeBase || left,
      afterRef: right,
      repoPrefix,
    };
  }

  const doubleIdx = raw.indexOf("..");
  if (doubleIdx !== -1) {
    const left = raw.slice(0, doubleIdx) || "HEAD";
    const right = raw.slice(doubleIdx + 2) || "HEAD";
    return { beforeRef: left, afterRef: right, repoPrefix };
  }

  return { beforeRef: raw, afterRef: null, repoPrefix };
}

type GitBlobResult =
  | { status: "ok"; content: string }
  | { status: "missing" }
  | { status: "unavailable" };

async function readGitBlobAtRef(
  ref: string,
  repoRelPath: string,
  cwd: string,
  deadline: number,
  hardenGitArgs: (validatedArgs: string[]) => string[],
): Promise<GitBlobResult> {
  const cleanRel = repoRelPath.replace(/\\/g, "/");
  if (!cleanRel || cleanRel.startsWith("-") || /[\r\n\0]/.test(cleanRel)) {
    return { status: "unavailable" };
  }
  if (Date.now() >= deadline) return { status: "unavailable" };
  const objSpec = ref === "" ? `:${cleanRel}` : `${ref}:${cleanRel}`;
  const res = await execBinaryAsync("git", hardenGitArgs(["--no-pager", "show", objSpec]), {
    cwd,
    timeoutMs: Math.min(1_500, Math.max(250, deadline - Date.now())),
    maxOutputBytes: MAX_SHOW_BYTES,
    env: withNonInteractiveGitEnv(),
  });
  if (res.error || res.timedOut || res.truncated) return { status: "unavailable" };
  if (res.exitCode !== 0) return { status: "missing" };
  if (res.stdout.includes("\0")) return { status: "unavailable" };
  return { status: "ok", content: res.stdout };
}

function formatImpactTargetLine(t: ImpactTarget): string {
  const fileBadge = t.changeKind ? ` ${formatStructuralChangeBadge(t.changeKind)}` : "";
  let symPart = "";
  if (t.displaySymbols.length > 0) {
    const showAllSymBadges = t.displaySymbols.length <= 6;
    const formattedSyms = t.displaySymbols.map((sym) => {
      const symKind = t.symbolChangeKinds?.get(sym);
      if (symKind && (showAllSymBadges || symKind !== t.changeKind)) {
        return `${sym} ${formatStructuralChangeBadge(symKind)}`;
      }
      return sym;
    });
    symPart = ` :: ${formattedSyms.join(", ")}`;
  }
  let rollupPart = "";
  if (t.rollupSymbols && t.rollupSymbols.length > 0) {
    const shown = t.rollupSymbols.slice(0, 6);
    const more = t.rollupSymbols.length > shown.length ? `, +${t.rollupSymbols.length - shown.length}` : "";
    rollupPart = ` (+rollup: ${shown.join(", ")}${more})`;
  }
  return `${t.relFile}${fileBadge}${symPart}${rollupPart}`;
}

export async function runImpactQuery(params: {
  header: string;
  pattern: string;
  baseCwd: string;
  searchRoot: string;
  remainingMs: number;
  maxResults: number;
  hardenGitArgs: (validatedArgs: string[]) => string[];
  searchText: (needle: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
  searchRegex?: (pattern: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
}): Promise<RenderedSmartSection> {
  const {
    header,
    pattern,
    baseCwd,
    searchRoot,
    remainingMs,
    maxResults,
    hardenGitArgs,
    searchText,
    searchRegex,
  } = params;
  const trimmed = pattern.trim();
  if (!trimmed) {
    throw new Error(
      "Impact query 'pattern' must be a git ref ('HEAD', 'staged', 'main...HEAD'), a file path, or 'file::symbol'",
    );
  }

  const deadline = Date.now() + Math.max(400, remainingMs);
  const withFd = createSemaphore(MAX_TOTAL_CONCURRENT_READS);

  let cwd = baseCwd;
  const targets: ImpactTarget[] = [];
  let modeLabel = "file";
  let diffTotalChanged = 0;
  let diffSkippedTests = 0;
  let budgetExceeded = false;

  type FileTargetProbe =
    | { status: "file"; absFile: string; relFile: string }
    | { status: "outside" }
    | { status: "directory" }
    | { status: "missing" };

  const probeFileTarget = async (rawPath: string): Promise<FileTargetProbe> => {
    let abs = resolvePath(rawPath, cwd);
    if (!isInsideDir(cwd, abs)) {
      const [rc, rt] = await Promise.all([
        fs.realpath(cwd),
        fs.realpath(abs),
      ]).catch(() => ["", ""]);
      if (!rc || !rt || !isInsideDir(rc, rt)) {
        return { status: "outside" };
      }
      cwd = rc;
      abs = rt;
    }
    const st = await fs.stat(abs).catch(() => null);
    if (!st) return { status: "missing" };
    if (st.isDirectory()) return { status: "directory" };
    if (!st.isFile()) return { status: "missing" };
    return { status: "file", absFile: abs, relFile: toPosixPath(path.relative(cwd, abs)) };
  };

  const splitSpec = splitSymbolShorthandSpec(trimmed);
  const explicitDiff = isExplicitDiffKeyword(trimmed);

  if (!explicitDiff && splitSpec) {
    const probe = await probeFileTarget(splitSpec.filePath);
    if (probe.status === "outside") {
      throw new Error(`Target file must be inside cwd: ${splitSpec.filePath}`);
    }
    if (probe.status === "directory") {
      throw new Error(`Target path is a directory, expected a file: ${splitSpec.filePath}`);
    }
    if (probe.status === "missing") {
      const absGuess = resolvePath(splitSpec.filePath, cwd);
      const hint = await formatDidYouMeanSuffix(absGuess, cwd);
      throw new Error(`Target file does not exist: ${splitSpec.filePath}${hint}`);
    }
    const rawSyms = splitSpec.namesPart
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (rawSyms.length === 0) {
      throw new Error(`Impact query '${trimmed}' has an empty symbol list after '::'`);
    }
    const displaySymbols: string[] = [];
    const scanSymbols = new Set<string>();
    const barrelSymbols = new Set<string>();
    const bareTargets: string[] = [];
    for (const rawSym of rawSyms) {
      displaySymbols.push(rawSym);
      if (rawSym.includes(".")) {
        const parts = rawSym.split(".").map((p) => p.trim()).filter(Boolean);
        const outer = parts[0];
        const member = parts[parts.length - 1];
        if (outer) barrelSymbols.add(outer);
        if (member) {
          barrelSymbols.add(member);
          scanSymbols.add(member);
          if (member === "constructor" && outer) scanSymbols.add(outer);
        }
      } else {
        scanSymbols.add(rawSym);
        barrelSymbols.add(rawSym);
        bareTargets.push(rawSym);
      }
    }
    let rollupSymbols: string[] = [];
    if (bareTargets.length > 0) {
      const parsed = await readLinesAndSymbols(probe.absFile, withFd);
      if (parsed) {
        const rolled = collectTypeRollupSeeds(parsed.lines, parsed.symbols, bareTargets);
        for (const f of rolled.factoryNames) {
          scanSymbols.add(f);
          barrelSymbols.add(f);
        }
        for (const m of rolled.methodNames) {
          scanSymbols.add(m);
        }
        rollupSymbols = [...rolled.factoryNames, ...rolled.methodNames];
      }
    }
    modeLabel = "symbol";
    targets.push({
      absFile: probe.absFile,
      relFile: probe.relFile,
      displaySymbols,
      scanSymbols: [...scanSymbols],
      barrelSymbols: [...barrelSymbols],
      ...(rollupSymbols.length > 0 ? { rollupSymbols } : {}),
    });
  }

  if (targets.length === 0 && !explicitDiff) {
    const probe = await probeFileTarget(trimmed);
    if (probe.status === "file") {
      modeLabel = "file";
      targets.push({
        absFile: probe.absFile,
        relFile: probe.relFile,
        displaySymbols: [],
        scanSymbols: [],
        barrelSymbols: [],
      });
    } else if (probe.status === "outside") {
      throw new Error(`Target file must be inside cwd: ${trimmed}`);
    } else if (probe.status === "directory") {
      throw new Error(`Target path is a directory, expected a file or git ref: ${trimmed}`);
    } else {
      // Missing on disk: fail fast for obvious filesystem paths (relative `./`/`../`,
      // absolute paths, backslashes, or file extensions) so they never fall into git diff.
      const looksLikeFilePath =
        trimmed.startsWith("./") ||
        trimmed.startsWith("../") ||
        trimmed.startsWith("/") ||
        trimmed.includes("\\") ||
        /^[A-Za-z]:/.test(trimmed) ||
        LIKELY_FILE_EXT_RE.test(trimmed);
      if (looksLikeFilePath) {
        const absGuess = resolvePath(trimmed, cwd);
        const hint = await formatDidYouMeanSuffix(absGuess, cwd);
        throw new Error(`Target file does not exist: ${trimmed}${hint}`);
      }
    }
  }

  if (targets.length === 0) {
    const validatedDiffArgs = buildImpactGitDiffArgs(trimmed);
    if (!validatedDiffArgs) {
      const absGuess = resolvePath(splitSpec ? splitSpec.filePath : trimmed, cwd);
      const hint = await formatDidYouMeanSuffix(absGuess, cwd);
      throw new Error(`Target file or git ref does not exist: ${trimmed}${hint}`);
    }
    const execArgs = hardenGitArgs(validatedDiffArgs);
    const res = await execBinaryAsync("git", execArgs, {
      cwd,
      timeoutMs: Math.min(3_000, Math.max(400, deadline - Date.now())),
      maxOutputBytes: 1024 * 1024,
      env: withNonInteractiveGitEnv(),
    });
    if (res.error || res.timedOut || res.exitCode !== 0) {
      const absGuess = resolvePath(splitSpec ? splitSpec.filePath : trimmed, cwd);
      const hint = await formatDidYouMeanSuffix(absGuess, cwd);
      const detail = res.stderr?.trim() || res.error || "git diff failed";
      throw new Error(`Impact target '${trimmed}' not found as file or git diff (${detail})${hint}`);
    }

    modeLabel = `diff:${trimmed}`;
    const diffEntries = parseUnifiedDiffZeroContext(res.stdout);
    diffTotalChanged = diffEntries.length;
    if (diffEntries.length === 0) {
      return {
        text: `${header}\n... [impact (${modeLabel}): 0 changed files — working tree is clean relative to ${trimmed}]`,
      };
    }

    const codeEntries: ParsedDiffFileHunks[] = [];
    const otherSourceEntries: ParsedDiffFileHunks[] = [];
    for (const entry of diffEntries) {
      if (isTestFilePath(entry.relFile) || isDocsFilePath(entry.relFile)) {
        diffSkippedTests += 1;
        continue;
      }
      const ext = path.posix.extname(entry.relFile).toLowerCase();
      if (GRAPH_CODE_EXTS.has(ext)) {
        codeEntries.push(entry);
      } else {
        otherSourceEntries.push(entry);
      }
    }

    const prioritizedDiff = [...codeEntries, ...otherSourceEntries];
    const inspectEntries = (
      prioritizedDiff.length > 0 ? prioritizedDiff : diffEntries
    ).slice(0, MAX_DIFF_FILES);

    const diffRefs = await resolveDiffSnapshotRefs(trimmed, cwd, deadline, hardenGitArgs);

    const diffTimedOut = await runWithConcurrency(inspectEntries, 6, deadline, async (entry) => {
      const absFile = path.resolve(cwd, entry.relFile);
      if (!isInsideDir(cwd, absFile)) return;
      const repoRelPath = `${diffRefs.repoPrefix}${entry.relFile}`;

      let afterContent: string | null = null;
      let afterLines: string[] | null = null;
      let afterSymbols: SymbolEntry[] | null = null;

      if (diffRefs.afterRef !== null) {
        const afterBlob = await readGitBlobAtRef(
          diffRefs.afterRef,
          repoRelPath,
          cwd,
          deadline,
          hardenGitArgs,
        );
        if (afterBlob.status === "ok") {
          afterContent = afterBlob.content;
          afterLines = afterContent.replace(/\r\n/g, "\n").split("\n");
          afterSymbols = extractSymbolsFromLines(absFile, afterLines);
        }
      }

      if (afterLines === null || afterSymbols === null) {
        const st = await fs.stat(absFile).catch(() => null);
        if (!st || !st.isFile()) return;
        const parsed = await readLinesAndSymbols(absFile, withFd);
        if (parsed) {
          afterLines = parsed.lines;
          afterSymbols = parsed.symbols;
          afterContent = parsed.lines.join("\n");
        }
      }

      const changed = afterSymbols
        ? collectChangedSymbolsForHunks(afterSymbols, entry.ranges)
        : { displaySymbols: [], scanSymbols: [], barrelSymbols: [] };

      let structural: StructuralDiffResult | undefined;
      if (afterContent !== null && diffRefs.beforeRef !== null) {
        const beforeBlob = await readGitBlobAtRef(
          diffRefs.beforeRef,
          repoRelPath,
          cwd,
          deadline,
          hardenGitArgs,
        );
        if (beforeBlob.status === "ok" || beforeBlob.status === "missing") {
          structural = classifyStructuralDiff({
            filePath: entry.relFile,
            beforeContent: beforeBlob.status === "ok" ? beforeBlob.content : null,
            afterContent,
            afterSymbols: afterSymbols ?? undefined,
          });
        }
      }

      const displaySet = new Set(changed.displaySymbols);
      const scanSet = new Set(changed.scanSymbols);
      const barrelSet = new Set(changed.barrelSymbols);

      // Include removed symbols so callers of deleted exports/methods are still discovered
      if (structural && structural.removedSymbols.length > 0) {
        for (const rem of structural.removedSymbols) {
          displaySet.add(rem);
          if (rem.includes(".")) {
            const parts = rem.split(".");
            const outer = parts[0];
            const member = parts[parts.length - 1];
            if (outer) {
              barrelSet.add(outer);
              scanSet.add(outer);
            }
            if (member && member !== "constructor") scanSet.add(member);
          } else {
            scanSet.add(rem);
            barrelSet.add(rem);
          }
        }
      }

      // Roll up methods & co-located factories when a changed symbol is a type definition
      let rollupSymbols: string[] = [];
      if (structural?.fileKind !== "COSMETIC" && afterLines && afterSymbols) {
        const bareChanged = [...displaySet].filter((s) => !s.includes("."));
        if (bareChanged.length > 0) {
          const rolled = collectTypeRollupSeeds(afterLines, afterSymbols, bareChanged);
          for (const f of rolled.factoryNames) {
            scanSet.add(f);
            barrelSet.add(f);
          }
          for (const m of rolled.methodNames) {
            scanSet.add(m);
          }
          rollupSymbols = [...rolled.factoryNames, ...rolled.methodNames];
        }
      }

      targets.push({
        relFile: entry.relFile,
        absFile,
        displaySymbols: [...displaySet],
        scanSymbols: [...scanSet],
        barrelSymbols: [...barrelSet],
        ...(structural
          ? { changeKind: structural.fileKind, symbolChangeKinds: structural.symbolKinds }
          : {}),
        ...(rollupSymbols.length > 0 ? { rollupSymbols } : {}),
      });
    });
    if (diffTimedOut) budgetExceeded = true;

    if (targets.length === 0) {
      return {
        text: `${header}\n... [impact (${modeLabel}): ${diffTotalChanged} changed files, none readable on disk]`,
      };
    }
  }

  const resolver: WorkspaceModuleResolver = await getWorkspaceModuleResolver(cwd);
  const targetFileSet = new Set(targets.map((t) => t.relFile));

  const prodMap = new Map<string, ConeHitSummary>();
  const testMap = new Map<string, ConeHitSummary>();
  const allBarrels = new Set<string>();
  let docsCount = 0;
  let filteredUnrelatedBarrel = 0;
  let cosmeticSkipped = 0;

  const targetsTimedOut = await runWithConcurrency(targets, 4, deadline, async (target) => {
    if (Date.now() >= deadline) {
      budgetExceeded = true;
      return;
    }
    if (target.changeKind === "COSMETIC") {
      cosmeticSkipped += 1;
      return;
    }
    const [impDetails, matchingTests] = await Promise.all([
      findReverseImporterDetails({
        targetAbs: target.absFile,
        relTarget: target.relFile,
        cwd,
        searchRoot,
        resolver,
        symbolNames: target.barrelSymbols.length > 0 ? target.barrelSymbols : undefined,
        maxBarrelHops: 2,
        searchText,
        searchRegex,
      }),
      findMatchingTests(target.relFile, cwd),
    ]);

    for (const b of impDetails.barrels) allBarrels.add(b);

    const coneEntries = new Map<string, { viaBarrel?: string; isDirectTest?: boolean }>();
    for (const e of impDetails.all) {
      if (targetFileSet.has(e.file)) continue;
      if (!coneEntries.has(e.file)) {
        coneEntries.set(e.file, { ...(e.viaBarrel ? { viaBarrel: e.viaBarrel } : {}) });
      }
    }
    for (const tf of matchingTests) {
      if (targetFileSet.has(tf)) continue;
      const prev = coneEntries.get(tf);
      if (prev) {
        prev.isDirectTest = true;
      } else {
        coneEntries.set(tf, { isDirectTest: true });
      }
    }

    // Prioritize matching tests -> direct importers -> barrel-routed consumers
    const coneList = [...coneEntries.entries()]
      .sort(([, a], [, b]) => {
        const rankA = a.isDirectTest ? 0 : !a.viaBarrel ? 1 : 2;
        const rankB = b.isDirectTest ? 0 : !b.viaBarrel ? 1 : 2;
        return rankA - rankB;
      })
      .slice(0, MAX_CONE_READ_FILES);

    const recordHit = (
      relFile: string,
      info: { viaBarrel?: string; isDirectTest?: boolean },
      scan: { hitCount: number; callCount: number; sampleHits: string[] } | null,
    ) => {
      if (isDocsFilePath(relFile)) {
        docsCount += 1;
        return;
      }
      const isTest = isTestFilePath(relFile) || Boolean(info.isDirectTest);
      const bucket = isTest ? testMap : prodMap;
      const depth = info.viaBarrel ? 2 : 1;
      const existing = bucket.get(relFile);
      if (!existing) {
        bucket.set(relFile, {
          file: relFile,
          viaBarrel: info.viaBarrel,
          depth,
          isDirectTest: info.isDirectTest,
          hitCount: scan?.hitCount ?? 0,
          callCount: scan?.callCount ?? 0,
          sampleHits: scan?.sampleHits ?? [],
        });
      } else {
        existing.hitCount += scan?.hitCount ?? 0;
        existing.callCount += scan?.callCount ?? 0;
        if (depth < existing.depth) {
          existing.depth = depth;
          if (depth === 1) existing.viaBarrel = undefined;
        } else if (!existing.viaBarrel && info.viaBarrel && existing.depth > 1) {
          existing.viaBarrel = info.viaBarrel;
        }
        if (info.isDirectTest) existing.isDirectTest = true;
        for (const h of scan?.sampleHits ?? []) {
          if (existing.sampleHits.length < 3 && !existing.sampleHits.includes(h)) {
            existing.sampleHits.push(h);
          }
        }
      }
    };

    if (target.scanSymbols.length > 0) {
      const coneTimedOut = await runWithConcurrency(
        coneList,
        MAX_TOTAL_CONCURRENT_READS,
        deadline,
        async ([relFile, info]) => {
          if (isDocsFilePath(relFile)) {
            docsCount += 1;
            return;
          }
          const scan = await scanConeFileForSymbols(
            path.resolve(cwd, relFile),
            relFile,
            target.scanSymbols,
            withFd,
          );
          const isBarrelItself = allBarrels.has(relFile);
          // Precision filter: exclude barrel/importer cone files that never reference the target symbol(s)
          // (unless it is a direct matching test file or the re-exporting barrel itself).
          if ((!scan || scan.hitCount === 0) && !info.isDirectTest && !isBarrelItself) {
            filteredUnrelatedBarrel += 1;
            return;
          }
          recordHit(relFile, info, scan);
        },
      );
      if (coneTimedOut) budgetExceeded = true;
    } else {
      for (const [relFile, info] of coneList) {
        recordHit(relFile, info, null);
      }
    }
  });
  if (targetsTimedOut) budgetExceeded = true;

  // Co-change for primary non-cosmetic target file(s) if time remains
  const activeTargets = targets.filter((t) => t.changeKind !== "COSMETIC");
  const coChanges =
    Date.now() < deadline && activeTargets.length > 0
      ? [
          ...new Set(
            (
              await Promise.all(
                activeTargets.slice(0, 2).map((t) =>
                  findGitCoChanges(
                    t.relFile,
                    cwd,
                    Math.min(1_200, Math.max(250, deadline - Date.now())),
                  ),
                ),
              )
            ).flat(),
          ),
        ].slice(0, 5)
      : [];

  const sortCone = (a: ConeHitSummary, b: ConeHitSummary) =>
    (b.callCount > 0 ? 1 : 0) - (a.callCount > 0 ? 1 : 0) ||
    b.hitCount - a.hitCount ||
    (a.viaBarrel ? 1 : 0) - (b.viaBarrel ? 1 : 0) ||
    (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);

  const formatEntry = (e: ConeHitSummary): string => {
    const tags: string[] = [];
    if (e.viaBarrel) tags.push(`via ${e.viaBarrel}`);
    if (e.sampleHits.length > 0) {
      const more = e.hitCount > e.sampleHits.length ? `, +${e.hitCount - e.sampleHits.length}` : "";
      tags.push(`${e.sampleHits.join(", ")}${more}`);
    } else if (e.isDirectTest) {
      tags.push("matching test");
    }
    return tags.length > 0 ? `${e.file} (${tags.join(" · ")})` : e.file;
  };

  const cap = Math.max(1, Math.min(200, maxResults));
  const prodItems = [...prodMap.values()].sort(sortCone).slice(0, cap).map(formatEntry);
  const testItems = [...testMap.values()].sort(sortCone).slice(0, cap).map(formatEntry);

  const summaryParts = [
    `${prodMap.size} prod affected`,
    `${testMap.size} tests to run`,
  ];
  if (allBarrels.size > 0) summaryParts.push(`${allBarrels.size} barrel${allBarrels.size === 1 ? "" : "s"}`);
  if (filteredUnrelatedBarrel > 0) {
    summaryParts.push(`${filteredUnrelatedBarrel} unrelated cone skipped`);
  }
  if (cosmeticSkipped > 0) {
    summaryParts.push(`${cosmeticSkipped} cosmetic skipped`);
  }
  if (docsCount > 0) summaryParts.push(`${docsCount} docs`);
  if (diffTotalChanged > targets.length) {
    const extraOmitted = diffTotalChanged - targets.length;
    if (diffSkippedTests > 0 && extraOmitted === diffSkippedTests) {
      summaryParts.push(`${diffSkippedTests} test/doc edits`);
    } else {
      summaryParts.push(`+${extraOmitted} more changed files omitted`);
    }
  }
  if (budgetExceeded) summaryParts.push("time-capped");

  const metaLines: string[] = [];
  if (prodMap.size > 0 || testMap.size > 0) {
    let depth1Count = 0;
    let depth2Count = 0;
    for (const entry of prodMap.values()) {
      if (entry.depth <= 1) depth1Count += 1;
      else depth2Count += 1;
    }
    const depWord = prodMap.size === 1 ? "dependent" : "dependents";
    const testWord = testMap.size === 1 ? "test" : "tests";
    const depthDetail =
      prodMap.size > 0 ? ` (depth 1: ${depth1Count}, depth 2: ${depth2Count})` : "";
    metaLines.push(
      `Summary: ${prodMap.size} ${depWord}${depthDetail} · ${testMap.size} ${testWord}`,
    );
  }
  if (targets.length === 1) {
    metaLines.push(`... [target: ${formatImpactTargetLine(targets[0]!)}]`);
  }
  metaLines.push(`... [impact (${modeLabel}): ${summaryParts.join(" · ")}]`);

  const sections: Array<{ label: string; items: string[]; emptyText?: string }> = [];
  if (targets.length > 1) {
    sections.push({
      label: "Changed targets",
      items: targets.map(formatImpactTargetLine),
    });
  }
  sections.push(
    { label: "Affected production", items: prodItems, emptyText: "(none)" },
    { label: "Tests to run", items: testItems, emptyText: "(none)" },
    { label: "Git co-change", items: coChanges, emptyText: "(none)" },
  );

  return renderBudgetedMultiSection(header, metaLines, sections);
}
