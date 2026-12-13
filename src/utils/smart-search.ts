import { promises as fs } from "node:fs";
import path from "node:path";
import type { SymbolEntry } from "../tools/outliners/index.js";
import { execBinaryAsync, withNonInteractiveGitEnv } from "./exec-utils.js";
import { DEFAULT_IGNORE_DIRS, isLikelyBinary, resolvePath, toPosixPath } from "./fs-utils.js";
import {
  C_EXTS,
  JS_TS_EXTS,
  MAX_COCHANGE_FILES_PER_COMMIT,
  checkBarrelReExport,
  extractModuleImportRefs,
  getOrBuildWorkspaceImportGraph,
  getReverseAliasSpecifiers,
  getWorkspaceModuleResolver,
  isInsideDir,
  resolveModuleSpecifier,
  stripCommentsPreservingStrings,
  warmNearestTsConfig,
  type WorkspaceModuleResolver,
} from "./module-graph.js";

export { MAX_COCHANGE_FILES_PER_COMMIT };
import { sliceSafeChars } from "./output-filter.js";
import { formatDidYouMeanSuffix, isEnoentError } from "./path-suggest.js";

export { stripCommentsPreservingStrings };

export interface SmartSearchLine {
  lineNumber: number;
  text: string;
  isMatch: boolean;
  matchStart?: number;
  matchEnd?: number;
  symbolHint?: string;
}
export interface SmartFileMatches {
  file: string;
  lines: SmartSearchLine[];
  sizeHint?: string;
}
export type SymbolBucket = "definitions" | "exports/imports" | "usages" | "tests/comments";
export type SymbolExtractor = (filePath: string, content: string) => SymbolEntry[];
export interface RenderedSmartSection {
  text: string;
  customFit?: (charBudget: number, byteBudget: number) => string | null;
  matchCount?: number;
  hasTruncationFooter?: boolean;
}

export const SYMBOL_BUCKETS: readonly SymbolBucket[] = ["definitions", "exports/imports", "usages", "tests/comments"];
export const MAX_ENCLOSING_FILES = 20;
export const MAX_ENCLOSING_CONCURRENCY = 6;

const MAX_ENC_LINES = 40;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SYMBOL_SCAN_CAP = 200;
const SYMBOL_CAP_NO_DEFS_NOTE =
  "[note: 200-match cap reached with 0 definitions found — narrow path/glob to locate definitions]";
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[^.]+$|(?:^|\/)test_[^/]+\.py$|_test\.go$/i;
const BUILD_OR_CONFIG_TXT_RE =
  /(?:^|\/)(?:CMakeLists|requirements(?:[-_.][^/]*)?|constraints(?:[-_.][^/]*)?|robots|humans|security)\.txt$/i;
const CODE_EXTS_FOR_DOC_DIR = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".kt", ".kts", ".cs", ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp",
  ".rb", ".php", ".swift", ".scala", ".vue", ".svelte", ".lua", ".gd", ".zig", ".sh", ".ps1",
]);
const DOCS_DIR_RE = /(?:^|\/)(?:docs|documentation)\//i;
const DOCS_EXT_RE = /\.(?:md|mdx|markdown|rst|txt)$/i;
const DOCS_BASENAME_RE = /(?:^|\/)(?:README|CHANGELOG|CONTRIBUTING|LICENSE)(?:\.[^/]+)?$/i;
const MOCK_GEN_PATH_RE = /(?:^|\/)(?:__mocks__|__fixtures__|mocks|fixtures|generated)\/|\.(?:mock|fixture|gen|generated)\.[^.]+$/i;
const DOC_PATH_RE = /(?:^|\/)(?:docs?|documentation)\/|\.(?:md|mdx|rst|txt|adoc|org)$/i;
export const BARE_IDENTIFIER_RE = /^[A-Za-z_$][\w$]{2,63}$/;
const C_EXTS = new Set([".java", ".kt", ".kts", ".cs", ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx", ".m", ".mm", ".swift"]);
const JS_TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const STMT_KW_RE = /^(?:return|throw|await|yield|new|delete|typeof|case|else|raise|assert|del|go|defer|package|import|from|export|if|for|while|switch|catch|with)\b/;
const CTRL_KW_RE = /^(?:if|for|while|switch|catch|with)$/;
const GENERIC_DEF_RE = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|interface|type|(?:const\s+)?enum|namespace|def|func|pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|mod)|fn|struct|trait|mod)\s+[A-Za-z_$]/;
const GENERIC_VAR_FN_DEF_RE = /^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][A-Za-z0-9_$]*\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>|class\b)/;
const GENERIC_CALL_RE = /(?:^|[^A-Za-z0-9_$])(?!(?:if|for|while|switch|catch|with|return|else|case|throw|await|yield|typeof|delete|new|sizeof)\b)[A-Za-z_$][A-Za-z0-9_$]*\s*\(/;
const GENERIC_IMPORT_RE = /^(?:import\b|export\s+(?:type\s+)?\{|export\s+\*|from\s+\S+\s+import\b|(?:pub(?:\([^)]*\))?\s+)?use\s+|(?:module\.)?exports\b|#include\b)|\brequire\s*\(/;
const GENERIC_TYPE_RE = /(?:\b(?:extends|implements|as|impl)\s+[A-Za-z_$]|\)\s*:\s*[A-Z][A-Za-z0-9_<>[\]|&\s]*|->\s*[A-Za-z_$])/;

export type FileTier = "source" | "test" | "docs";
export type HitRole = "def" | "import" | "call" | "type" | "ident" | "comment";

export interface FileTierOptions {
  allowDocs?: boolean;
  allowTests?: boolean;
}

export interface FacetSummary {
  totalHits: number;
  fileCount: number;
  scanTruncated: boolean;
  roles: Record<HitRole, number>;
  testHits: number;
  testFiles: number;
  docsHits: number;
  docsFiles: number;
  areas: Array<{ area: string; hits: number; isSource: boolean }>;
  nextHints: string[];
}

export interface DiscoveryRung {
  label: "case-insensitive" | "identifier-split" | "substring-relax" | "token-relax";
  detail: string;
  type: "text" | "regex";
  pattern: string;
  caseSensitive: boolean;
  /** Linear token matcher payload for Node fallback (avoids regex backtracking). */
  linearTokens?: string[];
  linearMaxGap?: number;
}

const bLen = (s: string): number => Buffer.byteLength(s, "utf8");
export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const buildSymbolRegexPattern = (sym: string): string =>
  `${/^[A-Za-z0-9_]/.test(sym) ? "\\b" : ""}${escapeRegExp(sym)}${/[A-Za-z0-9_]$/.test(sym) ? "\\b" : ""}`;
export const isTestFilePath = (rel: string): boolean => TEST_PATH_RE.test(rel);
export const isDocsFilePath = (rel: string): boolean => {
  const posix = rel.replace(/\\/g, "/");
  if (BUILD_OR_CONFIG_TXT_RE.test(posix)) return false;
  if (DOCS_EXT_RE.test(posix) || DOCS_BASENAME_RE.test(posix)) return true;
  if (DOCS_DIR_RE.test(posix)) {
    const ext = path.posix.extname(posix).toLowerCase();
    return !CODE_EXTS_FOR_DOC_DIR.has(ext);
  }
  return false;
};
export const isMockOrGeneratedPath = (rel: string): boolean => MOCK_GEN_PATH_RE.test(rel);
export const isDocFilePath = (rel: string): boolean => DOC_PATH_RE.test(rel);
export const isBareIdentifier = (pattern: string): boolean => BARE_IDENTIFIER_RE.test(pattern);

/**
 * Bubbles files/lines matching symbol definition patterns to the front of a
 * plain `type: "text"` match list while preserving every exact matched line
 * and keeping every file entry unique.
 */
export function bubbleDefinitionMatches<T extends SmartFileMatches>(
  files: T[],
  pattern: string,
  caseSensitive = true,
): T[] {
  if (files.length < 3) return files;
  const classify = createSymbolClassifier(pattern, caseSensitive);
  const defFiles: T[] = [];
  const otherFiles: T[] = [];
  let anyChanged = false;

  for (const fm of files) {
    const defLines: SmartSearchLine[] = [];
    const restLines: SmartSearchLine[] = [];
    for (const line of fm.lines) {
      if (line.isMatch && classify(fm.file, line.text) === "definitions") {
        defLines.push(line);
      } else {
        restLines.push(line);
      }
    }
    if (defLines.length > 0) {
      if (otherFiles.length > 0 || (restLines.length > 0 && fm.lines[0] !== defLines[0])) {
        anyChanged = true;
      }
      defFiles.push(
        restLines.length > 0 ? { ...fm, lines: [...defLines, ...restLines] } : fm,
      );
    } else {
      otherFiles.push(fm);
    }
  }

  if (defFiles.length === 0 || !anyChanged) return files;
  return [...defFiles, ...otherFiles];
}
const C_PREPROCESSOR_LINE_RE =
  /^#\s*(?:include|include_next|define|undef|if|ifdef|ifndef|elif|else|endif|pragma|error|warning|line)\b/;
const PREPROCESSOR_EXTS = new Set([
  ".c", ".cc", ".cpp", ".cxx", ".c++",
  ".h", ".hh", ".hpp", ".hxx", ".h++",
  ".m", ".mm", ".inl", ".ipp", ".tpp",
  ".cs", ".cu", ".cuh", ".swift",
  ".glsl", ".hlsl", ".metal", ".vert", ".frag",
]);
export const isCommentLine = (t: string, relPath?: string): boolean => {
  if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("<!--")) return true;
  if (!t.startsWith("#")) return false;
  if (!C_PREPROCESSOR_LINE_RE.test(t)) return true;
  if (!relPath) return false;
  return !PREPROCESSOR_EXTS.has(path.posix.extname(relPath.replace(/\\/g, "/")).toLowerCase());
};

export function classifyFileTier(rel: string, opts: FileTierOptions = {}): FileTier {
  if (isDocsFilePath(rel)) return opts.allowDocs ? "source" : "docs";
  if (!opts.allowTests && (isTestFilePath(rel) || isMockOrGeneratedPath(rel))) return "test";
  return "source";
}

export function fileTierRank(rel: string, opts: FileTierOptions = {}): 0 | 1 | 2 {
  const tier = classifyFileTier(rel, opts);
  return tier === "source" ? 0 : tier === "test" ? 1 : 2;
}

function getPositiveGlob(glob?: string): string | null {
  if (!glob) return null;
  const trimmed = glob.trim();
  if (!trimmed || trimmed.startsWith("!")) return null;
  return trimmed;
}

export function shouldAllowDocsTier(query: { path?: string; glob?: string; fileType?: string }): boolean {
  if (query.fileType && /^(?:md|mdx|markdown|rst|txt)$/i.test(query.fileType.trim().replace(/^\./, ""))) {
    return true;
  }
  if (query.path && /(?:^|[\\/])(?:docs?|documentation)(?:$|[\\/])|\.(?:md|mdx|markdown|rst|txt)$/i.test(query.path)) {
    return true;
  }
  const posGlob = getPositiveGlob(query.glob);
  if (posGlob && /(?:^|[/,{])(?:docs?|documentation)(?:$|[/},])|\.(?:md|mdx|markdown|rst|txt)(?:$|[},])/i.test(posGlob)) {
    return true;
  }
  return false;
}

const ALLOW_TESTS_PATH_RE =
  /(?:^|[\\/])(?:test|tests|__tests__|spec|specs|__mocks__|__fixtures__|mocks|fixtures|generated)(?:$|[\\/])|\.(?:test|spec|mock|fixture|gen|generated)\.[^.]+$|(?:^|[\\/])test_[^\\/]+\.py$|_test\.go$/i;
const ALLOW_TESTS_GLOB_RE =
  /(?:^|[/,{])(?:test|tests|__tests__|spec|specs|__mocks__|__fixtures__|mocks|fixtures|generated)(?:$|[/},])|\.(?:test|spec|mock|fixture|gen|generated)\.|(?:^|[/,{*])test_[^/,}]*\.py|_test\.go(?:$|[},])/i;

export function shouldAllowTestsTier(query: { path?: string; glob?: string }): boolean {
  if (query.path && ALLOW_TESTS_PATH_RE.test(query.path)) {
    return true;
  }
  const posGlob = getPositiveGlob(query.glob);
  if (posGlob && ALLOW_TESTS_GLOB_RE.test(posGlob)) {
    return true;
  }
  return false;
}

export function demoteAndSortFiles<T extends { file: string }>(
  files: T[],
  opts: FileTierOptions = {},
): { files: T[]; testFiles: number; docsFiles: number } {
  let testFiles = 0;
  let docsFiles = 0;
  if (files.length <= 1) {
    for (const f of files) {
      const tier = classifyFileTier(f.file, opts);
      if (tier === "test") testFiles++;
      else if (tier === "docs") docsFiles++;
    }
    return { files, testFiles, docsFiles };
  }
  const tierRank: Record<FileTier, number> = { source: 0, test: 1, docs: 2 };
  const decorated = files.map((item, idx) => {
    const tier = classifyFileTier(item.file, opts);
    if (tier === "test") testFiles++;
    else if (tier === "docs") docsFiles++;
    return { item, rank: tierRank[tier], idx };
  });
  if (testFiles === 0 && docsFiles === 0) {
    return { files, testFiles: 0, docsFiles: 0 };
  }
  decorated.sort((a, b) => a.rank - b.rank || a.idx - b.idx);
  return { files: decorated.map((d) => d.item), testFiles, docsFiles };
}

export function getAreaKey(relPosix: string): string {
  const clean = relPosix.replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = clean.split("/");
  if (parts.length <= 1) return "(root)";
  if (parts.length === 2) return parts[0]!;
  return `${parts[0]!}/${parts[1]!}`;
}

const PROSE_DOC_EXTS = new Set([".md", ".mdx", ".markdown", ".rst", ".txt"]);
const isProseDocFile = (rel: string): boolean =>
  PROSE_DOC_EXTS.has(path.posix.extname(rel.replace(/\\/g, "/")).toLowerCase());

export function createHitRoleClassifier(
  needle: string,
  caseSensitive: boolean,
  isIdentifierNeedle: boolean,
  symbolPatternOverride?: string,
): (relPath: string, lineText: string) => HitRole {
  if (isIdentifierNeedle && needle.trim().length > 0) {
    const sym = needle.trim();
    const fl = caseSensitive ? "" : "i";
    const s = symbolPatternOverride ?? buildSymbolRegexPattern(sym);
    // Pass allowTests/allowDocs: true so role reflects line syntax (e.g. defs inside test files
    // still count as `def`), while test/docs demotion counts are tracked independently by tier.
    const symClassify = createSymbolClassifier(
      sym,
      caseSensitive,
      { allowTests: true, allowDocs: true },
      symbolPatternOverride,
    );
    const callRe = new RegExp(`(?:^|[^A-Za-z0-9_$])${s}\\s*(?:<[^>()]{1,60}>)?\\s*\\(`, fl);
    const typeRe = new RegExp(
      `(?:\\)\\s*:\\s*(?:readonly\\s+)?${s}(?![A-Za-z0-9_$])|\\b(?:const|let|var|type|interface|readonly|param|return)\\b[^=?\\n]*:\\s*(?:readonly\\s+)?${s}(?![A-Za-z0-9_$])|[A-Za-z_$][A-Za-z0-9_$]*<\\s*(?:readonly\\s+)?${s}(?![A-Za-z0-9_$])|\\b(?:extends|implements|as|impl|instanceof)\\s+${s}(?![A-Za-z0-9_$])|->\\s*${s}(?![A-Za-z0-9_$]))`,
      fl,
    );
    return (rel, line) => {
      const t = line.trim();
      if (!t || isCommentLine(t, rel) || isProseDocFile(rel)) return "comment";
      if (GENERIC_IMPORT_RE.test(t)) return "import";
      const bucket = symClassify(rel, line);
      if (bucket === "definitions") return "def";
      if (bucket === "exports/imports") return "import";
      if (callRe.test(t)) return "call";
      if (typeRe.test(t)) return "type";
      return "ident";
    };
  }

  return (rel, line) => {
    const t = line.trim();
    if (!t || isCommentLine(t, rel) || isProseDocFile(rel)) return "comment";
    if (GENERIC_IMPORT_RE.test(t)) return "import";
    if (GENERIC_DEF_RE.test(t) || GENERIC_VAR_FN_DEF_RE.test(t)) return "def";
    if (GENERIC_CALL_RE.test(t)) return "call";
    if (GENERIC_TYPE_RE.test(t)) return "type";
    return "ident";
  };
}

export function computeFacetSummary(params: {
  files: SmartFileMatches[];
  needle: string;
  queryType: "text" | "regex" | "symbol";
  caseSensitive: boolean;
  scanTruncated: boolean;
  tierOpts?: FileTierOptions;
  symbolPatternOverride?: string;
  scopedPath?: string;
  baseCwd?: string;
}): FacetSummary {
  const {
    files,
    needle,
    queryType,
    caseSensitive,
    scanTruncated,
    tierOpts = {},
    symbolPatternOverride,
    scopedPath,
    baseCwd,
  } = params;
  const isIdent =
    queryType === "symbol" ||
    Boolean(symbolPatternOverride) ||
    /^[A-Za-z_$][A-Za-z0-9_$]{1,63}$/.test(needle.trim());
  const classifyRole = createHitRoleClassifier(needle, caseSensitive, isIdent, symbolPatternOverride);
  const roles: Record<HitRole, number> = {
    def: 0,
    call: 0,
    import: 0,
    type: 0,
    ident: 0,
    comment: 0,
  };
  let totalHits = 0;
  let testHits = 0;
  let testFiles = 0;
  let docsHits = 0;
  let docsFiles = 0;
  const areaMap = new Map<string, { hits: number; sourceHits: number }>();

  for (const fm of files) {
    let fileHits = 0;
    const tier = classifyFileTier(fm.file, tierOpts);
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      fileHits += 1;
      totalHits += 1;
      const role = classifyRole(fm.file, line.text);
      roles[role] += 1;
    }
    if (fileHits === 0) continue;
    if (tier === "test") {
      testHits += fileHits;
      testFiles += 1;
    } else if (tier === "docs") {
      docsHits += fileHits;
      docsFiles += 1;
    }
    const area = getAreaKey(fm.file);
    const cur = areaMap.get(area) ?? { hits: 0, sourceHits: 0 };
    cur.hits += fileHits;
    if (tier === "source") cur.sourceHits += fileHits;
    areaMap.set(area, cur);
  }

  const areas = [...areaMap.entries()]
    .map(([area, v]) => ({ area, hits: v.hits, isSource: v.sourceHits > 0 }))
    .sort((a, b) => b.hits - a.hits || (a.area < b.area ? -1 : 1));

  const nextHints: string[] = [];
  let normScoped = "";
  if (scopedPath) {
    if (baseCwd && path.isAbsolute(scopedPath)) {
      const rel = path.relative(baseCwd, scopedPath);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        normScoped = rel.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
      }
    } else {
      normScoped = scopedPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    }
  }
  const isAlreadyScopedTo = (area: string): boolean =>
    Boolean(normScoped) && (normScoped === area || normScoped.startsWith(`${area}/`));
  const topSourceArea =
    areas.find((a) => a.isSource && a.area !== "(root)" && !isAlreadyScopedTo(a.area)) ??
    areas.find((a) => a.area !== "(root)" && !isAlreadyScopedTo(a.area));
  if (topSourceArea) {
    nextHints.push(`path:${JSON.stringify(topSourceArea.area)}`);
  }
  if (queryType === "text" && isIdent) {
    nextHints.push('type:"symbol"');
  }
  nextHints.push('outputMode:"count"');

  return {
    totalHits,
    fileCount: files.length,
    scanTruncated,
    roles,
    testHits,
    testFiles,
    docsHits,
    docsFiles,
    areas,
    nextHints,
  };
}

export function shouldShowFacetHeader(summary: FacetSummary): boolean {
  return summary.fileCount >= 3 && (summary.totalHits >= 12 || summary.scanTruncated);
}

export function formatFacetHeaderLines(summary: FacetSummary): {
  facetsLine: string;
  areasLine?: string;
  nextLine?: string;
} {
  const roleOrder: HitRole[] = ["def", "call", "import", "type", "ident", "comment"];
  const roleParts = roleOrder.filter((r) => summary.roles[r] > 0).map((r) => `${r} ${summary.roles[r]}`);
  const demotedParts: string[] = [];
  if (summary.testHits > 0) demotedParts.push(`${summary.testHits} test`);
  if (summary.docsHits > 0) demotedParts.push(`${summary.docsHits} docs`);
  const demotedStr = demotedParts.length > 0 ? ` · demoted: ${demotedParts.join(", ")}` : "";
  const hitLabel = `${summary.totalHits}${summary.scanTruncated ? "+" : ""} hits`;
  const roleStr = roleParts.length > 0 ? ` · ${roleParts.join(" ")}` : "";
  const facetsLine = `... [facets: ${hitLabel} · ${summary.fileCount} files${roleStr}${demotedStr}]`;

  let areasLine: string | undefined;
  if (summary.areas.length >= 2) {
    const shown = summary.areas.slice(0, 4).map((a) => `${a.area} (${a.hits})`);
    const more = summary.areas.length > 4 ? ` · +${summary.areas.length - 4} more` : "";
    areasLine = `... [areas: ${shown.join(" · ")}${more}]`;
  }

  const nextLine = summary.nextHints.length > 0 ? `... [next: ${summary.nextHints.join(" | ")}]` : undefined;
  return { facetsLine, areasLine, nextLine };
}

export function fitFacetBlock(
  lines: { facetsLine: string; areasLine?: string; nextLine?: string },
  availChars: number,
  availBytes: number,
): string {
  const candidates: string[] = [];
  const all = [lines.facetsLine, lines.areasLine, lines.nextLine].filter((x): x is string => Boolean(x));
  if (all.length >= 2) candidates.push(all.join("\n"));
  if (lines.areasLine && lines.nextLine) candidates.push(`${lines.facetsLine}\n${lines.areasLine}`);
  if (lines.nextLine && !lines.areasLine) candidates.push(`${lines.facetsLine}\n${lines.nextLine}`);
  candidates.push(lines.facetsLine);
  const seen = new Set<string>();
  for (const cand of candidates) {
    if (seen.has(cand)) continue;
    seen.add(cand);
    if (cand.length <= availChars && bLen(cand) <= availBytes) {
      return cand;
    }
  }
  return "";
}

export function splitIdentifierTokens(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || /[\s/\\.*+?^${}()|[\]]/.test(trimmed)) return [];
  const normalized = trimmed
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ");
  return normalized
    .split(/\s+/)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length > 0);
}

function countIdentifierChars(s: string): number {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (/[A-Za-z0-9_$]/.test(ch)) count++;
  }
  return count;
}

/**
 * Build a deterministic, bounded discovery ladder (greeg-inspired) when an exact
 * `symbol` or `text` search yields 0 matches.
 *
 * Contract: `caseSensitive` defaults to `true` (omitted === explicit `true`), so
 * default strict searches never silently relax case or match substrings (preserving
 * 0-reference refactor verification). Passing `caseSensitive: false` opts into
 * exploratory relaxation rungs (identifier-split, substring-relax >= 5 ident chars,
 * and token-relax).
 */
export function buildDiscoveryLadderRungs(params: {
  queryType: "symbol" | "text";
  pattern: string;
  explicitCaseSensitive?: boolean;
  multiline?: boolean;
}): DiscoveryRung[] {
  const { queryType, pattern, explicitCaseSensitive, multiline = false } = params;
  // Treat omitted `caseSensitive` identically to explicit `caseSensitive: true`.
  if (explicitCaseSensitive !== false) return [];

  const trimmed = pattern.trim();
  if (!trimmed) return [];
  const rungs: DiscoveryRung[] = [];
  const identChars = countIdentifierChars(trimmed);

  // Rung 1: camelCase / snake_case / kebab-case cross-style matching (e.g. SpawnBlocking -> spawn_blocking)
  const tokens = splitIdentifierTokens(trimmed);
  if (tokens.length >= 2 && tokens.length <= 6 && identChars >= 5) {
    const joined = tokens.map(escapeRegExp).join("[_-]?");
    const firstTok = tokens[0]!;
    const lastTok = tokens[tokens.length - 1]!;
    const leftBound = /^[A-Za-z0-9_]/.test(firstTok) ? "\\b" : "";
    const rightBound = /[A-Za-z0-9_]$/.test(lastTok) ? "\\b" : "";
    const wrapped = queryType === "symbol" ? `${leftBound}${joined}${rightBound}` : joined;
    rungs.push({
      label: "identifier-split",
      detail: tokens.join(" / "),
      type: "regex",
      pattern: wrapped,
      caseSensitive: false,
    });
  }

  // Rung 2: drop word-boundary on symbol (prefix/substring), or relax whitespace on multi-word text
  if (queryType === "symbol" && identChars >= 5 && /^[A-Za-z0-9_$-]+$/.test(trimmed)) {
    rungs.push({
      label: "substring-relax",
      detail: `*${trimmed}*`,
      type: "regex",
      pattern: escapeRegExp(trimmed),
      caseSensitive: false,
    });
  } else if (queryType === "text" && /\s/.test(trimmed)) {
    const words = trimmed.split(/\s+/).filter((w) => w.length >= 2);
    if (words.length >= 2 && words.length <= 4) {
      const gap = multiline ? "[\\s\\S]{0,40}" : "[^\\n]{0,40}";
      rungs.push({
        label: "token-relax",
        detail: words.join(" ... "),
        type: "regex",
        pattern: words.map(escapeRegExp).join(gap),
        caseSensitive: false,
        linearTokens: words,
        linearMaxGap: 40,
      });
    }
  }

  return rungs;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, Math.trunc(concurrency)), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await worker(items[idx]!);
      }
    }),
  );
}

export function createSymbolClassifier(
  symbol: string,
  caseSensitive = true,
  tierOpts: FileTierOptions = {},
  symbolPatternOverride?: string,
): (relPath: string, lineText: string) => SymbolBucket {
  const fl = caseSensitive ? "" : "i";
  const s = symbolPatternOverride ?? buildSymbolRegexPattern(symbol);
  const mod = "(?:public|private|protected|internal|static|final|abstract|sealed|partial|readonly|virtual|override|async|synchronized|inline|constexpr|explicit|extern|friend|get|set)";
  const impExpRe = new RegExp(`^(?:import\\b|export\\s+(?:type\\s+)?\\{|export\\s+\\*|export\\s+default\\s+${s}(?![A-Za-z0-9_$])|from\\s+\\S+\\s+import\\b|(?:pub(?:\\([^)]*\\))?\\s+)?use\\s+|(?:module\\.)?exports(?:\\.[A-Za-z0-9_$]+)?\\s*=)|\\brequire\\s*\\(`, fl);
  const defRes = [
    `^#\\s*define\\s+${s}(?=\\s|$|\\()`,
    `^(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\s*\\*?|class|interface|type|(?:const\\s+)?enum|namespace)\\s+${s}(?=\\s|[<(={:;]|$)`,
    `^(?:export\\s+)?(?:declare\\s+)?(?:const|let|var)\\s+${s}\\s*(?::[^=]+)?=(?!=)`,
    `^(?:${mod}\\s+)+\\*?${s}\\s*(?:<[^>]*>)?\\s*\\(`,
    `^(?:(?:async\\s+)?def\\s+${s}\\s*\\(|class\\s+${s}\\s*(?:\\(|:))`,
    `^(?:func\\s+(?:\\([^)]*\\)\\s*)?${s}\\s*(?:\\[[^\\]]*\\])?\\s*\\(|type\\s+${s}(?=\\s|\\[|$))`,
    `^(?:pub(?:\\([^)]*\\))?\\s+)?(?:default\\s+)?(?:const\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:extern(?:\\s+"[^"]*")?\\s+)?(?:fn|struct|enum|trait|type|mod|macro_rules!)\\s+${s}(?=\\s|[<({:;!]|$)`,
    `^(?:(?:${mod}|template\\s*<[^>]*>)\\s+)*(?:class|interface|struct|enum|record)\\s+${s}(?=\\s|[<:{;]|$)`,
    `^${mod}\\s+[A-Za-z0-9_:<>,\\s*&[\\]?~]+\\s+(?:[A-Za-z_][A-Za-z0-9_:]*::)?${s}\\s*(?:<[^>]*>)?\\s*\\(`,
  ].map((p) => new RegExp(p, fl));
  const bareMethodRe = new RegExp(`^\\*?${s}\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?::[^{;]+)?\\s*\\{`, fl);
  const cMethodRe = new RegExp(`^[A-Za-z_~][A-Za-z0-9_:<>,\\s*&[\\]?]*\\s+(?:[A-Za-z_][A-Za-z0-9_:]*::)?${s}\\s*(?:<[^>]*>)?\\s*\\(`, fl);
  const isCtrl = CTRL_KW_RE.test(symbol);

  return (rel, line) => {
    const t = line.trim();
    if (!t || isCommentLine(t, rel) || classifyFileTier(rel, tierOpts) !== "source") return "tests/comments";
    if (impExpRe.test(t)) return "exports/imports";
    if (defRes.some((re) => re.test(t)) || (!isCtrl && bareMethodRe.test(t))) return "definitions";
    if (C_EXTS.has(path.posix.extname(rel).toLowerCase()) && !STMT_KW_RE.test(t) && cMethodRe.test(t)) return "definitions";
    return "usages";
  };
}

function shrinkLine(prefix: string, text: string, maxC: number, maxB: number): string | null {
  const ac = maxC - prefix.length;
  const ab = maxB - bLen(prefix);
  if (ac < 12 || ab < 12) return null;
  let w = Math.min(text.length, Math.max(8, Math.min(ac, ab) - 3));
  for (let i = 0; i < 6; i++) {
    const c = `${prefix}${sliceSafeChars(text, w)}${w < text.length ? "..." : ""}`;
    const cb = bLen(c);
    if (c.length <= maxC && cb <= maxB) return c;
    w = Math.floor(w * Math.min(ac / c.length, ab / cb)) - 2;
    if (w < 8) break;
  }
  return null;
}

interface RenderItem {
  bucket?: SymbolBucket;
  file: string;
  body: string;
  compactBody?: string;
  shrinkPrefix?: string;
  shrinkText?: string;
  hitCount: number;
}

function capBucketedItems(items: RenderItem[], maxHits: number, unit: "hits" | "blocks") {
  const kept: RenderItem[] = [];
  let keptHits = 0;
  let omNonTest = 0;
  let omTest = 0;
  for (const it of items) {
    if (keptHits < maxHits) {
      kept.push(it);
      keptHits += it.hitCount;
    } else if (it.bucket === "tests/comments") omTest += it.hitCount;
    else omNonTest += unit === "hits" ? it.hitCount : 1;
  }
  return { kept, omNonTest, omTest };
}

function createBudgetedRenderer(
  header: string,
  items: RenderItem[],
  bucketed: boolean,
  unit: "hits" | "blocks",
  baseOmNonTest: number,
  baseOmTest: number,
  scanTruncated: boolean,
  budgetExceeded: boolean,
  leadNote?: string,
  extraFooterNote?: string,
  facetLines?: { facetsLine: string; areasLine?: string; nextLine?: string },
  discoveryNote?: string,
  shortDiscoveryNote?: string,
): RenderedSmartSection {
  if (items.length === 0) {
    return {
      text: `${header}\n${budgetExceeded ? "(no matches before scan budget reached — narrow 'path' or 'glob')" : "(no matches)"}`,
      matchCount: 0,
      hasTruncationFooter: false,
    };
  }
  const makeFooter = (omNonTest: number, omTest: number, shown: number): string => {
    if (!bucketed) {
      if (omNonTest > 0 || scanTruncated || budgetExceeded || extraFooterNote) {
        const extras: string[] = [];
        if (extraFooterNote) extras.push(extraFooterNote);
        if (budgetExceeded) extras.push("scan budget reached");
        const suffix = extras.length ? `; ${extras.join("; ")}` : "";
        return `\n... [truncated: showed ${shown} of ${items.length}${scanTruncated ? "+" : ""} enclosing blocks${suffix}]`;
      }
      return "";
    }
    const p: string[] = [];
    if (omNonTest > 0) p.push(`+${omNonTest}${scanTruncated ? "+" : ""} more ${unit}`);
    if (omTest > 0) p.push(`+${omTest}${scanTruncated && omNonTest === 0 ? "+" : ""} hits in tests/comments`);
    if (!omNonTest && !omTest && scanTruncated) p.push(`truncated at ${shown} matches`);
    if (extraFooterNote) p.push(extraFooterNote);
    if (budgetExceeded) p.push("scan budget reached — narrow 'path' or 'glob'");
    return p.length ? `\n... (${p.join("; ")})` : "";
  };

  const render = (cb: number, bb: number): string | null => {
    const bounded = Number.isFinite(cb) || Number.isFinite(bb);
    let hdr = header;
    // Never emit relaxed discovery matches without retaining a provenance tag.
    if (discoveryNote) {
      const withFullDisc = `${hdr}\n${discoveryNote}`;
      if (!bounded || (cb > withFullDisc.length + 32 && bb > bLen(withFullDisc) + 32)) {
        hdr = withFullDisc;
      } else {
        const fallbackTag = shortDiscoveryNote ?? "... [discovery: relaxed]";
        const withShortDisc = `${hdr}\n${fallbackTag}`;
        if (cb > withShortDisc.length + 24 && bb > bLen(withShortDisc) + 24) {
          hdr = withShortDisc;
        } else {
          return null;
        }
      }
    }
    if (facetLines) {
      const reserveForBody = bounded ? Math.max(260, Math.floor(cb * 0.55)) : 0;
      const reserveBytes = bounded ? Math.max(260, Math.floor(bb * 0.55)) : 0;
      const availC = bounded ? cb - hdr.length - 1 - reserveForBody : Infinity;
      const availB = bounded ? bb - bLen(hdr) - 1 - reserveBytes : Infinity;
      const facetBlock = availC > 0 && availB > 0 ? fitFacetBlock(facetLines, availC, availB) : "";
      if (facetBlock) {
        hdr = `${hdr}\n${facetBlock}`;
      }
    }
    if (leadNote) {
      const withLead = `${hdr}\n${leadNote}`;
      if (!bounded || (cb > withLead.length + 24 && bb > bLen(withLead) + 24)) {
        hdr = withLead;
      }
    }
    const hdrB = bLen(hdr);
    if (bounded && (cb <= hdr.length + 24 || bb <= hdrB + 24)) return null;
    const totalItemHits = items.reduce((a, b) => a + b.hitCount, 0);
    const maxFtr = makeFooter(
      baseOmNonTest + (unit === "hits" ? totalItemHits : items.length),
      baseOmTest + totalItemHits,
      items.length,
    );
    const resC = bounded ? maxFtr.length : 0;
    const resB = bounded ? bLen(maxFtr) : 0;

    const parts = [hdr];
    let usedC = hdr.length, usedB = hdrB, shown = 0, omNonTest = baseOmNonTest, omTest = baseOmTest, stopped = false;
    let lastBucket: SymbolBucket | undefined, lastFile: string | undefined;

    for (const it of items) {
      if (stopped) {
        if (bucketed && it.bucket === "tests/comments") omTest += it.hitCount;
        else omNonTest += unit === "hits" ? it.hitCount : 1;
        continue;
      }
      const needB = Boolean(bucketed && it.bucket && it.bucket !== lastBucket);
      const pfx = `${needB ? `\n[${it.bucket}]` : ""}${needB || it.file !== lastFile ? `\n${it.file}` : ""}`;
      const pfxB = bLen(pfx);
      let chunk = `\n${it.body}`;
      let chunkB = bLen(chunk);
      const fits = (c: number, b: number) => !bounded || (usedC + pfx.length + c + resC <= cb && usedB + pfxB + b + resB <= bb);

      if (!fits(chunk.length, chunkB)) {
        if (shown > 0) {
          stopped = true;
          if (bucketed && it.bucket === "tests/comments") omTest += it.hitCount;
          else omNonTest += unit === "hits" ? it.hitCount : 1;
          continue;
        }
        const comp = it.compactBody ? `\n${it.compactBody}` : null;
        if (comp && fits(comp.length, bLen(comp))) {
          chunk = comp;
          chunkB = bLen(comp);
        } else {
          const s = shrinkLine(it.shrinkPrefix ?? "", it.shrinkText ?? it.body, cb - usedC - pfx.length - resC - 1, bb - usedB - pfxB - resB - 1);
          if (!s) return null;
          chunk = `\n${s}`;
          chunkB = bLen(chunk);
        }
        stopped = true;
      }
      parts.push(pfx, chunk);
      usedC += pfx.length + chunk.length;
      usedB += pfxB + chunkB;
      shown += 1;
      lastBucket = it.bucket;
      lastFile = it.file;
    }
    if (!shown) return null;
    const out = parts.join("");
    const ftr = makeFooter(omNonTest, omTest, shown);
    if (!ftr) return out;
    const full = `${out}${ftr}`;
    if (full.length <= cb && bLen(full) <= bb) return full;
    if (omTest > 0) {
      const sh = `${out}\n... (+${omTest} hits in tests/comments)`;
      if (sh.length <= cb && bLen(sh) <= bb) return sh;
    }
    return out;
  };
  const totalHits = items.reduce((a, b) => a + b.hitCount, 0);
  const hasTruncationFooter = makeFooter(baseOmNonTest, baseOmTest, items.length).length > 0;
  return {
    text: render(Infinity, Infinity) ?? `${header}\n(no matches)`,
    customFit: render,
    matchCount: totalHits,
    hasTruncationFooter,
  };
}

export function buildSymbolSection(params: {
  header: string;
  files: SmartFileMatches[];
  symbol: string;
  caseSensitive: boolean;
  maxResults: number;
  scanTruncated: boolean;
  budgetExceeded?: boolean;
  tierOpts?: FileTierOptions;
  discoveryNote?: string;
  shortDiscoveryNote?: string;
  symbolPatternOverride?: string;
  scopedPath?: string;
  baseCwd?: string;
  formatSnippet: (line: SmartSearchLine) => string;
}): RenderedSmartSection {
  const {
    header,
    files,
    symbol,
    caseSensitive,
    maxResults,
    scanTruncated,
    budgetExceeded = false,
    tierOpts = {},
    discoveryNote,
    shortDiscoveryNote,
    symbolPatternOverride,
    scopedPath,
    baseCwd,
    formatSnippet,
  } = params;
  const classify = createSymbolClassifier(symbol, caseSensitive, tierOpts, symbolPatternOverride);
  const buckets: Record<SymbolBucket, RenderItem[]> = { definitions: [], "exports/imports": [], usages: [], "tests/comments": [] };
  let rawMatchCount = 0;
  for (const fm of files) {
    const displayFile = fm.sizeHint ? `${fm.file} ${fm.sizeHint}` : fm.file;
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      rawMatchCount += 1;
      const bucket = classify(fm.file, line.text);
      const prefix = `  ${line.lineNumber}: `;
      const hintSuffix = line.symbolHint ? ` ${line.symbolHint}` : "";
      buckets[bucket].push({ bucket, file: displayFile, body: `${prefix}${formatSnippet(line)}${hintSuffix}`, shrinkPrefix: prefix, shrinkText: line.text, hitCount: 1 });
    }
  }
  const ordered = SYMBOL_BUCKETS.flatMap((b) => buckets[b]);
  const { kept, omNonTest, omTest } = capBucketedItems(ordered, maxResults, "hits");
  const leadNote =
    buckets.definitions.length === 0 &&
    rawMatchCount > 0 &&
    (rawMatchCount >= SYMBOL_SCAN_CAP || scanTruncated)
      ? SYMBOL_CAP_NO_DEFS_NOTE
      : undefined;
  const facetSummary = computeFacetSummary({
    files,
    needle: symbol,
    queryType: "symbol",
    caseSensitive,
    scanTruncated,
    tierOpts,
    symbolPatternOverride,
    scopedPath,
    baseCwd,
  });
  const facetLines = shouldShowFacetHeader(facetSummary)
    ? formatFacetHeaderLines(facetSummary)
    : undefined;
  return createBudgetedRenderer(
    header,
    kept,
    true,
    "hits",
    omNonTest,
    omTest,
    scanTruncated,
    budgetExceeded,
    leadNote,
    undefined,
    facetLines,
    discoveryNote,
    shortDiscoveryNote,
  );
}

export function findInnermostSymbol(symbols: SymbolEntry[], ln: number): SymbolEntry | null {
  let best: SymbolEntry | null = null;
  let bestSpan = Infinity;
  for (const s of symbols) {
    if (s.startLine > ln || ln > s.endLine) continue;
    const span = s.endLine - s.startLine;
    if (!best || span < bestSpan || (span === bestSpan && (s.depth > best.depth || (s.depth === best.depth && s.startLine > best.startLine)))) {
      best = s;
      bestSpan = span;
    }
  }
  return best;
}

const fmtCodeLine = (lines: string[], ln: number, hit: boolean): string => {
  const raw = lines[ln - 1] ?? "";
  return `${hit ? ">" : " "} ${ln}: ${raw.length > 240 ? `${sliceSafeChars(raw, 240)}...` : raw}`;
};

function renderEnclosingBlock(sym: SymbolEntry | null, hits: number[], lines: string[], fallback?: string) {
  const sorted = [...new Set(hits)].sort((a, b) => a - b);
  const hitSet = new Set(sorted);
  if (!sym) {
    const out = sorted.map((ln) => {
      if (lines.length) return fmtCodeLine(lines, ln, true);
      const raw = fallback ?? "";
      return `> ${ln}: ${raw.length > 240 ? `${sliceSafeChars(raw, 240)}...` : raw}`;
    });
    return { body: out.join("\n"), compactBody: out[0] ?? "", lastHitLine: out[0] ?? "" };
  }
  const start = Math.max(1, sym.startLine);
  const end = Math.min(Math.max(start, sym.endLine), lines.length || sym.endLine);
  const hdr = `  [${sym.kind} ${sym.name} ${end > start ? `L${start}-L${end}` : `L${start}`}]`;
  const h0 = sorted[0]!;
  const h0Line = fmtCodeLine(lines, h0, true);
  const compact = [hdr, fmtCodeLine(lines, start, hitSet.has(start)), ...(h0 !== start ? [...(h0 > start + 1 ? ["  ..."] : []), h0Line] : [])].join("\n");

  if (end - start + 1 <= MAX_ENC_LINES) {
    const out = [hdr];
    for (let ln = start; ln <= end; ln++) out.push(fmtCodeLine(lines, ln, hitSet.has(ln)));
    return { body: out.join("\n"), compactBody: compact, lastHitLine: h0Line };
  }

  let ivs: Array<[number, number]> = [[start, Math.min(end, start + 2)]];
  const omitted: number[] = [];
  for (const hit of sorted) {
    const merged: Array<[number, number]> = [];
    for (const [lo, hi] of [...ivs, [Math.max(start, hit - 3), Math.min(end, hit + 3)] as [number, number]].sort((a, b) => a[0] - b[0])) {
      const prev = merged.at(-1);
      if (prev && lo <= prev[1] + 1) prev[1] = Math.max(prev[1], hi);
      else merged.push([lo, hi]);
    }
    if (merged.reduce((a, [lo, hi]) => a + hi - lo + 1, 0) <= MAX_ENC_LINES) ivs = merged;
    else omitted.push(hit);
  }
  const out = [hdr];
  let prevEnd = 0;
  for (const [lo, hi] of ivs) {
    if (prevEnd > 0 && lo > prevEnd + 1) out.push("  ...");
    for (let ln = lo; ln <= hi; ln++) out.push(fmtCodeLine(lines, ln, hitSet.has(ln)));
    prevEnd = hi;
  }
  if (omitted.length) out.push(`  ... (+${omitted.length} more hits in symbol at ${omitted.slice(0, 4).map((l) => `L${l}`).join(",")}${omitted.length > 4 ? ",..." : ""})`);
  else if (prevEnd < end) out.push("  ...");
  return { body: out.join("\n"), compactBody: compact, lastHitLine: h0Line };
}

export async function buildEnclosingSection(params: {
  header: string;
  baseCwd: string;
  files: SmartFileMatches[];
  extractSymbols: SymbolExtractor;
  symbolMode?: { symbol: string; caseSensitive: boolean; maxResults: number; symbolPatternOverride?: string };
  scanTruncated: boolean;
  budgetExceeded?: boolean;
  tierOpts?: FileTierOptions;
  discoveryNote?: string;
  shortDiscoveryNote?: string;
  maxEnclosingFiles?: number;
  enclosingConcurrency?: number;
}): Promise<RenderedSmartSection> {
  const {
    header,
    baseCwd,
    files,
    extractSymbols,
    symbolMode,
    scanTruncated,
    budgetExceeded = false,
    tierOpts = {},
    discoveryNote,
    shortDiscoveryNote,
    maxEnclosingFiles = MAX_ENCLOSING_FILES,
    enclosingConcurrency = MAX_ENCLOSING_CONCURRENCY,
  } = params;

  const classify = symbolMode
    ? createSymbolClassifier(symbolMode.symbol, symbolMode.caseSensitive, tierOpts, symbolMode.symbolPatternOverride)
    : null;
  const rank = (b?: SymbolBucket) => SYMBOL_BUCKETS.indexOf(b ?? "usages");

  const uniqueFiles: Array<{ file: string; bestRank: number; order: number }> = [];
  const seenFiles = new Set<string>();
  for (const fm of files) {
    if (seenFiles.has(fm.file)) continue;
    let hasMatch = false;
    let bestRank = classify ? SYMBOL_BUCKETS.length : fileTierRank(fm.file, tierOpts);
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      hasMatch = true;
      if (classify) {
        const r = rank(classify(fm.file, line.text));
        if (r < bestRank) bestRank = r;
      }
    }
    if (!hasMatch) continue;
    seenFiles.add(fm.file);
    uniqueFiles.push({ file: fm.file, bestRank, order: uniqueFiles.length });
  }

  const effectiveFileCap = Math.max(1, Math.trunc(maxEnclosingFiles));
  const filesToInspect = [...uniqueFiles]
    .sort((a, b) => a.bestRank - b.bestRank || a.order - b.order)
    .slice(0, effectiveFileCap);
  const cappedEnclosingFiles = uniqueFiles.length > filesToInspect.length;

  const fileData = new Map<string, { lines: string[]; symbols: SymbolEntry[] }>();
  await runWithConcurrency(filesToInspect, enclosingConcurrency, async ({ file }) => {
    try {
      const abs = path.resolve(baseCwd, file);
      const st = await fs.stat(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return;
      const buf = await fs.readFile(abs);
      if (isLikelyBinary(buf)) return;
      const raw = buf.toString("utf8");
      const content = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
      fileData.set(file, {
        lines: content.replace(/\r\n/g, "\n").split("\n"),
        symbols: extractSymbols(abs, content),
      });
    } catch { /* fallback */ }
  });

  const dedup = new Map<string, { file: string; sym: SymbolEntry | null; hits: number[]; fallback?: string; bucket?: SymbolBucket }>();
  let rawMatchCount = 0;
  let defMatchCount = 0;
  for (const fm of files) {
    const data = fileData.get(fm.file);
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      rawMatchCount += 1;
      const sym = data ? findInnermostSymbol(data.symbols, line.lineNumber) : null;
      const key = sym ? `${fm.file}\0${sym.startLine}\0${sym.endLine}` : `${fm.file}\0raw\0${line.lineNumber}`;
      const b = classify ? classify(fm.file, line.text) : undefined;
      if (b === "definitions") defMatchCount += 1;
      const ex = dedup.get(key);
      if (ex) {
        ex.hits.push(line.lineNumber);
        if (b && ex.bucket && rank(b) < rank(ex.bucket)) ex.bucket = b;
      } else dedup.set(key, { file: fm.file, sym, hits: [line.lineNumber], fallback: line.text, bucket: b });
    }
  }

  let items: RenderItem[] = [...dedup.values()].map((e) => {
    const r = renderEnclosingBlock(e.sym, e.hits, fileData.get(e.file)?.lines ?? [], e.fallback);
    return { bucket: e.bucket, file: e.file, body: r.body, compactBody: r.compactBody, shrinkText: r.lastHitLine, hitCount: new Set(e.hits).size };
  });
  let omNonTest = 0, omTest = 0;
  if (symbolMode) {
    items.sort((a, b) => rank(a.bucket) - rank(b.bucket));
    ({ kept: items, omNonTest, omTest } = capBucketedItems(items, symbolMode.maxResults, "blocks"));
  }
  const leadNote =
    symbolMode &&
    defMatchCount === 0 &&
    rawMatchCount > 0 &&
    (rawMatchCount >= SYMBOL_SCAN_CAP || scanTruncated)
      ? SYMBOL_CAP_NO_DEFS_NOTE
      : undefined;
  const enclosingCapNote = cappedEnclosingFiles
    ? `enclosing expanded for ${filesToInspect.length} of ${uniqueFiles.length} matched files`
    : undefined;
  return createBudgetedRenderer(
    header,
    items,
    Boolean(symbolMode),
    "blocks",
    omNonTest,
    omTest,
    scanTruncated,
    budgetExceeded,
    leadNote,
    enclosingCapNote,
    undefined,
    discoveryNote,
    shortDiscoveryNote,
  );
}

// --- Related files discovery (type: "related") ---

const IMPORT_LINE_RE = /(?:^\s*(?:import|export|from|(?:pub(?:\([^)]*\))?\s+)?(?:use|mod)|#include)\b|\bfrom\s+['"]|\brequire\s*\(|\bimport\s*\()/;
const REEXPORT_LINE_RE = /^\s*export\s+(?:type\s+)?(?:\*|\{)|\bexport\b[^\n]*\bfrom\s+['"]/;

const isRegFile = (p: string): Promise<boolean> => fs.stat(p).then((s) => s.isFile(), () => false);
const normPathEq = (a: string, b: string): boolean =>
  process.platform === "win32"
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);

export interface ReverseImporterEntry {
  file: string;
  viaBarrel?: string;
}

export interface ReverseImporterResult {
  direct: string[];
  barrels: string[];
  viaBarrels: ReverseImporterEntry[];
  all: ReverseImporterEntry[];
}

export async function findLocalImports(
  targetAbs: string,
  cwd: string,
  resolver?: WorkspaceModuleResolver,
): Promise<string[]> {
  try {
    if ((await fs.stat(targetAbs)).size > MAX_FILE_BYTES) return [];
    const buf = await fs.readFile(targetAbs);
    if (isLikelyBinary(buf)) return [];
    const effResolver = resolver ?? (await getWorkspaceModuleResolver(cwd));
    const targetExt = path.extname(targetAbs).toLowerCase();
    const refs = extractModuleImportRefs(buf.toString("utf8"), targetExt);
    const fromDir = path.dirname(targetAbs);
    const resolved = await Promise.all(
      refs.map((r) => resolveModuleSpecifier(r.spec, fromDir, effResolver, undefined, undefined, targetExt)),
    );
    return [
      ...new Set(
        resolved
          .filter((p): p is string => Boolean(p && !normPathEq(p, targetAbs)))
          .map((p) => toPosixPath(path.relative(cwd, p))),
      ),
    ].sort();
  } catch {
    return [];
  }
}

const GENERIC_CONTAINER_DIRS = new Set(["src", "lib", "dist", "app", "pkg", "source"]);

async function findDirectReverseImporters(params: {
  targetAbs: string;
  relTarget: string;
  cwd: string;
  searchRoot: string;
  resolver: WorkspaceModuleResolver;
  searchText: (needle: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
  searchRegex?: (pattern: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
}): Promise<{ direct: string[]; candidateBarrels: string[] }> {
  const { targetAbs, relTarget, cwd, searchRoot, resolver, searchText, searchRegex } = params;

  const extractFromGraph = (graph: {
    inEdges: Map<string, string[]>;
    barrels: Set<string>;
  }): { direct: string[]; candidateBarrels: string[] } => {
    const incoming = graph.inEdges.get(relTarget) ?? [];
    const direct = [
      ...new Set(
        incoming.filter(
          (f) =>
            f !== relTarget &&
            !isProseDocFile(f) &&
            isInsideDir(searchRoot, path.resolve(cwd, f)),
        ),
      ),
    ].sort();
    const verifiedBarrels = direct.filter((f) => graph.barrels.has(f));
    const indexBarrels = direct.filter((f) => {
      if (graph.barrels.has(f)) return false;
      const ext = path.posix.extname(f).toLowerCase();
      return JS_TS_EXTS.has(ext) && path.posix.basename(f, ext).toLowerCase() === "index";
    });
    return { direct, candidateBarrels: [...verifiedBarrels, ...indexBarrels] };
  };

  const stem = path.posix.basename(relTarget, path.posix.extname(relTarget));
  const parent = path.posix.basename(path.posix.dirname(relTarget));
  const isIndexFile = stem === "index" || stem === "__init__";
  await warmNearestTsConfig(path.dirname(targetAbs), resolver);
  const aliasSpecs = getReverseAliasSpecifiers(relTarget, resolver);
  const stemNeedle = isIndexFile
    ? parent && parent !== "."
      ? parent
      : stem
    : stem;

  const needles = new Set<string>();
  const localIndexNeedles = new Set<string>();
  if (isIndexFile) {
    if (parent && parent !== "." && !GENERIC_CONTAINER_DIRS.has(parent.toLowerCase())) {
      needles.add(parent);
    } else if (parent && parent !== ".") {
      // Generic container (e.g. `packages/core/src/index.ts`): probe relative `./index` and `../src`
      // strictly inside the owning package/parent scope so global `src` noise does not blow up scan caps.
      localIndexNeedles.add("index");
      localIndexNeedles.add(parent);
    } else {
      // Root `index.ts`: search for explicit `index` relative imports.
      needles.add("index");
    }
  } else if (stemNeedle) {
    needles.add(stemNeedle);
  }
  for (const spec of aliasSpecs.slice(0, 6)) {
    needles.add(spec);
  }
  if (needles.size === 0 && localIndexNeedles.size === 0) {
    return { direct: [], candidateBarrels: [] };
  }

  const targetExt = path.posix.extname(relTarget).toLowerCase();
  const isQuotedImportTarget =
    JS_TS_EXTS.has(targetExt) ||
    targetExt === ".json" ||
    targetExt === ".css" ||
    targetExt === ".scss" ||
    targetExt === ".vue" ||
    targetExt === ".svelte" ||
    targetExt === ".astro";

  // Linear-time quoted-specifier regex (no leading `[^\n]*`, avoiding O(N^2) backtracking in Node fallback).
  const buildQuotedImportRegex = (terms: Iterable<string>): string => {
    const alt = [...terms].map(escapeRegExp).join("|");
    return `['"][^'"\\n]{0,200}(?:${alt})[^'"\\n]{0,80}['"]`;
  };

  const searchBatches: Array<{ files: SmartFileMatches[] }> = [];
  let totalRawMatchLines = 0;
  if (needles.size > 0) {
    if (isQuotedImportTarget && searchRegex) {
      const files = await searchRegex(buildQuotedImportRegex(needles), searchRoot, 200).catch(
        () => [] as SmartFileMatches[],
      );
      for (const fm of files) {
        for (const l of fm.lines) if (l.isMatch) totalRawMatchLines += 1;
      }
      searchBatches.push({ files });
    } else {
      const batches = await Promise.all(
        [...needles].map((needle) =>
          searchText(needle, searchRoot, 200)
            .then((files) => ({ files }))
            .catch(() => ({ files: [] as SmartFileMatches[] })),
        ),
      );
      searchBatches.push(...batches);
    }
  }

  // Also scan locally inside the owning package/parent for relative `./index` / `../src` imports
  // when `packages/core/src/index.ts` also has a workspace package alias.
  if (localIndexNeedles.size > 0 && isQuotedImportTarget) {
    const localScopeDir = path.dirname(path.dirname(targetAbs));
    const scopedLocalRoot =
      isInsideDir(searchRoot, localScopeDir) ? localScopeDir : searchRoot;
    if (searchRegex) {
      const files = await searchRegex(
        buildQuotedImportRegex(localIndexNeedles),
        scopedLocalRoot,
        200,
      ).catch(() => [] as SmartFileMatches[]);
      searchBatches.push({ files });
    } else {
      const batches = await Promise.all(
        [...localIndexNeedles].map((needle) =>
          searchText(needle, scopedLocalRoot, 200)
            .then((files) => ({ files }))
            .catch(() => ({ files: [] as SmartFileMatches[] })),
        ),
      );
      searchBatches.push(...batches);
    }
  }

  if (isQuotedImportTarget && totalRawMatchLines >= 180) {
    const fullGraph = await getOrBuildWorkspaceImportGraph(cwd, searchRoot, {
      timeoutMs: 3_500,
    }).catch(() => null);
    if (fullGraph && !fullGraph.truncated && !fullGraph.timedOut) {
      const fromGraph = extractFromGraph(fullGraph);
      if (fromGraph.direct.length > 0) return fromGraph;
    }
  }

  const mergedByFile = new Map<string, SmartSearchLine[]>();
  for (const batch of searchBatches) {
    for (const fm of batch.files) {
      if (fm.file === relTarget) continue;
      let lines = mergedByFile.get(fm.file);
      if (!lines) {
        lines = [];
        mergedByFile.set(fm.file, lines);
      }
      lines.push(...fm.lines);
    }
  }

  const segRe = stemNeedle
    ? new RegExp(`(?:^|[./:'"\\\\\\s(])${escapeRegExp(stemNeedle)}(?:$|[./:'"\\\\\\s;,)])`)
    : null;
  const importers = new Set<string>();
  const verifiedSeedBarrels = new Set<string>();
  const reExportBarrels = new Set<string>();
  const indexBarrels = new Set<string>();

  const seedBarrels = new Set<string>();
  const relDir = path.posix.dirname(relTarget);
  const parentDir = relDir && relDir !== "." ? path.posix.dirname(relDir) : "";
  for (const dir of [relDir, parentDir]) {
    if (!dir) continue;
    for (const idx of ["index.ts", "index.tsx", "index.mts", "index.cts", "index.js", "index.mjs"]) {
      const candRel = dir === "." ? idx : `${dir}/${idx}`;
      if (candRel !== relTarget) seedBarrels.add(candRel);
    }
  }
  for (const pkg of resolver.packages.values()) {
    if (!isInsideDir(pkg.dirAbs, targetAbs)) continue;
    if (pkg.mainRel && pkg.mainRel !== relTarget) seedBarrels.add(pkg.mainRel);
    for (const exp of pkg.exports) {
      if (!exp.hasWildcard) {
        const expAbs = path.resolve(pkg.dirAbs, exp.targetTemplate);
        if (isInsideDir(cwd, expAbs)) {
          const expRel = toPosixPath(path.relative(cwd, expAbs));
          if (expRel !== relTarget) seedBarrels.add(expRel);
        }
      }
    }
  }
  await runWithConcurrency([...seedBarrels], 6, async (barrelRel) => {
    const barrelAbs = path.resolve(cwd, barrelRel);
    if (await checkBarrelReExport(barrelAbs, targetAbs, resolver)) {
      importers.add(barrelRel);
      verifiedSeedBarrels.add(barrelRel);
    }
  });

  await runWithConcurrency([...mergedByFile.entries()], 16, async ([relFile, lines]) => {
    if (isProseDocFile(relFile)) return;
    const fmAbs = path.resolve(cwd, relFile);
    const fromDir = path.dirname(fmAbs);
    const fmExt = path.posix.extname(relFile).toLowerCase();
    const isJsTs = JS_TS_EXTS.has(fmExt);
    let matchedImporter = false;
    let sawReExport = false;

    for (const line of lines) {
      if (!line.isMatch) continue;
      const t = line.text.trim();
      if (!t || isCommentLine(t, relFile) || !IMPORT_LINE_RE.test(t)) continue;

      const quotedSpecs = [...t.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      if (quotedSpecs.length > 0) {
        let resolvedHit = false;
        const unresolvedSpecs: string[] = [];
        for (const sp of quotedSpecs) {
          const resolved = await resolveModuleSpecifier(sp, fromDir, resolver, undefined, undefined, fmExt);
          if (resolved) {
            if (normPathEq(resolved, targetAbs)) {
              resolvedHit = true;
              break;
            }
            // Specifier already resolved cleanly to a different existing file (e.g. a package barrel):
            // do NOT fall through to stem-matching on it.
          } else {
            unresolvedSpecs.push(sp);
          }
        }
        if (resolvedHit) {
          matchedImporter = true;
          if (REEXPORT_LINE_RE.test(t)) sawReExport = true;
          continue;
        }
        // Preserve fallback matching for non-root JS/TS aliases (Vite `@/`, SvelteKit `$lib/`,
        // package-local `apps/*/tsconfig.json`) strictly for unresolved specifiers that do not
        // belong to a different known workspace package and cleanly match the target's non-generic stem.
        const isDifferentKnownPkg = (sp: string): boolean =>
          resolver.packageNamesLongestFirst.some(
            (pkgName) =>
              (sp === pkgName || sp.startsWith(`${pkgName}/`)) &&
              !isInsideDir(resolver.packages.get(pkgName)!.dirAbs, targetAbs),
          );
        const allowAliasSegFallback =
          !isIndexFile || (Boolean(parent) && parent !== "." && !GENERIC_CONTAINER_DIRS.has(parent.toLowerCase()));
        if (
          segRe &&
          allowAliasSegFallback &&
          unresolvedSpecs.some(
            (q) => !q.startsWith(".") && !isDifferentKnownPkg(q) && segRe.test(q),
          )
        ) {
          matchedImporter = true;
          if (REEXPORT_LINE_RE.test(t)) sawReExport = true;
        }
        continue;
      }

      if (
        (fmExt === ".py" || fmExt === ".pyi") &&
        /^(?:from\s+\.?[A-Za-z0-9_.]*\s+import\s+|import\s+)/.test(t)
      ) {
        let resolvedAny = false;
        for (const ref of extractModuleImportRefs(t, fmExt)) {
          const resolved = await resolveModuleSpecifier(
            ref.spec,
            fromDir,
            resolver,
            undefined,
            undefined,
            fmExt,
          );
          if (resolved) {
            resolvedAny = true;
            if (normPathEq(resolved, targetAbs)) {
              matchedImporter = true;
              break;
            }
          }
        }
        if (matchedImporter || resolvedAny) continue;
      }

      if (!isJsTs && segRe && segRe.test(t)) {
        matchedImporter = true;
      }
    }

    if (matchedImporter) {
      importers.add(relFile);
      if (sawReExport) {
        reExportBarrels.add(relFile);
      } else if (isJsTs && path.posix.basename(relFile, fmExt).toLowerCase() === "index") {
        indexBarrels.add(relFile);
      }
    }
  });

  const prioritizedBarrels = [
    ...[...verifiedSeedBarrels].sort(),
    ...[...reExportBarrels].filter((b) => !verifiedSeedBarrels.has(b)).sort(),
    ...[...indexBarrels].filter((b) => !verifiedSeedBarrels.has(b) && !reExportBarrels.has(b)).sort(),
  ];

  return {
    direct: [...importers].sort(),
    candidateBarrels: prioritizedBarrels,
  };
}

export async function findReverseImporterDetails(params: {
  targetAbs: string;
  relTarget: string;
  cwd: string;
  searchRoot: string;
  resolver?: WorkspaceModuleResolver;
  symbolNames?: readonly string[];
  maxBarrelHops?: number;
  searchText: (needle: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
  searchRegex?: (pattern: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
}): Promise<ReverseImporterResult> {
  const {
    targetAbs,
    relTarget,
    cwd,
    searchRoot,
    symbolNames,
    maxBarrelHops = 2,
    searchText,
    searchRegex,
  } = params;
  const resolver = params.resolver ?? (await getWorkspaceModuleResolver(cwd));

  const hop1 = await findDirectReverseImporters({
    targetAbs,
    relTarget,
    cwd,
    searchRoot,
    resolver,
    searchText,
    searchRegex,
  });

  const directSet = new Set(hop1.direct);
  const confirmedBarrels: string[] = [];
  const viaMap = new Map<string, string>();
  const visitedBarrels = new Set<string>([relTarget]);

  let frontier = hop1.candidateBarrels.slice(0, 12);
  for (let hop = 0; hop < maxBarrelHops && frontier.length > 0; hop++) {
    const verifiedBarrels: string[] = [];
    const expectedTargetAbs = hop === 0 ? targetAbs : null;
    await runWithConcurrency(frontier, 6, async (barrelRel) => {
      if (visitedBarrels.has(barrelRel)) return;
      const barrelAbs = path.resolve(cwd, barrelRel);
      const isReExporter = expectedTargetAbs
        ? await checkBarrelReExport(barrelAbs, expectedTargetAbs, resolver, symbolNames)
        : true;
      if (isReExporter) {
        visitedBarrels.add(barrelRel);
        verifiedBarrels.push(barrelRel);
      }
    });

    if (verifiedBarrels.length === 0) break;
    confirmedBarrels.push(...verifiedBarrels);

    const nextFrontier = new Set<string>();
    await runWithConcurrency(verifiedBarrels.slice(0, 4), 4, async (barrelRel) => {
      const barrelAbs = path.resolve(cwd, barrelRel);
      const barrelImporters = await findDirectReverseImporters({
        targetAbs: barrelAbs,
        relTarget: barrelRel,
        cwd,
        searchRoot,
        resolver,
        searchText,
        searchRegex,
      });
      for (const imp of barrelImporters.direct) {
        if (imp === relTarget || directSet.has(imp) || viaMap.has(imp)) continue;
        viaMap.set(imp, barrelRel);
      }
      for (const nextCand of barrelImporters.candidateBarrels) {
        if (!visitedBarrels.has(nextCand) && nextFrontier.size < 4) {
          const isChainBarrel = await checkBarrelReExport(
            path.resolve(cwd, nextCand),
            barrelAbs,
            resolver,
            symbolNames,
          );
          if (isChainBarrel) nextFrontier.add(nextCand);
        }
      }
    });
    frontier = [...nextFrontier];
  }

  const direct = hop1.direct;
  const viaBarrels: ReverseImporterEntry[] = [...viaMap.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([file, viaBarrel]) => ({ file, viaBarrel }));

  return {
    direct,
    barrels: [...new Set(confirmedBarrels)].sort(),
    viaBarrels,
    all: [...direct.map((file) => ({ file })), ...viaBarrels],
  };
}

export async function findMatchingTests(relTarget: string, cwd: string): Promise<string[]> {
  const dirRaw = path.posix.dirname(relTarget);
  const dir = dirRaw === "." ? "" : dirRaw;
  const stem = path.posix.basename(relTarget, path.posix.extname(relTarget));
  if (!stem) return [];
  const esc = escapeRegExp(stem);
  const stdRe = new RegExp(`^(?:${esc}\\.(?:test|spec)\\.[^.]+|test_${esc}\\.py|${esc}_test\\.go)$`, "i");
  const dunderRe = new RegExp(`^${esc}(?:\\.(?:test|spec))?\\.[^.]+$`, "i");
  const stripped = dir.replace(/^(?:src|lib|app|pkg)\//, "");
  const dirs = new Map<string, RegExp>();
  const add = (d: string, re: RegExp) => { const c = d.replace(/^\/+|\/+$/g, ""); if (!dirs.has(c)) dirs.set(c, re); };
  add(dir, stdRe);
  add(dir ? `${dir}/__tests__` : "__tests__", dunderRe);
  const pkgSrcMatch = /^((?:packages|apps|libs|modules)\/[^/]+)\/(?:src|lib)(?:\/(.*))?$/.exec(dir);
  const pkgRootPrefix = pkgSrcMatch?.[1];
  const pkgSubDir = pkgSrcMatch?.[2] ?? "";
  for (const root of ["test", "tests", "__tests__", "spec", "specs"]) {
    const re = root === "__tests__" ? dunderRe : stdRe;
    add(root, re);
    if (stripped && stripped !== dir) add(`${root}/${stripped}`, re);
    if (dir) add(`${root}/${dir}`, re);
    if (pkgRootPrefix) {
      add(`${pkgRootPrefix}/${root}`, re);
      if (pkgSubDir) add(`${pkgRootPrefix}/${root}/${pkgSubDir}`, re);
    }
  }
  const found = new Set<string>();
  const scan = async (relDir: string, re: RegExp): Promise<string[]> => {
    try {
      const ents = await fs.readdir(relDir ? path.resolve(cwd, relDir) : cwd, { withFileTypes: true });
      const subs: string[] = [];
      for (const e of ents) {
        if (e.isFile() && re.test(e.name)) {
          const rf = relDir ? `${relDir}/${e.name}` : e.name;
          if (rf !== relTarget) found.add(rf);
        } else if (e.isDirectory() && (relDir === "test" || relDir === "tests") && !e.name.startsWith(".")) subs.push(`${relDir}/${e.name}`);
      }
      return subs;
    } catch { return []; }
  };
  const extra = (await Promise.all([...dirs.entries()].map(([d, re]) => scan(d, re)))).flat().filter((d) => !dirs.has(d)).slice(0, 12);
  if (extra.length) await Promise.all(extra.map((d) => scan(d, stdRe)));
  return [...found].sort();
}

const COCHANGE_LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "uv.lock",
  "poetry.lock",
  "composer.lock",
  "gemfile.lock",
  "podfile.lock",
]);

function isIgnoredCoChangePath(
  relFile: string,
  targetIgnoredDirs: Set<string>,
  targetIsLockfile: boolean,
): boolean {
  const segs = relFile.split("/");
  const base = (segs[segs.length - 1] ?? "").toLowerCase();
  if (!targetIsLockfile && COCHANGE_LOCKFILES.has(base)) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    const lower = seg.toLowerCase();
    if ((DEFAULT_IGNORE_DIRS.has(seg) || DEFAULT_IGNORE_DIRS.has(lower)) && !targetIgnoredDirs.has(lower)) {
      return true;
    }
  }
  return false;
}

export async function findGitCoChanges(relTarget: string, cwd: string, remainingMs: number): Promise<string[]> {
  const res = await execBinaryAsync(
    "git",
    ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "-c", "diff.external=", "-c", "gpg.program=false", "--no-pager", "log", "--no-merges", "--no-ext-diff", "--no-textconv", "--relative", "--full-diff", "-n", "50", "--name-only", "--format=%x1e", "--", relTarget],
    { cwd, timeoutMs: Math.min(1_500, Math.max(250, remainingMs)), maxOutputBytes: 512 * 1024, env: withNonInteractiveGitEnv() },
  );
  if (res.error || res.timedOut || res.exitCode !== 0 || !res.stdout) return [];
  const chunks = res.stdout.split("\x1e").slice(1);
  if (!chunks.length) return [];
  const targetSegs = relTarget.split("/");
  const targetIsLockfile = COCHANGE_LOCKFILES.has((targetSegs[targetSegs.length - 1] ?? "").toLowerCase());
  const targetIgnoredDirs = new Set(
    targetSegs
      .slice(0, -1)
      .map((s) => s.toLowerCase())
      .filter((s) => DEFAULT_IGNORE_DIRS.has(s)),
  );
  const counts = new Map<string, number>();
  let validCommits = 0;
  for (const chunk of chunks) {
    const commitFiles = new Set<string>();
    for (const raw of chunk.split("\n")) {
      const f = raw.replace(/\r$/, "");
      if (!f || commitFiles.has(f)) continue;
      if (f !== relTarget && isIgnoredCoChangePath(f, targetIgnoredDirs, targetIsLockfile)) continue;
      commitFiles.add(f);
    }
    if (commitFiles.size === 0 || commitFiles.size > MAX_COCHANGE_FILES_PER_COMMIT) continue;
    validCommits += 1;
    for (const f of commitFiles) {
      if (f === relTarget) continue;
      counts.set(f, (counts.get(f) ?? 0) + 1);
    }
  }
  const out: string[] = [];
  for (const [f, cnt] of [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (out.length >= 5) break;
    const abs = path.resolve(cwd, f);
    if (isInsideDir(cwd, abs) && (await isRegFile(abs))) out.push(`${f} (${cnt}/${validCommits})`);
  }
  return out;
}

export async function runRelatedQuery(params: {
  header: string;
  pattern: string;
  baseCwd: string;
  searchRoot: string;
  remainingMs: number;
  searchText: (needle: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
  searchRegex?: (pattern: string, searchRoot: string, maxResults: number) => Promise<SmartFileMatches[]>;
}): Promise<RenderedSmartSection> {
  const { header, pattern, baseCwd, searchRoot, remainingMs, searchText, searchRegex } = params;
  const trimmed = pattern.trim();
  if (!trimmed) throw new Error("Related query 'pattern' must be a non-empty file path");

  let targetAbs = resolvePath(trimmed, baseCwd), cwd = baseCwd;
  if (!isInsideDir(cwd, targetAbs)) {
    const [rc, rt] = await Promise.all([fs.realpath(baseCwd), fs.realpath(targetAbs)]).catch(() => ["", ""]);
    if (!rc || !rt) throw new Error(`Target file does not exist or is outside cwd: ${trimmed}`);
    if (!isInsideDir(rc, rt)) throw new Error(`Target file must be inside cwd: ${trimmed}`);
    cwd = rc;
    targetAbs = rt;
  }
  let stat;
  try {
    stat = await fs.stat(targetAbs);
  } catch (err) {
    if (isEnoentError(err)) {
      const hint = await formatDidYouMeanSuffix(targetAbs, cwd);
      throw new Error(`Target file does not exist: ${trimmed}${hint}`);
    }
    throw new Error(
      `Cannot access target file '${trimmed}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!stat.isFile()) throw new Error(`Target path is a directory, expected a file: ${trimmed}`);

  const relTarget = toPosixPath(path.relative(cwd, targetAbs));
  const resolver = await getWorkspaceModuleResolver(cwd);
  const [imports, impDetails, tests, coChanges] = await Promise.all([
    findLocalImports(targetAbs, cwd, resolver),
    findReverseImporterDetails({
      targetAbs,
      relTarget,
      cwd,
      searchRoot,
      resolver,
      searchText,
      searchRegex,
    }),
    findMatchingTests(relTarget, cwd),
    findGitCoChanges(relTarget, cwd, remainingMs),
  ]);
  const importedBy = [
    ...impDetails.direct,
    ...impDetails.viaBarrels.map((entry) => `${entry.file} (via ${entry.viaBarrel})`),
  ];
  const secs = [
    { label: "Imports:", items: imports },
    { label: "Imported by:", items: importedBy },
    { label: "Tests:", items: tests },
    { label: "Git co-change:", items: coChanges },
  ];

  const render = (cb: number, bb: number): string | null => {
    const bounded = Number.isFinite(cb) || Number.isFinite(bb);
    const fmt = (cnts: number[]): string => {
      const out = [header];
      for (let i = 0; i < secs.length; i++) {
        const s = secs[i]!;
        if (!s.items.length) { out.push(`${s.label} (none)`); continue; }
        out.push(s.label);
        for (let j = 0; j < cnts[i]!; j++) out.push(`  ${s.items[j]!}`);
        if (s.items.length > cnts[i]!) out.push(`  ... (+${s.items.length - cnts[i]!} more)`);
      }
      return out.join("\n");
    };
    const full = fmt(secs.map((s) => s.items.length));
    if (!bounded || (full.length <= cb && bLen(full) <= bb)) return full;
    const cnts = secs.map(() => 0);
    let best = fmt(cnts);
    if (best.length > cb || bLen(best) > bb) return null;
    for (let moved = true; moved; ) {
      moved = false;
      for (let i = 0; i < secs.length; i++) {
        if (cnts[i]! >= secs[i]!.items.length) continue;
        cnts[i]! += 1;
        const cand = fmt(cnts);
        if (cand.length <= cb && bLen(cand) <= bb) { best = cand; moved = true; }
        else cnts[i]! -= 1;
      }
    }
    return best;
  };
  return { text: render(Infinity, Infinity)!, customFit: render };
}
