import { isUtf8 } from "node:buffer";
import { promises as fs, type Stats } from "node:fs";
import path from "node:path";
import {
  coerceBatchSearchArgs,
  formatCorruptedArrayError,
  isPlainObject,
  parseMaybeJsonArray,
  TOOL_VALIDATION_EXAMPLES,
  withValidationExample,
  type CorruptedItem,
} from "../utils/arg-validation.js";
import {
  execBinaryAsync,
  isRipgrepAvailable,
  resolveRipgrepBinary,
  withNonInteractiveGitEnv,
  type ExecResult,
} from "../utils/exec-utils.js";
import { rankFuzzyPaths } from "../utils/fuzzy-match.js";
import {
  DEFAULT_IGNORE_DIRS,
  decodeGb18030PrefixLength,
  decodeTextBuffer,
  globToRegExp,
  isLikelyBinary,
  resolvePath,
  toPosixPath,
  tryDecodeGb18030Buffer,
  walkFiles,
  type TextFileEncoding,
  type WalkDirEntry,
} from "../utils/fs-utils.js";
import type { GitignoreRule } from "../utils/gitignore.js";
import {
  computeWaterFillBudgets,
  DEFAULT_INLINE_MAX_BYTES,
  fitSectionsToByteBudget,
  truncateLineCentered,
} from "../utils/output-filter.js";
import { internRepeatedPathsSections } from "../utils/compact-wire.js";
import { formatDidYouMeanSuffix, isEnoentError } from "../utils/path-suggest.js";
import { formatSearchVerdict } from "../utils/search-verdict.js";
import { reserveSpill } from "../utils/spill.js";
import {
  getCachedOutline,
  getWorkspaceEpoch,
  getWorkspaceFileIndexGeneration,
  storeWorkspaceFileIndex,
} from "../utils/workspace-cache.js";
import {
  bubbleDefinitionMatches,
  buildDiscoveryLadderRungs,
  buildEnclosingSection,
  buildSymbolRegexPattern,
  buildSymbolSection,
  computeFacetSummary,
  createSymbolClassifier,
  demoteAndSortFiles,
  fileTierRank,
  findInnermostSymbol,
  fitFacetBlock,
  formatFacetHeaderLines,
  isBareIdentifier,
  isDocFilePath,
  isTestFilePath,
  runRelatedQuery,
  shouldAllowDocsTier,
  shouldAllowTestsTier,
  shouldShowFacetHeader,
  type FileTierOptions,
} from "../utils/smart-search.js";
import { runImpactQuery } from "../utils/impact.js";
import { runMapQuery } from "../utils/map.js";
import { extractSymbols } from "./outliners/index.js";

export type SearchQueryType = "text" | "regex" | "glob" | "fuzzy" | "git" | "symbol" | "related" | "impact" | "map";

export interface SearchQuery {
  type: SearchQueryType;
  pattern: string;
  path?: string;
  cwd?: string;
  glob?: string;
  fileType?: string;
  multiline?: boolean;
  enclosing?: boolean;
  outputMode?: "content" | "files_with_matches" | "count";
  sortBy?: "path" | "mtime";
  caseSensitive?: boolean;
  contextLines?: number;
  maxResults?: number;
}

export interface BatchSearchInput {
  cwd?: string;
  queries: SearchQuery[];
  maxChars?: number;
}

export const MAX_CONTEXT_LINES = 20;
const DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_WALK_TIMEOUT_MS = 12_000;
const DEFAULT_WALK_MAX_DIRS = 20_000;
const LARGE_FILE_HINT_BYTES = 32 * 1024;
const MAX_FILE_HINT_STATS = 40;
const MAX_SYMBOL_HINT_CHARS = 35;
const AUTO_COMPACT_MIN_FILES = 12;
const AUTO_COMPACT_OVERFLOW_RATIO = 1.5;
const AUTO_COMPACT_TOP_HITS = 5;

export interface BatchSearchRuntimeOptions {
  forceNodeFallback?: boolean;
  /** Wall-clock soft budget for the entire batch_search call (default 60_000 ms). */
  callTimeoutMs?: number;
  /** Soft wall-clock budget for each walkFiles scan (default 12_000 ms). */
  walkTimeoutMs?: number;
  /** Max directories visited per walkFiles scan (default 20_000). */
  walkMaxDirs?: number;
}

const MAX_BATCH_LADDER_RUNGS = 6;
const LADDER_RUNG_TIMEOUT_MS = 1_800;

interface QueryBudgetContext {
  callDeadline: number;
  walkTimeoutMs: number;
  walkMaxDirs: number;
  dirCache?: Map<string, Promise<WalkDirEntry[] | null>>;
  ignoreCache?: Map<string, Promise<GitignoreRule[]>>;
  statCache?: Map<string, Promise<Stats | null>>;
  ladderRungsRemaining?: number;
}

interface LinearTokenRelaxOptions {
  tokens: string[];
  maxGap: number;
  caseSensitive: boolean;
}

function matchLinearTokensInLine(
  line: string,
  opts: LinearTokenRelaxOptions,
): { index: number; length: number } | null {
  const tokens = opts.tokens;
  if (tokens.length === 0) return null;
  const hay = opts.caseSensitive ? line : line.toLowerCase();
  const toks = opts.caseSensitive ? tokens : tokens.map((t) => t.toLowerCase());
  const first = toks[0]!;
  let searchFrom = 0;
  let attempts = 0;
  while (attempts < 256) {
    const start = hay.indexOf(first, searchFrom);
    if (start === -1) return null;
    attempts++;
    let curEnd = start + first.length;
    let allMatched = true;
    for (let k = 1; k < toks.length; k++) {
      const tk = toks[k]!;
      const next = hay.indexOf(tk, curEnd);
      if (next === -1 || next - curEnd > opts.maxGap) {
        allMatched = false;
        break;
      }
      curEnd = next + tk.length;
    }
    if (allMatched) {
      return { index: start, length: curEnd - start };
    }
    searchFrom = start + 1;
  }
  return null;
}

function getRemainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

function getEffectiveWalkTimeoutMs(budget: QueryBudgetContext): number {
  return Math.min(budget.walkTimeoutMs, getRemainingMs(budget.callDeadline));
}

const READONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "blame",
  "shortlog",
  "describe",
  "tag",
  "remote",
  "grep",
  "rev-list",
  "cat-file",
]);

const FORBIDDEN_GIT_GLOBAL_FLAGS = new Set([
  "-c",
  "--config",
  "--config-env",
  "--exec-path",
  "--ext-diff",
  "--textconv",
  "--output",
  "--exec",
  "--upload-pack",
  "--git-dir",
  "--work-tree",
]);

const ALLOWED_BRANCH_BOOL_FLAGS = new Set([
  "--all",
  "--remotes",
  "--verbose",
  "--list",
  "--show-current",
  "--no-abbrev",
  "--no-color",
  "--ignore-case",
  "--omit-empty",
  "--no-column",
  "--quiet",
]);

const ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS = new Set([
  "--abbrev",
  "--color",
  "--column",
]);

const ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS = new Set([
  "--merged",
  "--no-merged",
]);

const ALLOWED_BRANCH_COMMIT_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
]);

const ALLOWED_BRANCH_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
  "--sort",
  "--format",
]);

const ALLOWED_BRANCH_SHORT_CHARS = new Set(["a", "r", "v", "l", "q", "i"]);

const ALLOWED_TAG_BOOL_FLAGS = new Set([
  "--list",
  "--no-color",
  "--ignore-case",
  "--omit-empty",
  "--no-column",
]);

const ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS = new Set([
  "--color",
  "--column",
]);

const ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS = new Set([
  "--merged",
  "--no-merged",
]);

const ALLOWED_TAG_COMMIT_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
]);

const ALLOWED_TAG_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
  "--sort",
  "--format",
]);

const ALLOWED_TAG_SHORT_CHARS = new Set(["l", "i"]);

const ALLOWED_REMOTE_SUBCOMMANDS = new Set(["show", "get-url"]);

// Only -e and -f can legitimately take a dash-prefixed value in git grep.
const GREP_SHORT_VALUE_CHARS = new Set(["e", "f"]);
// Short numeric-value flags (`OPT_INTEGER`) in git grep; sticky tails must be decimal
// (with optional k/m/g suffix) so hex literals like `-m0xf` cannot masquerade as `-f`.
const GREP_SHORT_NUMERIC_VALUE_CHARS = new Set(["A", "B", "C", "m"]);
const GREP_LONG_NUMERIC_VALUE_FLAGS = new Set([
  "--context",
  "--before-context",
  "--after-context",
  "--max-count",
  "--max-depth",
  "--threads",
]);
// Strict allowlist of non-value short flags (and `-NUM` context digits) in git grep.
// Rejecting unknown short chars (e.g. `O`, `x`) also blocks separate negative-hex args
// like `-m -0xf` or `--max-c -0xf` from ever triggering `expectValue` on trailing `e`/`f`.
const ALLOWED_GREP_SHORT_BOOL_CHARS = new Set([
  "v", "i", "w", "a", "I", "r", "E", "G", "F", "P",
  "n", "h", "H", "l", "L", "z", "o", "c", "p", "W", "q",
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
]);
const GREP_NUMERIC_VALUE_RE = /^\d+[kKmMgG]?$/;
const GREP_SEPARATE_NUMERIC_VALUE_RE = /^[+-]?\d+[kKmMgG]?$/;

// Strict exact allowlist for git cat-file (no prefix abbreviations, preventing --t -> --textconv).
const ALLOWED_CAT_FILE_SHORT_FLAGS = new Set(["-t", "-s", "-p", "-e"]);
const ALLOWED_CAT_FILE_LONG_FLAGS = new Set([
  "--allow-unknown-type",
  "--use-mailmap",
  "--no-use-mailmap",
  "--mailmap",
  "--no-mailmap",
]);

export function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (quote) {
    throw new Error("Unterminated quote in git query");
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

export function validateReadonlyGitArgs(pattern: string): string[] {
  const rawTokens = tokenizeArgs(pattern.trim());
  const tokens = rawTokens[0] === "git" ? rawTokens.slice(1) : rawTokens;
  if (tokens.length === 0) {
    throw new Error("Empty git query. Example: 'status --short' or 'log -n 5 --oneline'");
  }

  const subcmd = tokens[0]!;
  if (subcmd.startsWith("-")) {
    throw new Error(
      `Git query must start with a read-only subcommand (got '${subcmd}')`,
    );
  }
  if (!READONLY_GIT_SUBCOMMANDS.has(subcmd)) {
    throw new Error(
      `Git subcommand '${subcmd}' is not allowed in batch_search (read-only only: ${[...READONLY_GIT_SUBCOMMANDS].join(", ")})`,
    );
  }

  const rest = tokens.slice(1);
  for (const arg of rest) {
    if (arg === "&&" || arg === "||" || arg === ";" || arg === "|") {
      throw new Error(
        `Shell operator '${arg}' is not supported in git queries; split chained commands into separate batch_search queries`,
      );
    }
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    // `git grep` uses `-c` as `--count` (never config override, which git only parses before the subcommand),
    // so exempt `-c` and combined short flags like `-cn`/`-ci`/`-cl` here and let the grep validator inspect them.
    const isGrepCountShortFlag =
      subcmd === "grep" && arg.startsWith("-c") && !arg.includes("=");
    if (
      !isGrepCountShortFlag &&
      (FORBIDDEN_GIT_GLOBAL_FLAGS.has(flagName) ||
        arg.startsWith("--output=") ||
        flagName === "--ext" ||
        flagName.startsWith("--ext-") ||
        flagName.startsWith("--textc") ||
        (arg.startsWith("-c") && arg.length > 2))
    ) {
      throw new Error(`Flag '${arg}' is not allowed in read-only git query`);
    }
  }

  if (subcmd === "status") {
    for (const arg of rest) {
      if (arg === "--") break;
      if (arg.startsWith("--")) {
        const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
        if (flagName.startsWith("--v")) {
          throw new Error(
            `Flag '${arg}' is not allowed in read-only git status query (verbose status executes diff textconv; use 'diff' instead)`,
          );
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        for (const ch of arg.slice(1)) {
          // -u[<mode>] and -M[<n>] consume the remainder of the token as their value
          if (ch === "u" || ch === "M") break;
          if (ch === "v") {
            throw new Error(
              `Flag '${arg}' is not allowed in read-only git status query (verbose status executes diff textconv; use 'diff' instead)`,
            );
          }
        }
      }
    }
  } else if (subcmd === "branch") {
    let hasListFlag = false;
    let expectValue = false;
    let expectNonFlagCommit = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNonFlagCommit) {
        expectNonFlagCommit = false;
        if (arg.startsWith("-")) {
          throw new Error(
            `Expected commit ref after commit filter flag (got '${arg}')`,
          );
        }
        continue;
      }
      if (arg === "--") {
        if (!hasListFlag) {
          throw new Error(
            "Positional branch arguments are only allowed with --list in read-only mode",
          );
        }
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx !== -1) {
          if (
            !ALLOWED_BRANCH_VALUE_FLAGS.has(flagName) &&
            !ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS.has(flagName) &&
            !ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName)
          ) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
          }
        } else if (ALLOWED_BRANCH_COMMIT_VALUE_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          hasListFlag = true;
        } else if (ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          hasListFlag = true;
        } else if (ALLOWED_BRANCH_VALUE_FLAGS.has(flagName)) {
          expectValue = true;
        } else if (
          !ALLOWED_BRANCH_BOOL_FLAGS.has(flagName) &&
          !ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS.has(flagName)
        ) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
        }
        if (
          flagName === "--list" ||
          ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName) ||
          ALLOWED_BRANCH_COMMIT_VALUE_FLAGS.has(flagName)
        ) {
          hasListFlag = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        for (const ch of arg.slice(1)) {
          if (!ALLOWED_BRANCH_SHORT_CHARS.has(ch)) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
          }
          if (ch === "l") hasListFlag = true;
        }
      } else if (!hasListFlag) {
        throw new Error(
          `Positional branch argument '${arg}' is only allowed with --list in read-only mode`,
        );
      }
    }
  } else if (subcmd === "tag") {
    let allowsPositionals = false;
    let expectValue = false;
    let expectNonFlagCommit = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNonFlagCommit) {
        expectNonFlagCommit = false;
        if (arg.startsWith("-")) {
          throw new Error(
            `Expected commit ref after commit filter flag (got '${arg}')`,
          );
        }
        continue;
      }
      if (arg === "--") {
        if (!allowsPositionals) {
          throw new Error(
            "Positional tag arguments are only allowed with --list in read-only mode",
          );
        }
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx !== -1) {
          if (
            !ALLOWED_TAG_VALUE_FLAGS.has(flagName) &&
            !ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS.has(flagName) &&
            !ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName)
          ) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
          }
        } else if (ALLOWED_TAG_COMMIT_VALUE_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          allowsPositionals = true;
        } else if (ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          allowsPositionals = true;
        } else if (ALLOWED_TAG_VALUE_FLAGS.has(flagName)) {
          expectValue = true;
        } else if (
          !ALLOWED_TAG_BOOL_FLAGS.has(flagName) &&
          !ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS.has(flagName)
        ) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
        }
        if (
          flagName === "--list" ||
          ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName) ||
          ALLOWED_TAG_COMMIT_VALUE_FLAGS.has(flagName)
        ) {
          allowsPositionals = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        if (/^-n\d*$/.test(arg)) {
          allowsPositionals = true;
        } else {
          for (const ch of arg.slice(1)) {
            if (!ALLOWED_TAG_SHORT_CHARS.has(ch)) {
              throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
            }
            if (ch === "l") allowsPositionals = true;
          }
        }
      } else if (!allowsPositionals) {
        throw new Error(
          `Positional tag argument '${arg}' is only allowed with --list in read-only mode`,
        );
      }
    }
  } else if (subcmd === "remote") {
    let remoteSubcmd: string | null = null;
    for (const arg of rest) {
      if (!remoteSubcmd) {
        if (arg === "-v" || arg === "--verbose") continue;
        if (arg.startsWith("-")) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git remote query`);
        }
        if (!ALLOWED_REMOTE_SUBCOMMANDS.has(arg)) {
          throw new Error(`Mutating git remote subcommand '${arg}' is not allowed`);
        }
        remoteSubcmd = arg;
      } else if (arg.startsWith("-")) {
        const okFlag =
          (remoteSubcmd === "show" && arg === "-n") ||
          (remoteSubcmd === "get-url" && (arg === "--push" || arg === "--all"));
        if (!okFlag) {
          throw new Error(
            `Flag '${arg}' is not allowed for read-only git remote ${remoteSubcmd}`,
          );
        }
      } else if (
        arg.includes("://") ||
        arg.includes(":") ||
        arg.includes("/") ||
        arg.includes("\\")
      ) {
        throw new Error(
          `Remote target '${arg}' must be a configured remote name, not a URL or path`,
        );
      }
    }
  } else if (subcmd === "grep") {
    let expectValue = false;
    let expectNumericValue = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNumericValue) {
        expectNumericValue = false;
        if (!GREP_SEPARATE_NUMERIC_VALUE_RE.test(arg)) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
        }
        continue;
      }
      if (arg === "--") {
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (flagName.startsWith("--op") || flagName.startsWith("--no-ind")) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
        }
        if (eqIdx === -1 && GREP_LONG_NUMERIC_VALUE_FLAGS.has(flagName)) {
          expectNumericValue = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        const chars = arg.slice(1);
        for (let i = 0; i < chars.length; i++) {
          const ch = chars[i]!;
          if (GREP_SHORT_NUMERIC_VALUE_CHARS.has(ch)) {
            const tail = chars.slice(i + 1);
            if (tail.length > 0) {
              if (!GREP_NUMERIC_VALUE_RE.test(tail)) {
                throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
              }
            } else {
              expectNumericValue = true;
            }
            break;
          }
          if (GREP_SHORT_VALUE_CHARS.has(ch)) {
            if (i === chars.length - 1) {
              expectValue = true;
            }
            break;
          }
          if (!ALLOWED_GREP_SHORT_BOOL_CHARS.has(ch)) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
          }
        }
      }
    }
  } else if (subcmd === "rev-list") {
    for (const arg of rest) {
      if (arg === "--") {
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (flagName.startsWith("--std")) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git rev-list query`);
        }
      }
    }
  } else if (subcmd === "cat-file") {
    for (const arg of rest) {
      if (arg === "--") {
        break;
      }
      if (arg.startsWith("-")) {
        if (
          !ALLOWED_CAT_FILE_SHORT_FLAGS.has(arg) &&
          !ALLOWED_CAT_FILE_LONG_FLAGS.has(arg)
        ) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git cat-file query`);
        }
      }
    }
  }

  return ["--no-pager", subcmd, ...rest];
}

const FILE_TYPE_GLOBS: Record<string, string[]> = {
  ts: ["*.ts", "*.tsx", "*.mts", "*.cts"],
  typescript: ["*.ts", "*.tsx", "*.mts", "*.cts"],
  js: ["*.js", "*.jsx", "*.mjs", "*.cjs"],
  javascript: ["*.js", "*.jsx", "*.mjs", "*.cjs"],
  py: ["*.py", "*.pyi"],
  python: ["*.py", "*.pyi"],
  go: ["*.go"],
  gd: ["*.gd"],
  gdscript: ["*.gd"],
  rust: ["*.rs"],
  rs: ["*.rs"],
  java: ["*.java"],
  kt: ["*.kt", "*.kts"],
  kotlin: ["*.kt", "*.kts"],
  c: ["*.c", "*.h"],
  cpp: ["*.cc", "*.cpp", "*.cxx", "*.hpp", "*.hh", "*.hxx", "*.h"],
  cs: ["*.cs"],
  csharp: ["*.cs"],
  swift: ["*.swift"],
  rb: ["*.rb"],
  ruby: ["*.rb"],
  php: ["*.php"],
  css: ["*.css", "*.scss", "*.sass", "*.less"],
  html: ["*.html", "*.htm"],
  vue: ["*.vue"],
  svelte: ["*.svelte"],
  md: ["*.md", "*.mdx", "*.markdown"],
  markdown: ["*.md", "*.mdx", "*.markdown"],
  json: ["*.json", "*.jsonc"],
  yaml: ["*.yml", "*.yaml"],
  yml: ["*.yml", "*.yaml"],
  toml: ["*.toml"],
  xml: ["*.xml"],
  sql: ["*.sql"],
  sh: ["*.sh", "*.bash", "*.zsh"],
  shell: ["*.sh", "*.bash", "*.zsh"],
};

function resolveFileTypeGlobs(fileType?: string): string[] | null {
  if (fileType === undefined) return null;
  if (typeof fileType !== "string") throw new Error("fileType must be a string");
  const key = fileType.trim().toLowerCase().replace(/^\./, "");
  if (!key) return null;
  const mapped = FILE_TYPE_GLOBS[key];
  if (Object.hasOwn(FILE_TYPE_GLOBS, key)) return mapped!;
  if (/^[a-z0-9]+$/i.test(key)) return [`*.${key}`];
  throw new Error(`Unsupported fileType '${fileType}'`);
}

function fileTypeMatcher(fileType?: string): (file: string) => boolean {
  const matchers = (resolveFileTypeGlobs(fileType) ?? []).map(globToRegExp);
  return (file) => matchers.length === 0 || matchers.some((matcher) => matcher.test(path.basename(file)));
}

interface SearchLine {
  lineNumber: number;
  text: string;
  isMatch: boolean;
  matchStart?: number;
  matchEnd?: number;
  symbolHint?: string;
}

interface MatchedLineInfo {
  lineIndex: number;
  matchStart?: number;
  matchEnd?: number;
}

interface FileMatches {
  file: string;
  lines: SearchLine[];
  count?: number;
  encoding?: TextFileEncoding;
  sizeHint?: string;
}

function formatMatchedFileHeader(
  fm: Pick<FileMatches, "file" | "encoding" | "sizeHint">,
): string {
  let header =
    fm.encoding === "gb18030"
      ? `${fm.file} [encoding: gb18030 (read-only)]`
      : fm.file;
  if (fm.sizeHint) {
    header += ` ${fm.sizeHint}`;
  }
  return header;
}

function getCachedStat(absPath: string, budget: QueryBudgetContext): Promise<Stats | null> {
  const cache = budget.statCache;
  if (!cache) return fs.stat(absPath).catch(() => null);
  const existing = cache.get(absPath);
  if (existing) return existing;
  const pending = fs.stat(absPath).catch(() => null);
  cache.set(absPath, pending);
  return pending;
}

async function annotateMatchedFilesWithHints(
  files: FileMatches[],
  baseCwd: string,
  budget: QueryBudgetContext,
): Promise<void> {
  if (files.length === 0) return;
  const targets = files.slice(0, MAX_FILE_HINT_STATS);
  await Promise.all(
    targets.map(async (fm) => {
      const absPath = resolvePath(fm.file, baseCwd);
      const stat = await getCachedStat(absPath, budget);
      if (!stat || !stat.isFile()) return;
      const cachedOutline = getCachedOutline(absPath, stat);
      if (stat.size > LARGE_FILE_HINT_BYTES) {
        fm.sizeHint = cachedOutline
          ? `[${cachedOutline.lineCount}L -> quick_outline]`
          : `[~${Math.round(stat.size / 40)}L -> quick_outline]`;
      }
      if (cachedOutline && cachedOutline.symbols.length > 0) {
        for (const line of fm.lines) {
          if (!line.isMatch) continue;
          const sym = findInnermostSymbol(cachedOutline.symbols, line.lineNumber);
          if (!sym) continue;
          const tag = `[in ${sym.name} L${sym.startLine}-${sym.endLine}]`;
          if (tag.length <= MAX_SYMBOL_HINT_CHARS) {
            line.symbolHint = tag;
          }
        }
      }
    }),
  );
}

const ALWAYS_SAFE_RG_IDENTITY_ESCAPE_CHARS = new Set([
  "/",
  "!",
  '"',
  "'",
  ";",
  ",",
  "@",
  "%",
  "=",
  "`",
  "_",
]);

const OUTSIDE_CLASS_SAFE_RG_IDENTITY_ESCAPE_CHARS = new Set([
  ":",
  "~",
  "&",
]);

const ALL_SAFE_RG_IDENTITY_ESCAPE_CHARS = new Set([
  ...ALWAYS_SAFE_RG_IDENTITY_ESCAPE_CHARS,
  ...OUTSIDE_CLASS_SAFE_RG_IDENTITY_ESCAPE_CHARS,
  "#",
]);

// Standard Rust `regex` letter escapes (other ASCII letters are unrecognized in rg 13 & 14+).
const VALID_RG_LETTER_ESCAPES = new Set([
  "a",
  "b",
  "d",
  "f",
  "n",
  "r",
  "s",
  "t",
  "v",
  "w",
  "z",
  "A",
  "B",
  "D",
  "P",
  "S",
  "U",
  "W",
  "p",
  "u",
  "x",
]);

// Meta characters and word-boundary escapes (`\<`, `\>`) that carry regex semantics in Rust `regex`.
const RG_META_ESCAPE_CHARS = new Set([
  "\\",
  ".",
  "+",
  "*",
  "?",
  "(",
  ")",
  "|",
  "[",
  "]",
  "{",
  "}",
  "^",
  "$",
  "-",
  "<",
  ">",
]);

const RG_INLINE_FLAG_RE = /\(\?([imsUuRx]*)(?:-([imsUuRx]*))?([):])/y;

interface RgEscapeAnalysis {
  sanitized: string;
  hasPreservedSafeIdentityEscape: boolean;
  hasUnknownEscape: boolean;
}

/**
 * Context-aware sanitizer for unnecessary ASCII punctuation identity escapes (`\/`, `\:`, `\#`, etc.)
 * that older ripgrep (< 14.0) rejects with `error: unrecognized escape sequence`.
 *
 * Preserves semantic escapes:
 * - `\#` whenever extended `(?x)` mode is active (tracks `(?x)`, `(?-x)`, `(?x:...)`, and `(...)` scoping)
 * - `\:`, `\~`, `\&`, `\#` inside `[...]` character classes (including nested classes & leading `]` / `^]`)
 * - Unknown letter/backref escapes such as `\q` (never stripped and flagged as unknown)
 */
function analyzeRgIdentityEscapes(pattern: string): RgEscapeAnalysis {
  if (!pattern.includes("\\")) {
    return {
      sanitized: pattern,
      hasPreservedSafeIdentityEscape: false,
      hasUnknownEscape: false,
    };
  }
  let out = "";
  let xMode = false;
  const xModeStack: boolean[] = [];
  const classStack: Array<{ allowLeadingClose: boolean; allowNegation: boolean }> = [];
  let hasPreservedSafeIdentityEscape = false;
  let hasUnknownEscape = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;

    // In Rust regex `(?x)` mode, `#` starts a comment up to `\n` both outside and inside `[...]`.
    if (xMode && ch === "#") {
      const nl = pattern.indexOf("\n", i);
      if (nl === -1) {
        out += pattern.slice(i);
        break;
      }
      out += pattern.slice(i, nl + 1);
      i = nl;
      continue;
    }

    if (ch === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1]!;
      const inClass = classStack.length > 0;
      if (inClass) {
        const top = classStack[classStack.length - 1]!;
        top.allowLeadingClose = false;
        top.allowNegation = false;
      }

      const canStrip =
        ALWAYS_SAFE_RG_IDENTITY_ESCAPE_CHARS.has(next) ||
        (!inClass &&
          OUTSIDE_CLASS_SAFE_RG_IDENTITY_ESCAPE_CHARS.has(next) &&
          !(next === ":" && out.endsWith("(?"))) ||
        (!inClass && !xMode && next === "#");

      if (canStrip) {
        out += next;
        i += 1;
        continue;
      }

      if (ALL_SAFE_RG_IDENTITY_ESCAPE_CHARS.has(next)) {
        hasPreservedSafeIdentityEscape = true;
      } else if (
        !RG_META_ESCAPE_CHARS.has(next) &&
        !VALID_RG_LETTER_ESCAPES.has(next) &&
        !(xMode && /\s/.test(next))
      ) {
        hasUnknownEscape = true;
      }

      out += ch + next;
      i += 1;
      continue;
    }

    if (classStack.length > 0) {
      const top = classStack[classStack.length - 1]!;
      if (xMode && /\s/.test(ch)) {
        out += ch;
        continue;
      }
      if (ch === "^" && top.allowNegation) {
        top.allowNegation = false;
        out += ch;
        continue;
      }
      if (ch === "]" && top.allowLeadingClose) {
        top.allowLeadingClose = false;
        top.allowNegation = false;
        out += ch;
        continue;
      }
      if (ch === "[") {
        top.allowLeadingClose = false;
        top.allowNegation = false;
        classStack.push({ allowLeadingClose: true, allowNegation: true });
        out += ch;
        continue;
      }
      if (ch === "]") {
        classStack.pop();
        out += ch;
        continue;
      }
      top.allowLeadingClose = false;
      top.allowNegation = false;
      out += ch;
      continue;
    }

    if (ch === "[") {
      classStack.push({ allowLeadingClose: true, allowNegation: true });
      out += ch;
      continue;
    }

    if (ch === "(") {
      RG_INLINE_FLAG_RE.lastIndex = i;
      const flagMatch = RG_INLINE_FLAG_RE.exec(pattern);
      if (flagMatch) {
        const onFlags = flagMatch[1] ?? "";
        const offFlags = flagMatch[2] ?? "";
        const closer = flagMatch[3]!;
        if (closer === ":") {
          xModeStack.push(xMode);
          if (onFlags.includes("x")) xMode = true;
          if (offFlags.includes("x")) xMode = false;
          out += flagMatch[0];
          i += flagMatch[0].length - 1;
          continue;
        }
        if (onFlags.length > 0 || offFlags.length > 0) {
          if (onFlags.includes("x")) xMode = true;
          if (offFlags.includes("x")) xMode = false;
          out += flagMatch[0];
          i += flagMatch[0].length - 1;
          continue;
        }
      }
      xModeStack.push(xMode);
      out += ch;
      continue;
    }

    if (ch === ")") {
      if (xModeStack.length > 0) {
        xMode = xModeStack.pop()!;
      }
      out += ch;
      continue;
    }

    out += ch;
  }

  return {
    sanitized: out,
    hasPreservedSafeIdentityEscape,
    hasUnknownEscape,
  };
}

export function sanitizeRgIdentityEscapes(pattern: string): string {
  return analyzeRgIdentityEscapes(pattern).sanitized;
}

export function patternTargetsHiddenPath(raw?: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("!")) return false;
  const norm = trimmed.replace(/\\/g, "/");
  return /(?:^|[/{,(\s])\.(?!\.?(?:\/|$|,|\}|\)|\s))/.test(norm);
}

function shouldIncludeHidden(
  searchRoot: string,
  baseCwd: string,
  ...patterns: Array<string | undefined>
): boolean {
  const relSearchRoot = toPosixPath(path.relative(baseCwd, searchRoot));
  if (patternTargetsHiddenPath(relSearchRoot)) return true;
  return patterns.some((p) => patternTargetsHiddenPath(p));
}

export const DEFAULT_LOCKFILE_EXCLUDES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "composer.lock",
  "Gemfile.lock",
  "Podfile.lock",
] as const;

const DEFAULT_LOCKFILE_LOWER_SET = new Set<string>(
  DEFAULT_LOCKFILE_EXCLUDES.map((name) => name.toLowerCase()),
);

export const DEFAULT_MINIFIED_EXCLUDES = [
  "*.min.js",
  "*.min.css",
  "*.min.mjs",
  "*.min.cjs",
] as const;

const DEFAULT_MINIFIED_LOWER_SUFFIXES = [
  ".min.js",
  ".min.css",
  ".min.mjs",
  ".min.cjs",
] as const;

export const DEFAULT_SOURCEMAP_EXCLUDES = ["*.map"] as const;

function globTargetsLockfiles(glob: string): boolean {
  return /(?:^|[^a-z0-9])lock(?:file|b|\b(?![/\\]))/i.test(glob);
}

function globTargetsMinified(glob: string): boolean {
  return /\.min(?:\.|[*?[{}]|,|$)|\.\{(?:[^}]*,)?min(?:\.|[*?[{]|(?=[,}]))/i.test(glob);
}

function globTargetsSourcemaps(glob: string): boolean {
  return /\.map(?:[^a-z0-9]|$)|\.\{(?:[^}]*,)?map(?:[*?[{]|(?=[,}]))/i.test(glob);
}

interface NoiseExcludeFlags {
  excludeLockfiles: boolean;
  excludeMinified: boolean;
  excludeSourcemaps: boolean;
}

function resolveNoiseExcludeFlags(
  positiveGlob: string | null,
  typeGlobs: string[] | null,
): NoiseExcludeFlags {
  const targeted = (predicate: (g: string) => boolean): boolean =>
    Boolean(
      (positiveGlob && predicate(positiveGlob)) ||
        (typeGlobs && typeGlobs.some(predicate)),
    );
  return {
    excludeLockfiles: !targeted(globTargetsLockfiles),
    excludeMinified: !targeted(globTargetsMinified),
    excludeSourcemaps: !targeted(globTargetsSourcemaps),
  };
}

function isNoiseExcludedBasename(
  basename: string,
  flags: NoiseExcludeFlags,
): boolean {
  if (!flags.excludeLockfiles && !flags.excludeMinified && !flags.excludeSourcemaps) {
    return false;
  }
  const lower = basename.toLowerCase();
  if (flags.excludeLockfiles && DEFAULT_LOCKFILE_LOWER_SET.has(lower)) {
    return true;
  }
  if (
    flags.excludeMinified &&
    DEFAULT_MINIFIED_LOWER_SUFFIXES.some((suffix) => lower.endsWith(suffix))
  ) {
    return true;
  }
  if (flags.excludeSourcemaps && lower.endsWith(".map")) {
    return true;
  }
  return false;
}

export type RgExit2Classification =
  | { kind: "empty" }
  | { kind: "recoverable"; hasPermissionDenied: boolean; hasNotFound: boolean }
  | { kind: "fatal" };

const RG_FATAL_STDERR_RE =
  /(?:regex parse error|error parsing glob|flag .+ requires|^rg:\s*(?:unrecognized|invalid\b|not a valid))/i;
const RG_ENOENT_STDERR_RE =
  /(?:\bos error (?:2|3)\b|\b(?:ENOENT|ERROR_PATH_NOT_FOUND)\b|no such file or directory|cannot find the (?:file|path))/i;
const RG_PERMISSION_STDERR_RE =
  /(?:\bos error (?:1|5|13)\b|\b(?:EACCES|EPERM|ERROR_ACCESS_DENIED)\b|permission denied|access is denied)/i;
const PERMISSION_DENIED_WARNING =
  "\n[warning: skipped unreadable file(s)/dir(s) due to permission denied]";

/**
 * Classifies ripgrep exit code 2 stderr output into empty (`--no-messages`),
 * recoverable file-level errors (ENOENT/EACCES/EPERM across locales and OS
 * error codes), or fatal errors (bad regex/glob/flags or unexpected errors).
 */
export function classifyRgExit2Stderr(stderrText: string): RgExit2Classification {
  const lines = String(stderrText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return { kind: "empty" };
  }
  let hasPermissionDenied = false;
  let hasNotFound = false;
  for (const line of lines) {
    if (RG_FATAL_STDERR_RE.test(line)) {
      return { kind: "fatal" };
    }
    const isPerm = RG_PERMISSION_STDERR_RE.test(line);
    const isNotFound = RG_ENOENT_STDERR_RE.test(line);
    if (!isPerm && !isNotFound) {
      return { kind: "fatal" };
    }
    if (isPerm) hasPermissionDenied = true;
    if (isNotFound) hasNotFound = true;
  }
  return { kind: "recoverable", hasPermissionDenied, hasNotFound };
}

interface ContentSearchResult {
  files: FileMatches[];
  totalMatches: number;
  truncated: boolean;
  budgetExceeded?: boolean;
  permissionDenied?: boolean;
  permissionDeniedCount?: number;
  skippedLargeFiles?: number;
  skippedErrors?: number;
  zeroCandidates?: boolean;
}

function appendSearchVerdict(text: string, verdict: string | null): string {
  return verdict ? `${text}\n${verdict}` : text;
}

async function runTextOrRegexWithRg(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  budget: QueryBudgetContext,
  patternOverride?: string,
  tierOpts?: FileTierOptions,
): Promise<ContentSearchResult> {
  const maxResults = clampInt(query.maxResults, 1, 200, 40);
  const contextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
  const summary = query.outputMode === "count" || query.outputMode === "files_with_matches";
  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  const fileStat = await fs.stat(searchRoot);
  const isFileTarget = fileStat.isFile();
  if (isFileTarget) {
    if (typeGlobs && !matchesType(searchRoot)) {
      return { files: [], totalMatches: 0, truncated: false, zeroCandidates: true };
    }
    if (fileStat.size > 2 * 1024 * 1024) {
      return { files: [], totalMatches: 0, truncated: false, skippedLargeFiles: 1, zeroCandidates: true };
    }
    if (query.glob) {
      const negated = query.glob.startsWith("!");
      const rawGlob = negated ? query.glob.slice(1) : query.glob;
      const globRe = globToRegExp(rawGlob);
      const relPosix = relativeFile(baseCwd, searchRoot);
      const matched = globRe.test(relPosix) || globRe.test(path.basename(searchRoot));
      if (negated ? matched : !matched) {
        return { files: [], totalMatches: 0, truncated: false, zeroCandidates: true };
      }
    }
    const fh = await fs.open(searchRoot, "r");
    try {
      const head = Buffer.alloc(Math.min(fileStat.size, 8192));
      const { bytesRead } = await fh.read(head, 0, head.length, 0);
      if (isLikelyBinary(head.subarray(0, bytesRead))) {
        return { files: [], totalMatches: 0, truncated: false, zeroCandidates: true };
      }
    } finally {
      await fh.close();
    }
  }
  const perFileCap = isFileTarget ? maxResults : Math.min(maxResults, 50);

  const args = ["--no-config", "--no-messages", "--max-filesize", "2M", "--crlf"];
  if (shouldIncludeHidden(searchRoot, baseCwd, query.glob)) {
    args.push("--hidden");
  }
  if (query.multiline) args.push("--multiline", "--multiline-dotall");
  if (typeGlobs) {
    for (const glob of typeGlobs) args.push("--type-add", `agyfilter:${glob}`);
    args.push("--type", "agyfilter");
  }

  if (query.type === "text") {
    args.push("--fixed-strings");
  }
  if (query.caseSensitive === false) {
    args.push("--ignore-case");
  }
  if (query.glob) {
    args.push(`--glob=${query.glob}`);
  }
  // Always skip heavy vendor/build noise directories unless explicitly targeted
  // by searchRoot (including paths outside baseCwd) or a positive query.glob.
  // Emit default exclusions AFTER user query.glob so positive globs like `*.mjs`
  // cannot override them under ripgrep's last-match-wins precedence.
  const relNative = path.relative(baseCwd, searchRoot);
  const relRoot = toPosixPath(relNative);
  const isInsideBaseCwd =
    relRoot === "" || (relRoot !== ".." && !relRoot.startsWith("../") && !path.isAbsolute(relRoot));
  // Pass a cwd-relative search target when inside baseCwd so ripgrep matches
  // anchored globs (e.g. `dist/*.mjs`, `{dist,src}/*.mjs`, `!src/**`) even
  // when baseCwd traverses a symlink (e.g. macOS `/var` -> `/private/var`).
  const rgSearchTarget = isInsideBaseCwd
    ? !relNative
      ? "."
      : relNative === "-"
        ? `.${path.sep}-`
        : relNative
    : searchRoot;
  const rootSegments = isInsideBaseCwd
    ? (relRoot ? relRoot.split("/") : [])
    : toPosixPath(searchRoot).split("/").filter(Boolean);
  const positiveGlob =
    query.glob && !query.glob.startsWith("!") ? query.glob : null;
  for (const dir of DEFAULT_IGNORE_DIRS) {
    if (
      !rootSegments.includes(dir) &&
      !(positiveGlob && globTargetsDir(positiveGlob, dir))
    ) {
      args.push(`--glob=!**/${dir}/**`);
    }
  }
  if (!isFileTarget) {
    const noiseFlags = resolveNoiseExcludeFlags(positiveGlob, typeGlobs);
    if (noiseFlags.excludeLockfiles) {
      for (const lockfile of DEFAULT_LOCKFILE_EXCLUDES) {
        args.push(`--iglob=!${lockfile}`);
      }
    }
    if (noiseFlags.excludeMinified) {
      for (const minGlob of DEFAULT_MINIFIED_EXCLUDES) {
        args.push(`--iglob=!${minGlob}`);
      }
    }
    if (noiseFlags.excludeSourcemaps) {
      for (const mapGlob of DEFAULT_SOURCEMAP_EXCLUDES) {
        args.push(`--iglob=!${mapGlob}`);
      }
    }
  }

  const rgBin = resolveRipgrepBinary() ?? "rg";
  let rgTimedOut = false;
  let rgPermissionDenied = false;
  let rgSkippedErrors = 0;
  const rgPattern = patternOverride ?? query.pattern;
  const runRg = async (
    runArgs: string[],
    opts?: { allowPartialError?: boolean },
  ): Promise<ExecResult> => {
    const remainingMs = getRemainingMs(budget.callDeadline);
    if (remainingMs <= 0) {
      rgTimedOut = true;
      return {
        exitCode: null,
        signal: null,
        timedOut: true,
        durationMs: 0,
        stdout: "",
        stderr: "",
        truncated: false,
      };
    }
    const res = await execBinaryAsync(rgBin, runArgs, {
      cwd: baseCwd,
      timeoutMs: Math.max(250, Math.min(15_000, remainingMs)),
      maxOutputBytes: 2 * 1024 * 1024,
    });
    if (res.timedOut) {
      rgTimedOut = true;
    }
    if (res.error) {
      throw new Error(`rg spawn error: ${res.error}`);
    }
    // rg exit code 0 = matches found, 1 = no matches, 2 = error (e.g. bad regex, ENOENT, EACCES).
    // When scanning directories or explicit file lists, recoverable file-level errors
    // (empty stderr under --no-messages, or localized/OS-coded ENOENT/EACCES/EPERM) must
    // preserve valid partial stdout results instead of aborting the entire query.
    if (res.exitCode === 2) {
      const cls = classifyRgExit2Stderr(res.stderr);
      if (opts?.allowPartialError && cls.kind === "empty") {
        return res;
      }
      if (opts?.allowPartialError && cls.kind === "recoverable") {
        if (cls.hasPermissionDenied) rgPermissionDenied = true;
        const errLineCount = res.stderr
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean).length;
        rgSkippedErrors += Math.max(1, errLineCount);
        return res;
      }
      throw new Error(res.stderr.trim() || `rg failed for pattern: ${query.pattern}`);
    }
    return res;
  };
  const cutShort = (res: ExecResult): boolean =>
    res.truncated || res.timedOut || res.exitCode === null;

  if (summary) {
    const res = await runRg(
      [
        ...args,
        ...(query.outputMode === "count"
          ? [query.multiline ? "--count-matches" : "--count", "--with-filename", "--null"]
          : ["--files-with-matches", "--null"]),
        "--",
        rgPattern,
        rgSearchTarget,
      ],
      { allowPartialError: !isFileTarget },
    );
    const files: FileMatches[] = [];
    const out = res.stdout;
    let pos = 0;
    while (pos < out.length) {
      const nul = out.indexOf("\0", pos);
      if (nul === -1) break;
      const rawFile = out.slice(pos, nul);
      let count = 0;
      if (query.outputMode === "count") {
        const nl = out.indexOf("\n", nul + 1);
        if (nl === -1) break;
        const rawCount = out.slice(nul + 1, nl).trim();
        count = Number(rawCount);
        pos = nl + 1;
      } else {
        pos = nul + 1;
      }
      if (!rawFile || !matchesType(rawFile)) continue;
      files.push({ file: relativeFile(baseCwd, rawFile), lines: [], count: Number.isFinite(count) ? count : 0 });
    }
    files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    return {
      files: files.slice(0, maxResults),
      totalMatches: 0,
      truncated: files.length > maxResults || cutShort(res),
      ...(rgTimedOut ? { budgetExceeded: true } : {}),
      ...(rgPermissionDenied ? { permissionDenied: true } : {}),
      ...(rgSkippedErrors > 0 ? { skippedErrors: rgSkippedErrors } : {}),
    };
  }

  // Request perFileCap + 1 so hitting the per-file cap still shows as `truncated`.
  const maxCountArgs = query.multiline ? [] : ["--max-count", String(perFileCap + 1)];
  let chosen: Array<{ rawFile: string; relFile: string; count: number }>;
  let truncated = false;

  if (isFileTarget) {
    // Single-file searches have no multi-file thread ordering nondeterminism;
    // skip the counting pass to avoid spawning rg twice.
    chosen = [
      {
        rawFile: searchRoot,
        relFile: relativeFile(baseCwd, searchRoot),
        count: Number.POSITIVE_INFINITY,
      },
    ];
  } else {
    // rg reports files in thread order, so the kept files are chosen from per-file
    // counts in path order, and only those files are searched for lines.
    const counts = await runRg(
      [
        ...args,
        ...maxCountArgs,
        "--count",
        "--with-filename",
        "--null",
        "--",
        rgPattern,
        rgSearchTarget,
      ],
      { allowPartialError: !isFileTarget },
    );
    const counted: Array<{ rawFile: string; relFile: string; count: number }> = [];
    // The text after the last newline is empty or a record cut by the output budget.
    for (const record of counts.stdout.split("\n").slice(0, -1)) {
      const sep = record.lastIndexOf("\0");
      const count = Number(record.slice(sep + 1));
      if (sep <= 0 || !Number.isInteger(count) || count <= 0) continue;
      const rawFile = record.slice(0, sep);
      if (!matchesType(rawFile)) continue;
      counted.push({ rawFile, relFile: relativeFile(baseCwd, rawFile), count });
    }
    counted.sort((a, b) => {
      if (tierOpts) {
        const ra = fileTierRank(a.relFile, tierOpts);
        const rb = fileTierRank(b.relFile, tierOpts);
        if (ra !== rb) return ra - rb;
      }
      return a.relFile < b.relFile ? -1 : a.relFile > b.relFile ? 1 : 0;
    });

    // A multiline count is a lower bound on the matched lines, so the chosen files
    // still cover maxResults.
    chosen = [];
    let coveredMatches = 0;
    for (const item of counted) {
      if (coveredMatches >= maxResults) break;
      chosen.push(item);
      coveredMatches += query.multiline ? item.count : Math.min(item.count, perFileCap);
    }
    truncated = cutShort(counts) || chosen.length < counted.length;
    if (chosen.length === 0) {
      return {
        files: [],
        totalMatches: 0,
        truncated,
        ...(rgTimedOut ? { budgetExceeded: true } : {}),
        ...(rgPermissionDenied ? { permissionDenied: true } : {}),
        ...(rgSkippedErrors > 0 ? { skippedErrors: rgSkippedErrors } : {}),
      };
    }
  }

  // Pass compact relative paths (when inside baseCwd) and chunk arguments so
  // large maxResults batches stay well below Windows' 32 KB CreateProcess limit.
  const toRgArgPath = (rawFile: string): string => {
    const rel = path.relative(baseCwd, path.resolve(baseCwd, rawFile));
    const chosenPath =
      rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
        ? rel
        : rawFile;
    // Never pass bare "-" as a path argument (rg interprets "-" as stdin)
    return chosenPath === "-" ? `.${path.sep}-` : chosenPath;
  };
  const rgChunks: string[][] = [];
  let currentChunk: string[] = [];
  let currentChunkChars = 0;
  const maxArgChars = 20_000;
  for (const item of chosen) {
    const argPath = toRgArgPath(item.rawFile);
    const est = argPath.length + 3;
    if (currentChunk.length > 0 && currentChunkChars + est > maxArgChars) {
      rgChunks.push(currentChunk);
      currentChunk = [];
      currentChunkChars = 0;
    }
    currentChunk.push(argPath);
    currentChunkChars += est;
  }
  if (currentChunk.length > 0) rgChunks.push(currentChunk);

  const byFile = new Map<string, Map<number, SearchLine>>();
  const fileEncodings = new Map<string, TextFileEncoding>();
  for (const chunk of rgChunks) {
    const res = await runRg(
      [
        ...args,
        ...maxCountArgs,
        "--json",
        ...(contextLines > 0 ? ["-C", String(contextLines)] : []),
        "--",
        rgPattern,
        ...chunk,
      ],
      { allowPartialError: !isFileTarget },
    );
    if (cutShort(res)) truncated = true;

    for (const rawLine of res.stdout.split("\n")) {
      if (!rawLine.trim()) continue;
      let ev: {
        type?: string;
        data?: {
          path?: { text?: string; bytes?: string };
          line_number?: number;
          lines?: { text?: string; bytes?: string };
          submatches?: Array<{ start?: number; end?: number }>;
        };
      };
      try {
        ev = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (ev.type !== "match" && ev.type !== "context") continue;
      const rawFile =
        ev.data?.path?.text ??
        (ev.data?.path?.bytes ? Buffer.from(ev.data.path.bytes, "base64").toString("utf8") : undefined);
      const lineNumber = ev.data?.line_number;
      const rawBuf = ev.data?.lines?.bytes ? Buffer.from(ev.data.lines.bytes, "base64") : null;
      let rawText: string;
      let lineEncoding: TextFileEncoding = "utf-8";
      if (ev.data?.lines?.text !== undefined) {
        rawText = ev.data.lines.text;
      } else if (rawBuf) {
        const decodedGb = tryDecodeGb18030Buffer(rawBuf);
        if (decodedGb !== null) {
          rawText = decodedGb;
          lineEncoding = "gb18030";
        } else {
          rawText = rawBuf.toString("utf8");
        }
      } else {
        rawText = "";
      }
      if (!rawFile || typeof lineNumber !== "number") continue;

      const relFile = relativeFile(baseCwd, rawFile);
      if (lineEncoding === "gb18030") {
        fileEncodings.set(relFile, "gb18030");
      }
      let lineMap = byFile.get(relFile);
      if (!lineMap) {
        lineMap = new Map<number, SearchLine>();
        byFile.set(relFile, lineMap);
      }
      const isMatch = ev.type === "match";
      const submatchRanges: Array<{ start: number; end: number }> = [];
      if (isMatch && Array.isArray(ev.data?.submatches) && ev.data.submatches.length > 0) {
        let utf8Buf = rawBuf;
        const isAsciiOnly = !utf8Buf && Buffer.byteLength(rawText, "utf8") === rawText.length;
        const byteToChar = (byteOffset: number): number => {
          if (byteOffset <= 0) return 0;
          if (lineEncoding === "gb18030" && rawBuf) {
            return decodeGb18030PrefixLength(rawBuf, byteOffset);
          }
          if (isAsciiOnly) return Math.min(byteOffset, rawText.length);
          if (!utf8Buf) utf8Buf = Buffer.from(rawText, "utf8");
          const clamped = Math.min(byteOffset, utf8Buf.length);
          return utf8Buf.subarray(0, clamped).toString("utf8").length;
        };
        for (const sm of ev.data.submatches) {
          if (typeof sm?.start !== "number") continue;
          const start = byteToChar(sm.start);
          const end = typeof sm.end === "number" ? Math.max(start, byteToChar(sm.end)) : start;
          submatchRanges.push({ start, end });
        }
      }

      const lineText = rawText.replace(/\r?\n$/, "");
      // A multiline match event spans several lines; each one counts as a match.
      const segments = isMatch && query.multiline ? lineText.split(/\r?\n/) : [lineText];
      let segStart = 0;
      for (const [offset, text] of segments.entries()) {
        const segEnd = segStart + text.length;
        const line = lineNumber + offset;
        if (!lineMap.get(line)?.isMatch) {
          let matchStart: number | undefined;
          let matchEnd: number | undefined;
          if (isMatch && submatchRanges.length > 0) {
            const hit = submatchRanges.find((r) =>
              r.start === r.end
                ? r.start >= segStart && r.start <= segEnd
                : r.start <= segEnd && r.end > segStart,
            );
            if (hit) {
              matchStart = Math.max(0, Math.min(hit.start - segStart, text.length));
              matchEnd = Math.max(matchStart, Math.min(hit.end - segStart, text.length));
            }
          }
          lineMap.set(line, {
            lineNumber: line,
            text,
            isMatch,
            ...(matchStart !== undefined ? { matchStart, matchEnd } : {}),
          });
        }
        segStart = segEnd;
        if (rawText[segStart] === "\r" && rawText[segStart + 1] === "\n") {
          segStart += 2;
        } else if (rawText[segStart] === "\n") {
          segStart += 1;
        }
      }
    }
  }

  // Keep matches in path and line order up to maxResults. Without multiline, a
  // file keeps at most its counted matches: rg searches an explicitly named
  // binary file past the NUL byte at which the counting pass stopped.
  const files: FileMatches[] = [];
  let totalMatches = 0;
  for (const { relFile, count } of chosen) {
    if (totalMatches >= maxResults) {
      truncated = true;
      break;
    }
    const fileCap = query.multiline ? maxResults : Math.min(count, perFileCap);
    const budget = Math.min(fileCap, maxResults - totalMatches);
    const sorted = [...(byFile.get(relFile)?.values() ?? [])].sort(
      (a, b) => a.lineNumber - b.lineNumber,
    );
    const lines: SearchLine[] = [];
    let kept = 0;
    let lastKeptMatchLine = -1;
    for (const line of sorted) {
      if (line.isMatch) {
        if (kept === budget) {
          truncated = true;
          if (
            lastKeptMatchLine !== -1 &&
            line.lineNumber <= lastKeptMatchLine + contextLines
          ) {
            lines.push({ lineNumber: line.lineNumber, text: line.text, isMatch: false });
          }
          continue;
        }
        kept += 1;
        lastKeptMatchLine = line.lineNumber;
        lines.push(line);
      } else if (kept < budget || line.lineNumber <= lastKeptMatchLine + contextLines) {
        // Before the budget is spent, a context line belongs to a kept match;
        // afterwards only the after-context of the last kept match remains.
        lines.push(line);
      }
    }
    if (kept === 0) continue;
    const encoding = fileEncodings.get(relFile);
    files.push({
      file: relFile,
      lines,
      ...(encoding === "gb18030" ? { encoding } : {}),
    });
    totalMatches += kept;
  }

  return {
    files,
    totalMatches,
    truncated,
    ...(rgTimedOut ? { budgetExceeded: true } : {}),
    ...(rgPermissionDenied ? { permissionDenied: true } : {}),
    ...(rgSkippedErrors > 0 ? { skippedErrors: rgSkippedErrors } : {}),
  };
}

function* multilineMatches(content: string, regex: RegExp): Generator<RegExpMatchArray> {
  let previousEnd = -1;
  for (const match of content.matchAll(regex)) {
    const start = match.index!;
    if (start === content.length && (content.length === 0 || content.endsWith("\n"))) break;
    if (match[0] === "") {
      // Match rg's CRLF boundaries and omit empty matches adjacent to the prior match.
      if (start === previousEnd || (content[start - 1] === "\r" && content[start] === "\n")) continue;
    }
    previousEnd = start + match[0].length;
    yield match;
  }
}

function multilineMatchLines(
  content: string,
  regex: RegExp,
  limit: number,
): MatchedLineInfo[] {
  const results: MatchedLineInfo[] = [];
  let line = 0;
  let lineStart = 0;
  let nextBreak = content.indexOf("\n");

  // Matches arrive in offset order. Track line boundaries as the matches advance.
  for (const match of multilineMatches(content, regex)) {
    const start = match.index!;
    const rawEnd = start + match[0].length;
    const end = start + Math.max(0, match[0].length - 1);
    while (nextBreak !== -1 && nextBreak < start) {
      line++;
      lineStart = nextBreak + 1;
      nextBreak = content.indexOf("\n", lineStart);
    }
    while (true) {
      if (results.at(-1)?.lineIndex !== line) {
        const rawLineEnd = nextBreak === -1 ? content.length : nextBreak;
        const lineEnd =
          rawLineEnd > lineStart && content[rawLineEnd - 1] === "\r"
            ? rawLineEnd - 1
            : rawLineEnd;
        const lineLen = lineEnd - lineStart;
        const matchStart = Math.max(0, Math.min(start - lineStart, lineLen));
        const matchEnd = Math.max(matchStart, Math.min(rawEnd - lineStart, lineLen));
        results.push({ lineIndex: line, matchStart, matchEnd });
      }
      if (results.length >= limit) return results;
      if (nextBreak === -1 || nextBreak >= end) break;
      line++;
      lineStart = nextBreak + 1;
      nextBreak = content.indexOf("\n", lineStart);
    }
  }
  return results;
}

async function runTextOrRegexWithNode(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  budget: QueryBudgetContext,
  tierOpts?: FileTierOptions,
  linearTokenRelax?: LinearTokenRelaxOptions,
): Promise<ContentSearchResult> {
  const maxResults = clampInt(query.maxResults, 1, 200, 40);
  const contextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
  const flags = (query.caseSensitive === false ? "i" : "") + (query.multiline ? "gmsu" : "");

  let regex: RegExp;
  if (query.type === "regex") {
    try {
      regex = new RegExp(query.pattern, flags);
    } catch (err) {
      // Retry without strict Unicode 'u' mode so ripgrep-valid identity escapes
      // (e.g. `\:` or `\#`) remain compatible in multiline Node fallback.
      if (flags.includes("u")) {
        try {
          regex = new RegExp(query.pattern, flags.replace("u", ""));
        } catch {
          throw new Error(
            `Invalid regex '${query.pattern}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        throw new Error(
          `Invalid regex '${query.pattern}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } else {
    const escaped = query.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    regex = new RegExp(escaped, flags);
  }

  const summary = query.outputMode === "count" || query.outputMode === "files_with_matches";
  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  let discoveryTruncated = false;
  const globNegated = Boolean(query.glob && query.glob.startsWith("!"));
  const rawGlob = query.glob ? (globNegated ? query.glob.slice(1) : query.glob) : null;
  const globRegex = rawGlob ? globToRegExp(rawGlob) : null;
  const positiveGlob = rawGlob && !globNegated ? rawGlob : null;
  const noiseFlags = resolveNoiseExcludeFlags(positiveGlob, typeGlobs);
  const globMatchesFile = (relPosix: string, isSingleFileTarget = false): boolean => {
    if (!matchesType(relPosix)) return false;
    if (!isSingleFileTarget) {
      const base = relPosix.split("/").pop() ?? relPosix;
      if (isNoiseExcludedBasename(base, noiseFlags)) return false;
    }
    if (!globRegex) return true;
    let matched = globRegex.test(relPosix);
    // Also match basename when pattern has no slash (like '*.ts' or '!*.ts')
    if (!matched && !rawGlob!.includes("/")) {
      const base = relPosix.split("/").pop() ?? relPosix;
      matched = globRegex.test(base);
    }
    return globNegated ? !matched : matched;
  };

  const stat = await fs.stat(searchRoot);
  const perFileCap = stat.isFile() ? maxResults : Math.min(maxResults, 50);
  let targetFiles: Array<{ abs: string; rel: string }>;
  let discoveryBudgetExceeded = false;
  let permissionDeniedCount = 0;
  let skippedLargeFiles = 0;
  let skippedErrors = 0;
  if (stat.isFile()) {
    const relPosix =
      toPosixPath(path.relative(baseCwd, searchRoot)) || path.basename(searchRoot);
    targetFiles = globMatchesFile(relPosix, true)
      ? [{ abs: searchRoot, rel: relativeFile(baseCwd, searchRoot) }]
      : [];
  } else {
    const includeHidden = shouldIncludeHidden(searchRoot, baseCwd, query.glob);
    let ignoreDirs: Set<string> | undefined;
    if (rawGlob && !globNegated) {
      const targeted = [...DEFAULT_IGNORE_DIRS].filter((dir) =>
        globTargetsDir(rawGlob, dir),
      );
      if (targeted.length > 0) {
        ignoreDirs = new Set(DEFAULT_IGNORE_DIRS);
        for (const dir of targeted) ignoreDirs.delete(dir);
      }
    }
    const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
    if (walkRemainingMs <= 0) {
      return { files: [], totalMatches: 0, truncated: true, budgetExceeded: true };
    }
    const walked = await walkFiles(searchRoot, {
      maxFiles: 8000,
      includeHidden,
      ignoreDirs,
      fileFilter: (relPosix) => globMatchesFile(relPosix, false),
      timeoutMs: walkRemainingMs,
      maxDirs: budget.walkMaxDirs,
      dirCache: budget.dirCache,
      respectGitignore: true,
      ignoreCache: budget.ignoreCache,
      ignoreBoundaryRoot: baseCwd,
      unignoreGitignoreDir:
        rawGlob && !globNegated ? (dirName) => globTargetsDir(rawGlob, dirName) : undefined,
    });
    discoveryTruncated = walked.truncated;
    if (walked.timedOut || walked.dirsTruncated) {
      discoveryBudgetExceeded = true;
    }
    if (walked.permissionDeniedCount) {
      permissionDeniedCount += walked.permissionDeniedCount;
      skippedErrors += walked.permissionDeniedCount;
    }
    // Precompute relative paths once in O(N) instead of O(N log N) inside sort.
    const rootRel = toPosixPath(path.relative(baseCwd, searchRoot));
    const useFastPrefix = Boolean(
      rootRel === "" || (!rootRel.startsWith("..") && !path.isAbsolute(rootRel)),
    );
    targetFiles = walked.files.map((rel) => {
      const abs = path.join(searchRoot, rel);
      const displayRel = useFastPrefix
        ? rootRel
          ? `${rootRel}/${rel}`
          : rel
        : relativeFile(baseCwd, abs);
      return { abs, rel: displayRel };
    });
    targetFiles.sort((a, b) => {
      if (tierOpts) {
        const ra = fileTierRank(a.rel, tierOpts);
        const rb = fileTierRank(b.rel, tierOpts);
        if (ra !== rb) return ra - rb;
      }
      return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
    });
  }

  if (targetFiles.length === 0) {
    return {
      files: [],
      totalMatches: 0,
      truncated: discoveryTruncated,
      zeroCandidates: !discoveryTruncated && !discoveryBudgetExceeded,
      ...(discoveryBudgetExceeded ? { budgetExceeded: true } : {}),
      ...(permissionDeniedCount > 0 ? { permissionDenied: true, permissionDeniedCount } : {}),
    };
  }

  // Fast whole-buffer / whole-file prechecks skip UTF-8 decoding and line splitting
  // on non-matching files while staying 100% faithful to line-by-line matching.
  const canBufPrecheck =
    !linearTokenRelax &&
    query.type === "text" &&
    query.caseSensitive !== false &&
    !query.multiline &&
    query.pattern.length > 0 &&
    !query.pattern.includes("\uFFFD");
  const patternBuf = canBufPrecheck ? Buffer.from(query.pattern, "utf8") : null;
  const patternIsAscii =
    patternBuf !== null && patternBuf.length === query.pattern.length;
  const canTextCaseInsensitivePrecheck =
    !linearTokenRelax &&
    query.type === "text" &&
    query.caseSensitive === false &&
    !query.multiline &&
    query.pattern.length > 0;
  let wholeFileRegex: RegExp | null = null;
  const regexHasDollar = query.type === "regex" && query.pattern.includes("$");
  // Whole-file /m precheck can false-negative on lookarounds matching whitespace/newlines
  // across line boundaries (e.g. `foo(?!\s)` or `(?<!\s)foo`) or inline modifiers disabling
  // multiline mode (e.g. `(?-m:^foo)`), so skip precheck for them.
  const regexUnsafeForWholeFile =
    query.type === "regex" && /\(\?<?[=!]|\(\?[a-z]*-[a-z]*m/.test(query.pattern);
  if (!linearTokenRelax && query.type === "regex" && !query.multiline && !regexUnsafeForWholeFile) {
    try {
      wholeFileRegex = new RegExp(
        regex.source,
        `${query.caseSensitive === false ? "i" : ""}m`,
      );
    } catch {
      wholeFileRegex = null;
    }
  }

  const files: FileMatches[] = [];
  let totalMatches = 0;
  let truncated = false;

  const buildFileMatches = (
    relFile: string,
    allLines: string[],
    keptMatches: MatchedLineInfo[],
    encoding?: TextFileEncoding,
  ): FileMatches => {
    const lineMap = new Map<number, SearchLine>();
    for (const match of keptMatches) {
      const mIdx = match.lineIndex;
      const from = Math.max(0, mIdx - contextLines);
      const to = Math.min(allLines.length - 1, mIdx + contextLines);
      for (let j = from; j <= to; j++) {
        const ln = j + 1;
        const prev = lineMap.get(ln);
        if (j === mIdx) {
          if (!prev?.isMatch) {
            lineMap.set(ln, {
              lineNumber: ln,
              text: allLines[j]!,
              isMatch: true,
              ...(match.matchStart !== undefined
                ? { matchStart: match.matchStart, matchEnd: match.matchEnd }
                : {}),
            });
          }
        } else if (!prev) {
          lineMap.set(ln, {
            lineNumber: ln,
            text: allLines[j]!,
            isMatch: false,
          });
        }
      }
    }
    return {
      file: relFile,
      lines: [...lineMap.values()].sort((a, b) => a.lineNumber - b.lineNumber),
      ...(encoding === "gb18030" ? { encoding } : {}),
    };
  };

  const batchSize = 16;
  let anyFileTruncated = false;
  let scanTimedOut = false;
  for (let i = 0; i < targetFiles.length && !truncated; i += batchSize) {
    if (Date.now() >= budget.callDeadline) {
      scanTimedOut = true;
      truncated = true;
      break;
    }
    const batch = targetFiles.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async ({ abs: absFile, rel: relFile }): Promise<{ relFile: string; lines: string[]; matchedLines: MatchedLineInfo[]; count: number; fileTruncated: boolean; encoding: TextFileEncoding } | null> => {
        try {
          const st = await fs.stat(absFile);
          if (budget.statCache && !budget.statCache.has(absFile)) {
            budget.statCache.set(absFile, Promise.resolve(st));
          }
          if (st.size > 2 * 1024 * 1024) {
            skippedLargeFiles++;
            return null;
          }
          const buf = await fs.readFile(absFile);
          if (isLikelyBinary(buf)) return null;
          if (patternBuf && buf.indexOf(patternBuf) === -1) {
            if (patternIsAscii || isUtf8(buf)) return null;
          }

          const decoded = decodeTextBuffer(buf, {
            filePath: absFile,
            allowLegacyEncoding: true,
          });
          const content = decoded.content;
          if (canTextCaseInsensitivePrecheck && !regex.test(content)) return null;
          if (wholeFileRegex && (!regexHasDollar || buf.indexOf(0x0d) === -1)) {
            if (!wholeFileRegex.test(content)) return null;
          }

          let lines: string[] = [];
          let matchedLines: MatchedLineInfo[] = [];
          let count = 0;
          let fileTruncated = false;
          if (query.multiline && summary) {
            for (const _match of multilineMatches(content, regex)) {
              count++;
              if (query.outputMode === "files_with_matches") break;
            }
          } else if (query.multiline) {
            matchedLines = multilineMatchLines(content, regex, maxResults + 1);
            count = matchedLines.length;
            if (count > 0) {
              lines = content.split(/\r?\n/);
              if (lines.length > 0 && lines.at(-1) === "") lines.pop();
            }
          } else {
            lines = content.split(/\r?\n/);
            if (lines.length > 0 && lines.at(-1) === "") lines.pop();
            for (let idx = 0; idx < lines.length; idx++) {
              const line = lines[idx]!;
              const hit = linearTokenRelax
                ? matchLinearTokensInLine(line, linearTokenRelax)
                : summary
                  ? regex.test(line)
                    ? { index: 0, length: 0 }
                    : null
                  : (() => {
                      const m = regex.exec(line);
                      return m ? { index: m.index, length: m[0].length } : null;
                    })();
              if (hit) {
                if (!summary && matchedLines.length >= perFileCap) {
                  fileTruncated = true;
                  break;
                }
                matchedLines.push({
                  lineIndex: idx,
                  matchStart: hit.index,
                  matchEnd: hit.index + hit.length,
                });
                if (query.outputMode === "files_with_matches") break;
              }
            }
            count = matchedLines.length;
          }
          if (!count) return null;
          return {
            relFile,
            lines: summary ? [] : lines,
            matchedLines,
            count,
            fileTruncated,
            encoding: decoded.encoding,
          };
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === "EACCES" || code === "EPERM") {
            permissionDeniedCount++;
            skippedErrors++;
          } else if (code !== undefined) {
            skippedErrors++;
          }
          return null;
        }
      }),
    );

    for (const item of results) {
      if (!item) continue;
      if (summary) {
        if (files.length === maxResults) {
          truncated = true;
          break;
        }
        files.push({
          file: item.relFile,
          lines: [],
          count: item.count,
          ...(item.encoding === "gb18030" ? { encoding: item.encoding } : {}),
        });
        continue;
      }
      if (item.fileTruncated) {
        anyFileTruncated = true;
      }
      if (totalMatches + item.matchedLines.length > maxResults) {
        const remaining = maxResults - totalMatches;
        if (remaining > 0) {
          const kept = item.matchedLines.slice(0, remaining);
          files.push(buildFileMatches(item.relFile, item.lines, kept, item.encoding));
          totalMatches += kept.length;
        }
        truncated = true;
        break;
      }
      files.push(buildFileMatches(item.relFile, item.lines, item.matchedLines, item.encoding));
      totalMatches += item.matchedLines.length;
    }
  }

  return {
    files,
    totalMatches,
    truncated: truncated || anyFileTruncated || discoveryTruncated,
    ...(discoveryBudgetExceeded || scanTimedOut ? { budgetExceeded: true } : {}),
    ...(permissionDeniedCount > 0 ? { permissionDenied: true, permissionDeniedCount } : {}),
    ...(skippedLargeFiles > 0 ? { skippedLargeFiles } : {}),
    ...(skippedErrors > 0 ? { skippedErrors } : {}),
  };
}

interface GlobFallbackPlan {
  match: (relPosix: string, base: string) => boolean;
  matchedNote: string;
  emptyMessage: string;
}

function buildGlobFallbackPlan(pattern: string): GlobFallbackPlan | null {
  // Case 1: Regex alternation (`a|b|c`) accidentally passed to a glob query
  if (!pattern.includes("{") && pattern.includes("|")) {
    const terms = pattern
      .split("|")
      .map((part) => part.trim())
      .filter(Boolean);
    if (terms.length >= 2) {
      const termMatchers = terms.map((term) => {
        const hasGlobMeta = /[*?[\]{}]/.test(term);
        if (hasGlobMeta) {
          try {
            const re = globToRegExp(term);
            const matchBase = !term.includes("/");
            return (relPosix: string, base: string) =>
              re.test(relPosix) || (matchBase && re.test(base));
          } catch {
            // Fall through to case-insensitive substring matching
          }
        }
        const needle = term.toLowerCase();
        return (relPosix: string) => relPosix.toLowerCase().includes(needle);
      });
      const allBare = terms.every((t) => !/[*?[\]{}/]/.test(t));
      const label = allBare ? `**/*{${terms.join(",")}}*` : `{${terms.join(",")}}`;
      return {
        match: (relPosix, base) => termMatchers.some((fn) => fn(relPosix, base)),
        matchedNote: `[note: exact glob matched 0 files; auto-expanded regex '|' to "${label}" (glob uses * and {a,b}, not |)]`,
        emptyMessage: "(no files matched; hint: glob uses * and {a,b}, not regex |)",
      };
    }
  }

  // Case 2: Bare keyword without glob wildcards, slashes, or extension dot (e.g. "proxy")
  if (/^[A-Za-z0-9_-]+$/.test(pattern)) {
    const needle = pattern.toLowerCase();
    return {
      match: (relPosix) => relPosix.toLowerCase().includes(needle),
      matchedNote: `[note: exact glob "${pattern}" matched 0 files; showing case-insensitive path matches for "*${pattern}*"]`,
      emptyMessage: "(no files matched)",
    };
  }

  return null;
}

async function formatGlobWalkResult(
  walked: { files: string[]; truncated: boolean; timedOut?: boolean; dirsTruncated?: boolean },
  searchRoot: string,
  baseCwd: string,
  maxResults: number,
  sortBy: SearchQuery["sortBy"],
  notePrefix?: string,
): Promise<string> {
  const relPrefix = toPosixPath(path.relative(baseCwd, searchRoot));
  const sortedFiles = [...walked.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sortBy === "mtime") {
    const mtimes = new Map<string, number>();
    for (let i = 0; i < sortedFiles.length; i += 32) {
      await Promise.all(sortedFiles.slice(i, i + 32).map(async (file) => {
        const stat = await fs.lstat(path.join(searchRoot, file)).catch(() => undefined);
        mtimes.set(file, stat?.mtimeMs ?? -Infinity);
      }));
    }
    sortedFiles.sort((a, b) => mtimes.get(b)! - mtimes.get(a)! || (a < b ? -1 : a > b ? 1 : 0));
  }
  const items = sortedFiles.slice(0, maxResults).map((f) => {
    if (!relPrefix || relPrefix === ".") return f;
    return `${relPrefix}/${f}`;
  });
  const truncated = walked.truncated || sortedFiles.length > maxResults;
  const header = notePrefix ? `${notePrefix}\n` : "";

  if (!truncated) {
    const verdict = formatSearchVerdict({
      matchCount: items.length,
      maxResults,
      hitCap: false,
      alreadyNotedTruncation: false,
    });
    return appendSearchVerdict(`${header}${items.join("\n")}`, verdict);
  }

  // Summarize omitted matches by top-level directory so callers can scope follow-ups
  const omitted = sortedFiles.slice(maxResults);
  const dirCounts = new Map<string, number>();
  for (const f of omitted) {
    const slash = f.indexOf("/");
    const bucket = slash === -1 ? "(root)" : `${f.slice(0, slash)}/`;
    dirCounts.set(bucket, (dirCounts.get(bucket) ?? 0) + 1);
  }
  const topDirs = [...dirCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 6)
    .map(([dir, cnt]) => `${dir} (${cnt})`);
  const totalLabel = walked.truncated
    ? `${walked.files.length}+`
    : String(walked.files.length);
  const dirSummary =
    topDirs.length > 0 ? `; omitted dirs: ${topDirs.join(", ")}` : "";
  const budgetNote =
    walked.timedOut || walked.dirsTruncated
      ? "; scan budget reached — narrow 'path' or 'glob'"
      : "";
  const suffix = `\n... [truncated at ${maxResults} of ${totalLabel} files${dirSummary}${budgetNote}]`;
  return `${header}${items.join("\n")}${suffix}`;
}

async function runGlobQuery(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  isFileTarget: boolean,
  budget: QueryBudgetContext,
): Promise<string> {
  const maxResults = clampInt(query.maxResults, 1, 300, 80);
  const pattern = query.pattern.trim() || "**/*";
  const matcher = globToRegExp(pattern);
  const matchesType = fileTypeMatcher(query.fileType);
  const matchBasename = !pattern.includes("/");
  const includeHidden = shouldIncludeHidden(searchRoot, baseCwd, pattern);

  if (isFileTarget) {
    if (!matchesType(searchRoot)) {
      return appendSearchVerdict(
        "(no files matched)",
        formatSearchVerdict({ matchCount: 0, maxResults }),
      );
    }
    const rel = toPosixPath(path.relative(baseCwd, searchRoot)) || path.basename(searchRoot);
    const base = path.basename(searchRoot);
    const matched = matcher.test(rel) || (matchBasename && matcher.test(base));
    if (matched) {
      return appendSearchVerdict(rel, formatSearchVerdict({ matchCount: 1, maxResults }));
    }
    const fallback = buildGlobFallbackPlan(pattern);
    if (fallback) {
      return fallback.match(rel, base)
        ? appendSearchVerdict(
            `${fallback.matchedNote}\n${rel}`,
            formatSearchVerdict({ matchCount: 1, maxResults }),
          )
        : appendSearchVerdict(
            fallback.emptyMessage,
            formatSearchVerdict({ matchCount: 0, maxResults }),
          );
    }
    return appendSearchVerdict(
      "(no files matched)",
      formatSearchVerdict({ matchCount: 0, maxResults }),
    );
  }

  const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
  if (walkRemainingMs <= 0) {
    return appendSearchVerdict(
      "(no files matched before scan budget reached — narrow 'path' or 'glob')",
      formatSearchVerdict({ matchCount: 0, maxResults, timedOut: true }),
    );
  }

  const scanLimit = Math.max(maxResults + 1, 2000);
  const unignoreGitignoreDir = !pattern.startsWith("!")
    ? (dirName: string) => globTargetsDir(pattern, dirName)
    : undefined;
  const walked = await walkFiles(searchRoot, {
    maxFiles: scanLimit,
    includeHidden,
    timeoutMs: walkRemainingMs,
    maxDirs: budget.walkMaxDirs,
    dirCache: budget.dirCache,
    respectGitignore: true,
    ignoreCache: budget.ignoreCache,
    ignoreBoundaryRoot: baseCwd,
    unignoreGitignoreDir,
    fileFilter: (relPosix) => {
      if (!matchesType(relPosix)) return false;
      if (matcher.test(relPosix)) return true;
      if (matchBasename) {
        const base = relPosix.split("/").pop() ?? relPosix;
        return matcher.test(base);
      }
      return false;
    },
  });

  if (walked.files.length > 0) {
    return formatGlobWalkResult(walked, searchRoot, baseCwd, maxResults, query.sortBy);
  }

  if (walked.timedOut || walked.dirsTruncated) {
    return appendSearchVerdict(
      "(no files matched before scan budget reached — narrow 'path' or 'glob')",
      formatSearchVerdict({
        matchCount: 0,
        maxResults,
        timedOut: true,
        skippedErrors: walked.permissionDeniedCount,
      }),
    );
  }

  const fallback = buildGlobFallbackPlan(pattern);
  if (fallback) {
    const fallbackRemainingMs = getEffectiveWalkTimeoutMs(budget);
    if (fallbackRemainingMs <= 0) {
      return appendSearchVerdict(
        "(no files matched before scan budget reached — narrow 'path' or 'glob')",
        formatSearchVerdict({
          matchCount: 0,
          maxResults,
          timedOut: true,
          skippedErrors: walked.permissionDeniedCount,
        }),
      );
    }
    const fallbackWalked = await walkFiles(searchRoot, {
      maxFiles: scanLimit,
      includeHidden,
      timeoutMs: fallbackRemainingMs,
      maxDirs: budget.walkMaxDirs,
      dirCache: budget.dirCache,
      respectGitignore: true,
      ignoreCache: budget.ignoreCache,
      ignoreBoundaryRoot: baseCwd,
      unignoreGitignoreDir,
      fileFilter: (relPosix) => {
        if (!matchesType(relPosix)) return false;
        const base = relPosix.split("/").pop() ?? relPosix;
        return fallback.match(relPosix, base);
      },
    });
    if (fallbackWalked.files.length > 0) {
      return formatGlobWalkResult(
        fallbackWalked,
        searchRoot,
        baseCwd,
        maxResults,
        query.sortBy,
        fallback.matchedNote,
      );
    }
    const skippedErrors = fallbackWalked.permissionDeniedCount ?? walked.permissionDeniedCount;
    if (fallbackWalked.timedOut || fallbackWalked.dirsTruncated) {
      return appendSearchVerdict(
        "(no files matched before scan budget reached — narrow 'path' or 'glob')",
        formatSearchVerdict({ matchCount: 0, maxResults, timedOut: true, skippedErrors }),
      );
    }
    return appendSearchVerdict(
      fallback.emptyMessage,
      formatSearchVerdict({ matchCount: 0, maxResults, skippedErrors }),
    );
  }

  return appendSearchVerdict(
    "(no files matched)",
    formatSearchVerdict({
      matchCount: 0,
      maxResults,
      skippedErrors: walked.permissionDeniedCount,
    }),
  );
}

function relativeFile(baseCwd: string, file: string): string {
  return toPosixPath(path.relative(baseCwd, path.resolve(baseCwd, file))) || path.basename(file);
}

async function runFuzzyQuery(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  isFileTarget: boolean,
  budget: QueryBudgetContext,
): Promise<string> {
  const pattern = query.pattern.trim();
  if (!pattern) throw new Error("Fuzzy pattern must not be blank");
  const matchesType = fileTypeMatcher(query.fileType);
  const globNegated = Boolean(query.glob && query.glob.startsWith("!"));
  const rawGlob = query.glob ? (globNegated ? query.glob.slice(1) : query.glob) : null;
  const globRe = rawGlob ? globToRegExp(rawGlob) : null;
  const matchesCandidate = (relPosix: string): boolean => {
    if (!matchesType(relPosix)) return false;
    if (!globRe) return true;
    const hit =
      globRe.test(relPosix) ||
      (!rawGlob!.includes("/") && globRe.test(relPosix.split("/").pop() ?? relPosix));
    return globNegated ? !hit : hit;
  };
  const includeHidden = shouldIncludeHidden(searchRoot, baseCwd, pattern, query.glob);
  const maxResults = clampInt(query.maxResults, 1, 200, 30);
  const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
  if (!isFileTarget && walkRemainingMs <= 0) {
    return appendSearchVerdict(
      "(no files matched before scan budget reached — narrow 'path')",
      formatSearchVerdict({ matchCount: 0, maxResults, timedOut: true }),
    );
  }
  const indexGen = getWorkspaceFileIndexGeneration();
  const indexEpoch = getWorkspaceEpoch(searchRoot);
  const unignoreGitignoreDir =
    rawGlob && !globNegated
      ? (dirName: string) => globTargetsDir(rawGlob, dirName)
      : undefined;
  const walked = isFileTarget
    ? {
        files: [searchRoot],
        truncated: false,
        timedOut: false,
        dirsTruncated: false,
        permissionDeniedCount: 0,
      }
    : await walkFiles(searchRoot, {
        maxFiles: 8000,
        includeHidden,
        fileFilter: matchesCandidate,
        timeoutMs: walkRemainingMs,
        maxDirs: budget.walkMaxDirs,
        dirCache: budget.dirCache,
        respectGitignore: true,
        ignoreCache: budget.ignoreCache,
        ignoreBoundaryRoot: baseCwd,
        unignoreGitignoreDir,
      });
  if (
    !isFileTarget &&
    !query.fileType &&
    !query.glob &&
    !walked.truncated &&
    !walked.timedOut &&
    !walked.dirsTruncated
  ) {
    const realRootDir = await fs.realpath(searchRoot).catch(() => searchRoot);
    storeWorkspaceFileIndex(
      {
        rootDir: searchRoot,
        realRootDir,
        includeHidden,
        respectGitignore: true,
        files: walked.files,
        truncated: false,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now(),
      },
      indexGen,
      indexEpoch,
    );
  }
  const candidates = walked.files
    .map((file) => relativeFile(baseCwd, path.resolve(searchRoot, file)))
    .filter((rel) => !isFileTarget || matchesCandidate(rel));
  const { matches, totalMatched } = rankFuzzyPaths(pattern, candidates, maxResults);
  const budgetHit = Boolean(walked.timedOut || walked.dirsTruncated);
  if (matches.length === 0) {
    if (budgetHit) {
      return appendSearchVerdict(
        "(no files matched before scan budget reached — narrow 'path')",
        formatSearchVerdict({
          matchCount: 0,
          maxResults,
          timedOut: true,
          skippedErrors: walked.permissionDeniedCount,
        }),
      );
    }
    if (walked.truncated) {
      return appendSearchVerdict(
        "(no files matched in first 8000 scanned files; narrow 'path' or 'fileType')",
        formatSearchVerdict({
          matchCount: 0,
          maxResults,
          hitCap: true,
          skippedErrors: walked.permissionDeniedCount,
        }),
      );
    }
    return appendSearchVerdict(
      "(no files matched)",
      formatSearchVerdict({
        matchCount: 0,
        maxResults,
        skippedErrors: walked.permissionDeniedCount,
      }),
    );
  }
  const body = matches.map((match) => match.path).join("\n");
  const budgetNote = budgetHit ? "; scan budget reached — narrow 'path'" : "";
  const alreadyNotedTruncation = Boolean(walked.truncated || totalMatched > maxResults);
  const footer = alreadyNotedTruncation
    ? `\n... [truncated; showing ${matches.length} files${budgetNote}]`
    : "";
  const verdict = formatSearchVerdict({
    matchCount: matches.length,
    maxResults,
    hitCap: alreadyNotedTruncation,
    alreadyNotedTruncation,
  });
  return appendSearchVerdict(body + footer, verdict);
}

const SHORTLOG_VALUE_FLAGS = new Set([
  "--group",
  "--format",
  "--since",
  "--after",
  "--until",
  "--before",
  "--author",
  "--committer",
  "--grep",
  "--max-count",
  "--skip",
]);

const SHORTLOG_REV_SELECTOR_FLAGS = new Set([
  "--all",
  "--branches",
  "--tags",
  "--remotes",
  "--glob",
  "--stdin",
]);

export function hardenGitExecArgs(validatedArgs: string[]): string[] {
  // validatedArgs is ["--no-pager", subcmd, ...rest]
  const subcmd = validatedArgs[1];
  const rest = validatedArgs.slice(2);
  let subArgs = rest;

  if (subcmd === "diff" || subcmd === "log" || subcmd === "show" || subcmd === "rev-list") {
    subArgs = ["--no-ext-diff", "--no-textconv", ...rest];
  } else if (subcmd === "blame" || subcmd === "grep") {
    subArgs = ["--no-textconv", ...rest];
  } else if (subcmd === "remote") {
    const remoteSubIdx = rest.findIndex((a) => !a.startsWith("-"));
    if (remoteSubIdx !== -1 && rest[remoteSubIdx] === "show" && !rest.includes("-n")) {
      subArgs = [...rest.slice(0, remoteSubIdx + 1), "-n", ...rest.slice(remoteSubIdx + 1)];
    }
  } else if (subcmd === "shortlog") {
    // With stdin ignored (/dev/null), `git shortlog` without a revision reads empty stdin
    // unless HEAD (or an explicit rev/selector) is provided.
    let hasRev = false;
    let expectVal = false;
    let dashDashIdx = -1;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (expectVal) {
        expectVal = false;
        continue;
      }
      if (a === "--") {
        dashDashIdx = i;
        break;
      }
      if (a.startsWith("-")) {
        const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
        if (SHORTLOG_REV_SELECTOR_FLAGS.has(flagName)) {
          hasRev = true;
        } else if (!a.includes("=") && SHORTLOG_VALUE_FLAGS.has(flagName)) {
          expectVal = true;
        }
        continue;
      }
      hasRev = true;
    }
    if (!hasRev) {
      subArgs =
        dashDashIdx === -1
          ? [...rest, "HEAD"]
          : [...rest.slice(0, dashDashIdx), "HEAD", ...rest.slice(dashDashIdx)];
    }
    subArgs = ["--no-ext-diff", "--no-textconv", ...subArgs];
  }

  return [
    "--no-optional-locks",
    "-c",
    "core.alternateRefsCommand=",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.quotePath=false",
    "-c",
    "diff.external=",
    "-c",
    "gpg.program=false",
    "-c",
    "gpg.openpgp.program=false",
    "-c",
    "gpg.ssh.program=false",
    "-c",
    "gpg.x509.program=false",
    "-c",
    "grep.fallbackToNoIndex=false",
    "--no-pager",
    ...(subcmd ? [subcmd, ...subArgs] : subArgs),
  ];
}

async function runGitQuery(
  query: SearchQuery,
  searchRoot: string,
  budget: QueryBudgetContext,
): Promise<string> {
  const gitArgs = validateReadonlyGitArgs(query.pattern);
  const execArgs = hardenGitExecArgs(gitArgs);
  const remainingMs = getRemainingMs(budget.callDeadline);
  if (remainingMs <= 0) {
    throw new Error("git query timed out");
  }
  const res = await execBinaryAsync("git", execArgs, {
    cwd: searchRoot,
    timeoutMs: Math.max(250, Math.min(10_000, remainingMs)),
    maxOutputBytes: 512 * 1024,
    env: withNonInteractiveGitEnv(),
  });

  if (res.error) {
    throw new Error(`git execution error: ${res.error}`);
  }
  if (res.timedOut) {
    throw new Error("git query timed out");
  }
  if (res.exitCode !== 0) {
    if (
      gitArgs[1] === "grep" &&
      res.exitCode === 1 &&
      !res.stderr.trim() &&
      !res.stdout.trim()
    ) {
      return "(no matches)";
    }
    const msg = (res.stderr || res.stdout).trim();
    throw new Error(msg || `git exited with code ${res.exitCode}`);
  }

  const out = res.stdout.trimEnd();
  return out || "(empty output)";
}

const MAX_SEARCH_LINE_CHARS = 240;

function formatLineSnippet(line: SearchLine, maxChars = MAX_SEARCH_LINE_CHARS): string {
  if (!line.isMatch || line.matchStart === undefined) {
    return truncateLineCentered(line.text, maxChars);
  }
  const matchLength =
    line.matchEnd !== undefined && line.matchEnd > line.matchStart
      ? line.matchEnd - line.matchStart
      : 0;
  return truncateLineCentered(line.text, maxChars, line.matchStart, matchLength);
}

function formatRenderedLine(l: SearchLine): string {
  const sep = l.isMatch ? ":" : "-";
  const hint = l.isMatch && l.symbolHint ? ` ${l.symbolHint}` : "";
  return `  ${l.lineNumber}${sep} ${formatLineSnippet(l)}${hint}`;
}

function formatFileMatches(
  files: FileMatches[],
  totalMatches: number,
  truncated: boolean,
): string {
  if (files.length === 0) {
    return "(no matches)";
  }
  const blocks: string[] = [];
  for (const fm of files) {
    const lines = fm.lines.map(formatRenderedLine);
    blocks.push(`${formatMatchedFileHeader(fm)}\n${lines.join("\n")}`);
  }
  const footer = truncated ? `\n... [truncated at ${totalMatches} matches]` : "";
  return `${blocks.join("\n")}${footer}`;
}

function formatAutoCompactedSection(params: {
  header: string;
  files: FileMatches[];
  totalMatches: number;
  pattern: string;
  caseSensitive: boolean;
  permNote: string;
  charBudget: number;
  byteBudget: number;
}): string | null {
  const {
    header,
    files,
    totalMatches,
    pattern,
    caseSensitive,
    permNote,
    charBudget,
    byteBudget,
  } = params;
  if (files.length === 0) return null;

  const fileHitCounts = files.map((fm) => ({
    fm,
    hits: fm.lines.reduce((acc, l) => acc + (l.isMatch ? 1 : 0), 0),
    isSource: !isTestFilePath(fm.file) && !isDocFilePath(fm.file),
  }));
  const effectiveMatches = fileHitCounts.reduce((acc, item) => acc + item.hits, 0);
  const actualTotalMatches = Math.max(totalMatches, effectiveMatches);

  const sourceEntries = fileHitCounts.filter((item) => item.isSource && item.hits > 0);
  const previewPool =
    sourceEntries.length > 0
      ? sourceEntries
      : fileHitCounts.filter((item) => item.hits > 0);

  const classify = isBareIdentifier(pattern)
    ? createSymbolClassifier(pattern, caseSensitive)
    : null;
  const bucketRank = (bucket: string): number =>
    bucket === "definitions"
      ? 0
      : bucket === "exports/imports"
        ? 1
        : bucket === "usages"
          ? 2
          : 3;

  interface RankedHit {
    fm: FileMatches;
    line: SearchLine;
    tier: number;
    seq: number;
  }
  const candidates: RankedHit[] = [];
  let seq = 0;
  for (const entry of previewPool) {
    for (const line of entry.fm.lines) {
      if (!line.isMatch) continue;
      const tier = classify ? bucketRank(classify(entry.fm.file, line.text)) : 0;
      candidates.push({ fm: entry.fm, line, tier, seq: seq++ });
    }
  }

  // Pick up to AUTO_COMPACT_TOP_HITS hits: higher-priority tiers first, spreading across distinct files within each tier
  const picked: RankedHit[] = [];
  const pickedSeq = new Set<number>();
  const tiers = [...new Set(candidates.map((c) => c.tier))].sort((a, b) => a - b);
  for (const tier of tiers) {
    if (picked.length >= AUTO_COMPACT_TOP_HITS) break;
    const inTier = candidates.filter((c) => c.tier === tier);
    const seenFiles = new Set<string>();
    for (const cand of inTier) {
      if (picked.length >= AUTO_COMPACT_TOP_HITS) break;
      if (seenFiles.has(cand.fm.file)) continue;
      seenFiles.add(cand.fm.file);
      picked.push(cand);
      pickedSeq.add(cand.seq);
    }
    for (const cand of inTier) {
      if (picked.length >= AUTO_COMPACT_TOP_HITS) break;
      if (pickedSeq.has(cand.seq)) continue;
      picked.push(cand);
      pickedSeq.add(cand.seq);
    }
  }

  // Build compact per-file hit-count list (source files first, then higher hit counts)
  const orderedFiles = [...fileHitCounts].sort((a, b) => {
    if (a.isSource !== b.isSource) return a.isSource ? -1 : 1;
    if (a.hits !== b.hits) return b.hits - a.hits;
    return a.fm.file < b.fm.file ? -1 : a.fm.file > b.fm.file ? 1 : 0;
  });
  const fileItems = orderedFiles.map((item) => `${item.fm.file} (${item.hits})`);

  const noteLine = `\n[auto-compacted: ${files.length} files / ${actualTotalMatches} hits; pass outputMode:"content" or narrow path/glob for full lines]`;
  const bounded = Number.isFinite(charBudget) || Number.isFinite(byteBudget);
  const fits = (s: string): boolean =>
    !bounded || (s.length <= charBudget && Buffer.byteLength(s, "utf8") <= byteBudget);

  const footerWithPerm = `${noteLine}${permNote}`;
  const fullFooter = fits(`${header}${footerWithPerm}`) ? footerWithPerm : noteLine;
  const footerCost = measureCost(fullFooter);
  const headerCost = measureCost(header);
  if (
    bounded &&
    (headerCost.chars + footerCost.chars > charBudget ||
      headerCost.bytes + footerCost.bytes > byteBudget)
  ) {
    return null;
  }

  const minFilesSummary =
    fileItems.length > 1
      ? `\nFiles: ${fileItems[0]}, +${fileItems.length - 1} more`
      : `\nFiles: ${fileItems[0] ?? ""}`;
  const minFilesCost = measureCost(minFilesSummary);
  const reserveFiles =
    !bounded ||
    (headerCost.chars + footerCost.chars + minFilesCost.chars + 40 <= charBudget &&
      headerCost.bytes + footerCost.bytes + minFilesCost.bytes + 40 <= byteBudget);
  const filesReserveChars = reserveFiles ? minFilesCost.chars : 0;
  const filesReserveBytes = reserveFiles ? minFilesCost.bytes : 0;

  const hitParts: string[] = [header];
  let usedChars = headerCost.chars;
  let usedBytes = headerCost.bytes;
  let shownHits = 0;
  let lastHeader = "";

  for (const cand of picked) {
    const fileHeader = formatMatchedFileHeader(cand.fm);
    const needFileHeader = fileHeader !== lastHeader;
    const hdrChunk = needFileHeader ? `\n${fileHeader}` : "";
    const lineChunk = `\n${formatRenderedLine(cand.line)}`;
    const addChars = hdrChunk.length + lineChunk.length;
    const addBytes = Buffer.byteLength(hdrChunk, "utf8") + Buffer.byteLength(lineChunk, "utf8");
    if (
      !bounded ||
      (usedChars + addChars + filesReserveChars + footerCost.chars <= charBudget &&
        usedBytes + addBytes + filesReserveBytes + footerCost.bytes <= byteBudget)
    ) {
      if (hdrChunk) hitParts.push(hdrChunk);
      hitParts.push(lineChunk);
      usedChars += addChars;
      usedBytes += addBytes;
      shownHits += 1;
      lastHeader = fileHeader;
    } else if (shownHits === 0) {
      const hdrBytes = Buffer.byteLength(hdrChunk, "utf8");
      const availLineChars =
        charBudget - usedChars - hdrChunk.length - filesReserveChars - footerCost.chars - 1;
      const availLineBytes =
        byteBudget - usedBytes - hdrBytes - filesReserveBytes - footerCost.bytes - 1;
      const shrunk = fitShrunkMatchLine(cand.line, availLineChars, availLineBytes);
      if (shrunk) {
        const sChunk = `\n${shrunk}`;
        if (hdrChunk) hitParts.push(hdrChunk);
        hitParts.push(sChunk);
        usedChars += hdrChunk.length + sChunk.length;
        usedBytes += hdrBytes + Buffer.byteLength(sChunk, "utf8");
        shownHits += 1;
        lastHeader = fileHeader;
      }
      break;
    } else {
      break;
    }
  }

  const hitsText = hitParts.join("");
  const remChars = bounded ? charBudget - usedChars - footerCost.chars : Infinity;
  const remBytes = bounded ? byteBudget - usedBytes - footerCost.bytes : Infinity;

  let filesLine = "";
  const fullFilesLine = `\nFiles: ${fileItems.join(", ")}`;
  if (
    !bounded ||
    (fullFilesLine.length <= remChars && Buffer.byteLength(fullFilesLine, "utf8") <= remBytes)
  ) {
    filesLine = fullFilesLine;
  } else {
    const named: string[] = [];
    let bestLine = "";
    for (let i = 0; i < fileItems.length; i++) {
      const item = fileItems[i]!;
      const leftAfter = fileItems.length - (i + 1);
      const list = named.length === 0 ? item : `${named.join(", ")}, ${item}`;
      const suffix = leftAfter > 0 ? `, +${leftAfter} more` : "";
      const candidate = `\nFiles: ${list}${suffix}`;
      if (
        candidate.length <= remChars &&
        Buffer.byteLength(candidate, "utf8") <= remBytes
      ) {
        named.push(item);
        bestLine = candidate;
      } else {
        break;
      }
    }
    filesLine = bestLine;
  }

  const out = `${hitsText}${filesLine}${fullFooter}`;
  return fits(out) ? out : null;
}

interface TextCost {
  chars: number;
  bytes: number;
}

function measureCost(text: string): TextCost {
  return { chars: text.length, bytes: Buffer.byteLength(text, "utf8") };
}

interface BudgetedLineEntry {
  lineNumber: number;
  isMatch: boolean;
  formatted: string;
  cost: TextCost;
}

interface BudgetedFileState {
  file: string;
  rawFile: string;
  headerCost: TextCost;
  matchEntries: BudgetedLineEntry[];
  contextEntries: BudgetedLineEntry[];
  firstMatchLine: SearchLine;
  shownMatches: number;
  selectedContexts: BudgetedLineEntry[];
  selectedLineNums: Set<number>;
}

function fileOmissionMarker(omitted: number): string {
  if (omitted <= 0) return "";
  return `\n  ... (+${omitted} more ${omitted === 1 ? "match" : "matches"})`;
}

function buildTruncatedNotice(
  shownMatches: number,
  totalMatches: number,
  shownFiles: number,
  totalFiles: number,
  maxResultsTruncated: boolean,
  omittedContextOnly: boolean,
): string {
  const totalLabel = maxResultsTruncated ? `${totalMatches}+` : `${totalMatches}`;
  const filesLabel =
    shownFiles < totalFiles
      ? `across ${shownFiles} of ${totalFiles} files`
      : totalFiles === 1
        ? "in 1 file"
        : `across ${totalFiles} files`;
  if (omittedContextOnly) {
    return `\n... [truncated: showed all ${shownMatches} ${shownMatches === 1 ? "match" : "matches"} ${filesLabel}; omitted context lines${maxResultsTruncated ? `; capped at ${totalMatches} ${totalMatches === 1 ? "match" : "matches"}` : ""}]`;
  }
  return `\n... [truncated: showed ${shownMatches} of ${totalLabel} matches ${filesLabel}]`;
}

function fitShrunkMatchLine(
  line: SearchLine,
  maxChars: number,
  maxBytes: number,
): string | null {
  const prefix = `  ${line.lineNumber}: `;
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const availChars = maxChars - prefix.length;
  const availBytes = maxBytes - prefixBytes;
  if (availChars < 24 || availBytes < 24) return null;

  let winBudget = Math.min(
    MAX_SEARCH_LINE_CHARS,
    Math.max(16, Math.min(availChars, availBytes) - 6),
  );
  for (let attempt = 0; attempt < 6; attempt++) {
    const snippet = formatLineSnippet(line, winBudget);
    const full = `${prefix}${snippet}`;
    const fullBytes = Buffer.byteLength(full, "utf8");
    if (full.length <= maxChars && fullBytes <= maxBytes) {
      return full;
    }
    const ratio = Math.min(
      availChars / Math.max(1, snippet.length),
      availBytes / Math.max(1, fullBytes - prefixBytes),
    );
    const nextWin = Math.floor(Math.min(winBudget, snippet.length) * ratio) - 4;
    if (nextWin < 16 || nextWin >= winBudget) break;
    winBudget = nextWin;
  }
  return null;
}

function formatBudgetedContentSection(params: {
  header: string;
  files: FileMatches[];
  totalMatches: number;
  maxResultsTruncated: boolean;
  contextLines: number;
  charBudget: number;
  byteBudget: number;
  discoveryNote?: string;
  shortDiscoveryNote?: string;
  facetLines?: { facetsLine: string; areasLine?: string; nextLine?: string };
}): string | null {
  const {
    header: rawHeader,
    files,
    totalMatches,
    maxResultsTruncated,
    contextLines,
    charBudget,
    byteBudget,
    discoveryNote,
    shortDiscoveryNote,
    facetLines,
  } = params;

  let header = rawHeader;
  // Never emit relaxed discovery matches without retaining a provenance tag.
  if (discoveryNote) {
    const withFullDisc = `${header}\n${discoveryNote}`;
    const c = measureCost(withFullDisc);
    if (charBudget > c.chars + 48 && byteBudget > c.bytes + 48) {
      header = withFullDisc;
    } else {
      const fallbackTag = shortDiscoveryNote ?? "... [discovery: relaxed]";
      const withShortDisc = `${header}\n${fallbackTag}`;
      const sc = measureCost(withShortDisc);
      if (charBudget > sc.chars + 40 && byteBudget > sc.bytes + 40) {
        header = withShortDisc;
      } else {
        return null;
      }
    }
  }
  if (facetLines) {
    const curCost = measureCost(header);
    const reserveChars = Math.max(260, Math.floor(charBudget * 0.55));
    const reserveBytes = Math.max(260, Math.floor(byteBudget * 0.55));
    const availC = charBudget - curCost.chars - 1 - reserveChars;
    const availB = byteBudget - curCost.bytes - 1 - reserveBytes;
    const block = availC > 0 && availB > 0 ? fitFacetBlock(facetLines, availC, availB) : "";
    if (block) {
      header = `${header}\n${block}`;
    }
  }

  const headerCost = measureCost(header);
  if (charBudget <= headerCost.chars + 40 || byteBudget <= headerCost.bytes + 40) {
    return null;
  }

  const states: BudgetedFileState[] = [];
  let totalContextCount = 0;
  for (const fm of files) {
    const matchEntries: BudgetedLineEntry[] = [];
    const contextEntries: BudgetedLineEntry[] = [];
    let firstMatchLine: SearchLine | undefined;
    for (const l of fm.lines) {
      const formatted = formatRenderedLine(l);
      const entry: BudgetedLineEntry = {
        lineNumber: l.lineNumber,
        isMatch: l.isMatch,
        formatted,
        cost: {
          chars: 1 + formatted.length,
          bytes: 1 + Buffer.byteLength(formatted, "utf8"),
        },
      };
      if (l.isMatch) {
        if (!firstMatchLine) firstMatchLine = l;
        matchEntries.push(entry);
      } else {
        contextEntries.push(entry);
        totalContextCount += 1;
      }
    }
    if (matchEntries.length === 0 || !firstMatchLine) continue;
    const displayFile = formatMatchedFileHeader(fm);
    states.push({
      file: displayFile,
      rawFile: fm.file,
      headerCost: {
        chars: 1 + displayFile.length,
        bytes: 1 + Buffer.byteLength(displayFile, "utf8"),
      },
      matchEntries,
      contextEntries,
      firstMatchLine,
      shownMatches: 0,
      selectedContexts: [],
      selectedLineNums: new Set<number>(),
    });
  }

  if (states.length === 0) return null;

  const totalFiles = states.length;
  const effectiveTotalMatches = states.reduce((acc, s) => acc + s.matchEntries.length, 0);
  const actualTotalMatches = Math.max(totalMatches, effectiveTotalMatches);

  let usedChars = headerCost.chars;
  let usedBytes = headerCost.bytes;
  let shownMatches = 0;
  let shownContexts = 0;
  let shownFiles = 0;

  // Phase 1: File coverage first — ensure as many matched files as fit get header + first real match line
  let allFilesFirstChars = headerCost.chars;
  let allFilesFirstBytes = headerCost.bytes;
  for (const st of states) {
    const first = st.matchEntries[0]!;
    const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
    allFilesFirstChars += st.headerCost.chars + first.cost.chars + markerCost.chars;
    allFilesFirstBytes += st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
  }
  const allShownInitialNotice = measureCost(
    buildTruncatedNotice(
      totalFiles,
      actualTotalMatches,
      totalFiles,
      totalFiles,
      maxResultsTruncated,
      totalFiles === actualTotalMatches,
    ),
  );

  if (
    allFilesFirstChars + allShownInitialNotice.chars <= charBudget &&
    allFilesFirstBytes + allShownInitialNotice.bytes <= byteBudget
  ) {
    for (const st of states) {
      const first = st.matchEntries[0]!;
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      st.shownMatches = 1;
      st.selectedLineNums.add(first.lineNumber);
      usedChars += st.headerCost.chars + first.cost.chars + markerCost.chars;
      usedBytes += st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
      shownMatches += 1;
      shownFiles += 1;
    }
  } else {
    const stdTruncNotice = measureCost(
      buildTruncatedNotice(
        actualTotalMatches,
        actualTotalMatches,
        totalFiles,
        totalFiles,
        maxResultsTruncated,
        false,
      ),
    );
    const ctxTruncNotice =
      totalContextCount > 0
        ? measureCost(
            buildTruncatedNotice(
              actualTotalMatches,
              actualTotalMatches,
              totalFiles,
              totalFiles,
              maxResultsTruncated,
              true,
            ),
          )
        : stdTruncNotice;
    const worstTruncNotice = {
      chars: Math.max(stdTruncNotice.chars, ctxTruncNotice.chars),
      bytes: Math.max(stdTruncNotice.bytes, ctxTruncNotice.bytes),
    };
    const minOmittedNotice =
      totalFiles > 1
        ? measureCost(
            `\n... [+${totalFiles} more files; use outputMode: "files_with_matches"]`,
          )
        : { chars: 0, bytes: 0 };
    const bodyChars = Math.max(0, charBudget - headerCost.chars - worstTruncNotice.chars);
    const bodyBytes = Math.max(0, byteBudget - headerCost.bytes - worstTruncNotice.bytes);
    const targetOmittedChars =
      totalFiles > 1
        ? Math.max(minOmittedNotice.chars, Math.min(220, Math.floor(bodyChars * 0.25)))
        : 0;
    const targetOmittedBytes =
      totalFiles > 1
        ? Math.max(minOmittedNotice.bytes, Math.min(220, Math.floor(bodyBytes * 0.25)))
        : 0;

    const tryAddFirstMatch = (
      st: BudgetedFileState,
      reserveChars: number,
      reserveBytes: number,
    ): boolean => {
      const first = st.matchEntries[0]!;
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      const addChars = st.headerCost.chars + first.cost.chars + markerCost.chars;
      const addBytes = st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
      if (
        usedChars + addChars + worstTruncNotice.chars + reserveChars <= charBudget &&
        usedBytes + addBytes + worstTruncNotice.bytes + reserveBytes <= byteBudget
      ) {
        st.shownMatches = 1;
        st.selectedLineNums.add(first.lineNumber);
        usedChars += addChars;
        usedBytes += addBytes;
        shownMatches += 1;
        shownFiles += 1;
        return true;
      }
      return false;
    };

    for (const st of states) {
      if (tryAddFirstMatch(st, targetOmittedChars, targetOmittedBytes)) {
        continue;
      }
      if (shownFiles === 0) {
        if (tryAddFirstMatch(st, minOmittedNotice.chars, minOmittedNotice.bytes)) {
          break;
        }
        const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
        const availLineChars =
          charBudget -
          usedChars -
          st.headerCost.chars -
          markerCost.chars -
          worstTruncNotice.chars -
          minOmittedNotice.chars -
          1;
        const availLineBytes =
          byteBudget -
          usedBytes -
          st.headerCost.bytes -
          markerCost.bytes -
          worstTruncNotice.bytes -
          minOmittedNotice.bytes -
          1;
        const shrunk = fitShrunkMatchLine(st.firstMatchLine, availLineChars, availLineBytes);
        if (shrunk) {
          const shrunkCost: TextCost = {
            chars: 1 + shrunk.length,
            bytes: 1 + Buffer.byteLength(shrunk, "utf8"),
          };
          st.matchEntries[0] = {
            ...st.matchEntries[0]!,
            formatted: shrunk,
            cost: shrunkCost,
          };
          st.shownMatches = 1;
          st.selectedLineNums.add(st.matchEntries[0]!.lineNumber);
          usedChars += st.headerCost.chars + shrunkCost.chars + markerCost.chars;
          usedBytes += st.headerCost.bytes + shrunkCost.bytes + markerCost.bytes;
          shownMatches += 1;
          shownFiles += 1;
        }
      }
      break;
    }

    if (shownFiles === 0) {
      const minimalTruncNotice = measureCost("\n... [truncated]");
      const canOmitNoticeForSingleExactMatch =
        totalFiles === 1 &&
        states[0]!.matchEntries.length === 1 &&
        !maxResultsTruncated &&
        totalContextCount > 0;
      const fallbackReserves: TextCost[] = [];
      if (
        stdTruncNotice.chars < worstTruncNotice.chars ||
        stdTruncNotice.bytes < worstTruncNotice.bytes
      ) {
        fallbackReserves.push(stdTruncNotice);
      }
      if (
        minimalTruncNotice.chars < stdTruncNotice.chars ||
        minimalTruncNotice.bytes < stdTruncNotice.bytes
      ) {
        fallbackReserves.push(minimalTruncNotice);
      }
      if (canOmitNoticeForSingleExactMatch) {
        fallbackReserves.push({ chars: 0, bytes: 0 });
      }
      const st = states[0]!;
      const first = st.matchEntries[0]!;
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      const omitReserves: TextCost[] =
        totalFiles > 1
          ? [minOmittedNotice, { chars: 0, bytes: 0 }]
          : [{ chars: 0, bytes: 0 }];

      outer: for (const truncRes of fallbackReserves) {
        for (const omitRes of omitReserves) {
          const addChars = st.headerCost.chars + first.cost.chars + markerCost.chars;
          const addBytes = st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
          if (
            usedChars + addChars + truncRes.chars + omitRes.chars <= charBudget &&
            usedBytes + addBytes + truncRes.bytes + omitRes.bytes <= byteBudget
          ) {
            st.shownMatches = 1;
            st.selectedLineNums.add(first.lineNumber);
            usedChars += addChars;
            usedBytes += addBytes;
            shownMatches += 1;
            shownFiles += 1;
            break outer;
          }
          const availLineChars =
            charBudget -
            usedChars -
            st.headerCost.chars -
            markerCost.chars -
            truncRes.chars -
            omitRes.chars -
            1;
          const availLineBytes =
            byteBudget -
            usedBytes -
            st.headerCost.bytes -
            markerCost.bytes -
            truncRes.bytes -
            omitRes.bytes -
            1;
          const shrunk = fitShrunkMatchLine(
            st.firstMatchLine,
            availLineChars,
            availLineBytes,
          );
          if (shrunk) {
            const shrunkCost: TextCost = {
              chars: 1 + shrunk.length,
              bytes: 1 + Buffer.byteLength(shrunk, "utf8"),
            };
            st.matchEntries[0] = {
              ...st.matchEntries[0]!,
              formatted: shrunk,
              cost: shrunkCost,
            };
            st.shownMatches = 1;
            st.selectedLineNums.add(st.matchEntries[0]!.lineNumber);
            usedChars += st.headerCost.chars + shrunkCost.chars + markerCost.chars;
            usedBytes += st.headerCost.bytes + shrunkCost.bytes + markerCost.bytes;
            shownMatches += 1;
            shownFiles += 1;
            break outer;
          }
        }
      }
    }

    if (shownFiles === 0) {
      return null;
    }
  }

  // Phase 2: Fair expansion when all matched files are covered (additional match lines first, then adjacent context)
  if (shownFiles === totalFiles) {
    const matchExhausted = new Array<boolean>(totalFiles).fill(false);
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let f = 0; f < totalFiles; f++) {
        if (matchExhausted[f]) continue;
        const st = states[f]!;
        if (st.shownMatches >= st.matchEntries.length) {
          matchExhausted[f] = true;
          continue;
        }
        const entry = st.matchEntries[st.shownMatches]!;
        const prevMarkerCost = measureCost(
          fileOmissionMarker(st.matchEntries.length - st.shownMatches),
        );
        const nextMarkerCost = measureCost(
          fileOmissionMarker(st.matchEntries.length - (st.shownMatches + 1)),
        );
        const deltaChars = entry.cost.chars + nextMarkerCost.chars - prevMarkerCost.chars;
        const deltaBytes = entry.cost.bytes + nextMarkerCost.bytes - prevMarkerCost.bytes;
        const nextShownMatches = shownMatches + 1;
        const nextNoticeCost = measureCost(
          buildTruncatedNotice(
            nextShownMatches,
            actualTotalMatches,
            shownFiles,
            totalFiles,
            maxResultsTruncated,
            nextShownMatches === actualTotalMatches,
          ),
        );
        if (
          usedChars + deltaChars + nextNoticeCost.chars <= charBudget &&
          usedBytes + deltaBytes + nextNoticeCost.bytes <= byteBudget
        ) {
          st.shownMatches += 1;
          st.selectedLineNums.add(entry.lineNumber);
          usedChars += deltaChars;
          usedBytes += deltaBytes;
          shownMatches = nextShownMatches;
          progressed = true;
        } else {
          matchExhausted[f] = true;
        }
      }
    }

    if (contextLines > 0 && totalContextCount > 0) {
      const eligibleByFile: BudgetedLineEntry[][] = states.map((st) => {
        if (st.contextEntries.length === 0) return [];
        const renderedMatches = st.matchEntries.slice(0, st.shownMatches).map((m) => m.lineNumber);
        const unrenderedSet = new Set(
          st.matchEntries.slice(st.shownMatches).map((m) => m.lineNumber),
        );
        const eligible: Array<{ entry: BudgetedLineEntry; dist: number }> = [];
        for (const ctx of st.contextEntries) {
          let bestDist = Number.POSITIVE_INFINITY;
          for (const mLn of renderedMatches) {
            const dist = Math.abs(ctx.lineNumber - mLn);
            if (dist > contextLines || dist >= bestDist) continue;
            const lo = Math.min(ctx.lineNumber, mLn);
            const hi = Math.max(ctx.lineNumber, mLn);
            let blocked = false;
            for (let ln = lo + 1; ln < hi; ln++) {
              if (unrenderedSet.has(ln)) {
                blocked = true;
                break;
              }
            }
            if (!blocked) {
              bestDist = dist;
            }
          }
          if (bestDist <= contextLines) {
            eligible.push({ entry: ctx, dist: bestDist });
          }
        }
        eligible.sort((a, b) => a.dist - b.dist || a.entry.lineNumber - b.entry.lineNumber);
        return eligible.map((e) => e.entry);
      });

      const noticeCost = measureCost(
        buildTruncatedNotice(
          shownMatches,
          actualTotalMatches,
          shownFiles,
          totalFiles,
          maxResultsTruncated,
          shownMatches === actualTotalMatches,
        ),
      );
      const pickedCtxIdx = states.map(() => new Set<number>());
      let ctxProgressed = true;
      while (ctxProgressed) {
        ctxProgressed = false;
        for (let f = 0; f < totalFiles; f++) {
          const candidates = eligibleByFile[f]!;
          if (candidates.length === 0) continue;
          const st = states[f]!;
          const picked = pickedCtxIdx[f]!;
          for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
            if (picked.has(cIdx)) continue;
            const ctx = candidates[cIdx]!;
            if (
              !st.selectedLineNums.has(ctx.lineNumber - 1) &&
              !st.selectedLineNums.has(ctx.lineNumber + 1)
            ) {
              continue;
            }
            if (
              usedChars + ctx.cost.chars + noticeCost.chars <= charBudget &&
              usedBytes + ctx.cost.bytes + noticeCost.bytes <= byteBudget
            ) {
              picked.add(cIdx);
              st.selectedContexts.push(ctx);
              st.selectedLineNums.add(ctx.lineNumber);
              usedChars += ctx.cost.chars;
              usedBytes += ctx.cost.bytes;
              shownContexts += 1;
              ctxProgressed = true;
              break;
            }
          }
        }
      }
    }
  }

  // Phase 3: Render chosen lines, per-file omission markers, remaining-files summary, and truncated notice
  const parts: string[] = [header];
  for (let f = 0; f < shownFiles; f++) {
    const st = states[f]!;
    parts.push(`\n${st.file}`);
    const chosenLines =
      st.selectedContexts.length > 0
        ? [
            ...st.matchEntries.slice(0, st.shownMatches),
            ...st.selectedContexts,
          ].sort((a, b) => a.lineNumber - b.lineNumber)
        : st.matchEntries.slice(0, st.shownMatches);
    for (const line of chosenLines) {
      parts.push(`\n${line.formatted}`);
    }
    const omittedInFile = st.matchEntries.length - st.shownMatches;
    if (omittedInFile > 0) {
      parts.push(fileOmissionMarker(omittedInFile));
    }
  }

  const omittedContextOnly =
    shownFiles === totalFiles &&
    shownMatches === actualTotalMatches &&
    shownContexts < totalContextCount;
  const truncLine =
    shownFiles < totalFiles ||
    shownMatches < actualTotalMatches ||
    shownContexts < totalContextCount
      ? buildTruncatedNotice(
          shownMatches,
          actualTotalMatches,
          shownFiles,
          totalFiles,
          maxResultsTruncated,
          omittedContextOnly,
        )
      : maxResultsTruncated
        ? `\n... [truncated at ${totalMatches} matches]`
        : "";

  let omittedFilesLine = "";
  if (shownFiles < totalFiles) {
    const bodySoFar = parts.join("");
    const truncCost = measureCost(truncLine);
    const remChars = charBudget - bodySoFar.length - truncCost.chars;
    const remBytes = byteBudget - Buffer.byteLength(bodySoFar, "utf8") - truncCost.bytes;
    const unshown = states.slice(shownFiles);

    const allItems = unshown.map((st) => `${st.rawFile} (${st.matchEntries.length})`);
    const allLine = `\n... [more files: ${allItems.join(", ")}]`;
    if (
      allLine.length <= remChars &&
      Buffer.byteLength(allLine, "utf8") <= remBytes
    ) {
      omittedFilesLine = allLine;
    } else {
      const named: string[] = [];
      let bestLine = "";
      for (let i = 0; i < unshown.length; i++) {
        const item = allItems[i]!;
        const leftAfter = unshown.length - (i + 1);
        const list = named.length === 0 ? item : `${named.join(", ")}, ${item}`;
        const suffix =
          leftAfter > 0
            ? `, +${leftAfter} more ${leftAfter === 1 ? "file" : "files"}; use outputMode: "files_with_matches"]`
            : "]";
        const candidate = `\n... [more files: ${list}${suffix}`;
        if (
          candidate.length <= remChars &&
          Buffer.byteLength(candidate, "utf8") <= remBytes
        ) {
          named.push(item);
          bestLine = candidate;
        } else {
          break;
        }
      }
      if (bestLine) {
        omittedFilesLine = bestLine;
      } else {
        const fallback = `\n... [+${unshown.length} more ${unshown.length === 1 ? "file" : "files"}; use outputMode: "files_with_matches"]`;
        const shortFallback = `\n... [+${unshown.length} more ${unshown.length === 1 ? "file" : "files"}]`;
        if (
          fallback.length <= remChars &&
          Buffer.byteLength(fallback, "utf8") <= remBytes
        ) {
          omittedFilesLine = fallback;
        } else if (
          shortFallback.length <= remChars &&
          Buffer.byteLength(shortFallback, "utf8") <= remBytes
        ) {
          omittedFilesLine = shortFallback;
        }
      }
    }
  }

  const bodyText = parts.join("");
  const fitsBudget = (candidate: string): boolean =>
    candidate.length <= charBudget &&
    Buffer.byteLength(candidate, "utf8") <= byteBudget;

  const result = `${bodyText}${omittedFilesLine}${truncLine}`;
  if (fitsBudget(result)) {
    return result;
  }
  if (omittedContextOnly) {
    const compactTrunc = buildTruncatedNotice(
      shownMatches,
      actualTotalMatches,
      shownFiles,
      totalFiles,
      maxResultsTruncated,
      false,
    );
    const compactResult = `${bodyText}${omittedFilesLine}${compactTrunc}`;
    if (fitsBudget(compactResult)) {
      return compactResult;
    }
  }
  if (truncLine) {
    const minimalTrunc = "\n... [truncated]";
    const withOmitted = `${bodyText}${omittedFilesLine}${minimalTrunc}`;
    if (fitsBudget(withOmitted)) {
      return withOmitted;
    }
    if (omittedFilesLine) {
      const withoutOmitted = `${bodyText}${minimalTrunc}`;
      if (fitsBudget(withoutOmitted)) {
        return withoutOmitted;
      }
    }
  }
  if (omittedContextOnly && !maxResultsTruncated && fitsBudget(bodyText)) {
    return bodyText;
  }
  return null;
}

interface ExecutedQuerySection {
  text: string;
  header: string;
  /** Optional version of `text` without optional facet lines so facets never evict real matches or trigger spills. */
  textWithoutFacets?: string;
  customFit?: (charBudget: number, byteBudget: number) => string | null;
  contentResult?: {
    files: FileMatches[];
    totalMatches: number;
    truncated: boolean;
    contextLines: number;
    outputModeOmitted: boolean;
    pattern: string;
    caseSensitive: boolean;
    permissionDenied?: boolean;
    budgetExceeded?: boolean;
    discoveryNote?: string;
    shortDiscoveryNote?: string;
    facetLines?: { facetsLine: string; areasLine?: string; nextLine?: string };
  };
}

function formatDedupLineRanges(lineNums: number[]): string {
  if (lineNums.length === 0) return "";
  const parts: string[] = [];
  let start = lineNums[0]!;
  let prev = start;
  for (let i = 1; i < lineNums.length; i++) {
    const cur = lineNums[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(start === prev ? `L${start}` : `L${start}-L${prev}`);
      start = cur;
      prev = cur;
    }
  }
  parts.push(start === prev ? `L${start}` : `L${start}-L${prev}`);
  return parts.join(", ");
}

function canonicalDedupFileKey(relFile: string): string {
  const posix = toPosixPath(relFile);
  return process.platform === "win32" ? posix.toLowerCase() : posix;
}

interface CrossQueryDedupResult {
  texts: string[];
  referencedSources: Set<number>[];
}

/**
 * Collapses duplicate line runs across multiple `content` queries in a single
 * `batch_search` call when an earlier allowed query already printed the exact
 * same `(file, lineNumber, formattedSnippet)` and the compact reference is
 * strictly shorter in both chars and UTF-8 bytes.
 */
function applyCrossQueryDedup(
  executed: ExecutedQuerySection[],
  allowedSources?: ReadonlySet<number>,
): CrossQueryDedupResult {
  const referencedSources = executed.map(() => new Set<number>());
  let contentQueryCount = 0;
  for (const ex of executed) {
    if (ex.contentResult && ex.contentResult.files.length > 0) contentQueryCount++;
  }
  if (contentQueryCount < 2) {
    return { texts: executed.map((e) => e.text), referencedSources };
  }

  const seenByFile = new Map<string, Map<number, { queryIndex: number; snippet: string }>>();
  const texts = new Array<string>(executed.length);

  for (let idx = 0; idx < executed.length; idx++) {
    const ex = executed[idx]!;
    const cr = ex.contentResult;
    if (!cr || cr.files.length === 0) {
      texts[idx] = ex.text;
      continue;
    }

    const canBeSource = allowedSources === undefined || allowedSources.has(idx);
    const fileBlocks: string[] = [];
    const newlyPrinted: Array<{ fileKey: string; lineNumber: number; snippet: string }> = [];
    let replacedAny = false;

    for (const fm of cr.files) {
      const fileKey = canonicalDedupFileKey(fm.file);
      const seenMap = seenByFile.get(fileKey);
      const renderedLines: string[] = [];

      let i = 0;
      while (i < fm.lines.length) {
        const line = fm.lines[i]!;
        const snippet = formatLineSnippet(line);
        const sep = line.isMatch ? ":" : "-";
        const formatted = `  ${line.lineNumber}${sep} ${snippet}`;
        const prev = seenMap?.get(line.lineNumber);

        if (prev && prev.snippet === snippet) {
          const srcIdx = prev.queryIndex;
          const runNums: number[] = [line.lineNumber];
          const runOriginal: string[] = [formatted];
          let j = i + 1;
          while (j < fm.lines.length) {
            const nextLine = fm.lines[j]!;
            const nextSnippet = formatLineSnippet(nextLine);
            const nextPrev = seenMap?.get(nextLine.lineNumber);
            if (nextPrev && nextPrev.queryIndex === srcIdx && nextPrev.snippet === nextSnippet) {
              runNums.push(nextLine.lineNumber);
              runOriginal.push(
                `  ${nextLine.lineNumber}${nextLine.isMatch ? ":" : "-"} ${nextSnippet}`,
              );
              j++;
            } else {
              break;
            }
          }

          const refLine = `  [same as Query ${srcIdx + 1}: ${formatDedupLineRanges(runNums)}]`;
          const origJoined = runOriginal.join("\n");
          if (
            refLine.length < origJoined.length &&
            Buffer.byteLength(refLine, "utf8") < Buffer.byteLength(origJoined, "utf8")
          ) {
            renderedLines.push(refLine);
            referencedSources[idx]!.add(srcIdx);
            replacedAny = true;
          } else {
            for (let k = 0; k < runOriginal.length; k++) {
              renderedLines.push(runOriginal[k]!);
              if (canBeSource) {
                const origLine = fm.lines[i + k]!;
                newlyPrinted.push({
                  fileKey,
                  lineNumber: origLine.lineNumber,
                  snippet: formatLineSnippet(origLine),
                });
              }
            }
          }
          i = j;
          continue;
        }

        renderedLines.push(formatted);
        if (canBeSource) {
          newlyPrinted.push({ fileKey, lineNumber: line.lineNumber, snippet });
        }
        i++;
      }

      fileBlocks.push(`${formatMatchedFileHeader(fm)}\n${renderedLines.join("\n")}`);
    }

    if (canBeSource) {
      for (const item of newlyPrinted) {
        let map = seenByFile.get(item.fileKey);
        if (!map) {
          map = new Map();
          seenByFile.set(item.fileKey, map);
        }
        if (!map.has(item.lineNumber)) {
          map.set(item.lineNumber, { queryIndex: idx, snippet: item.snippet });
        }
      }
    }

    if (!replacedAny) {
      texts[idx] = ex.text;
    } else {
      const discPrefix = cr.discoveryNote ? `${cr.discoveryNote}\n` : "";
      const truncFooter = cr.truncated ? `\n... [truncated at ${cr.totalMatches} matches]` : "";
      const budgetFooter = cr.budgetExceeded
        ? "\n... [scan budget reached — narrow 'path' or 'glob']"
        : "";
      const permNote = cr.permissionDenied ? PERMISSION_DENIED_WARNING : "";
      texts[idx] = `${ex.header}\n${discPrefix}${fileBlocks.join("\n")}${truncFooter}${budgetFooter}${permNote}`;
    }
  }

  return { texts, referencedSources };
}

function wrapCustomFitWithPermNote(
  customFit: ExecutedQuerySection["customFit"],
  permNote: string,
): ExecutedQuerySection["customFit"] {
  if (!customFit || !permNote) return customFit;
  const noteBytes = Buffer.byteLength(permNote, "utf8");
  return (charBudget, byteBudget) => {
    if (charBudget <= permNote.length || byteBudget <= noteBytes) {
      return customFit(charBudget, byteBudget);
    }
    const fitted = customFit(charBudget - permNote.length, byteBudget - noteBytes);
    return fitted !== null ? `${fitted}${permNote}` : null;
  };
}

async function executeSingleQuery(
  query: SearchQuery,
  index: number,
  baseCwd: string,
  useRg: boolean,
  budget: QueryBudgetContext,
): Promise<ExecutedQuerySection> {
  const pathStr = typeof query.path === "string" && query.path.trim() ? query.path.trim() : "";
  const cwdStr = typeof query.cwd === "string" && query.cwd.trim() ? query.cwd.trim() : "";
  const effectivePath = pathStr || cwdStr || undefined;
  const header = `## Query ${index + 1} [${query.type}] ${query.pattern}${effectivePath ? ` (in ${effectivePath})` : ""}`;
  try {
    if (!query.pattern || typeof query.pattern !== "string") {
      throw new Error(
        withValidationExample(
          "Query 'pattern' must be a non-empty string",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.path !== undefined && query.path !== null && typeof query.path !== "string") {
      throw new Error(
        withValidationExample(
          "Query 'path' must be a string path",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.cwd !== undefined && query.cwd !== null && typeof query.cwd !== "string") {
      throw new Error(
        withValidationExample(
          "Query 'cwd' must be a string path",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.multiline !== undefined && typeof query.multiline !== "boolean") {
      throw new Error(
        withValidationExample(
          "multiline must be a boolean",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.enclosing !== undefined && typeof query.enclosing !== "boolean") {
      throw new Error(
        withValidationExample(
          "enclosing must be a boolean",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.outputMode !== undefined && !["content", "files_with_matches", "count"].includes(query.outputMode)) {
      throw new Error(
        withValidationExample(
          "Invalid outputMode",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.sortBy !== undefined && !["path", "mtime"].includes(query.sortBy)) {
      throw new Error(
        withValidationExample(
          "Invalid sortBy",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    const searchRoot = effectivePath ? resolvePath(effectivePath, baseCwd) : baseCwd;
    let targetStat;
    try {
      targetStat = await fs.stat(searchRoot);
    } catch (err) {
      const hint = isEnoentError(err)
        ? await formatDidYouMeanSuffix(searchRoot, baseCwd, { allowDirs: true })
        : "";
      throw new Error(`Path does not exist: ${effectivePath || baseCwd}${hint}`);
    }

    if (query.type === "git") {
      const gitCwd = targetStat.isFile() ? path.dirname(searchRoot) : searchRoot;
      const out = await runGitQuery(query, gitCwd, budget);
      return { header, text: `${header}\n${out}` };
    }

    if (query.type === "glob") {
      const out = await runGlobQuery(query, searchRoot, baseCwd, targetStat.isFile(), budget);
      return { header, text: `${header}\n${out}` };
    }

    if (query.type === "fuzzy") {
      const out = await runFuzzyQuery(query, searchRoot, baseCwd, targetStat.isFile(), budget);
      return { header, text: `${header}\n${out}` };
    }

    const runContentSearch = async (
      q: SearchQuery,
      root: string,
      opts?: {
        budgetOverride?: QueryBudgetContext;
        tierOpts?: FileTierOptions;
        linearTokenRelax?: LinearTokenRelaxOptions;
      },
    ) => {
      const effectiveBudget = opts?.budgetOverride ?? budget;
      const effectiveTierOpts = opts?.tierOpts;
      const linearRelax = opts?.linearTokenRelax;
      if (useRg) {
        try {
          return await runTextOrRegexWithRg(
            q,
            root,
            baseCwd,
            effectiveBudget,
            undefined,
            effectiveTierOpts,
          );
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("rg spawn error:")) {
            return await runTextOrRegexWithNode(
              q,
              root,
              baseCwd,
              effectiveBudget,
              effectiveTierOpts,
              linearRelax,
            );
          } else if (
            err instanceof Error &&
            q.type === "regex" &&
            /unrecognized escape sequence/i.test(err.message)
          ) {
            // Older ripgrep (< 14.0) rejects harmless ASCII punctuation identity escapes (`\/`, `\:`, etc.).
            // Retry rg with context-aware sanitization first; only fall back to Node if rg still rejects
            // preserved safe identity escapes and the pattern has no genuinely invalid escapes (e.g. `\q`).
            const analysis = analyzeRgIdentityEscapes(q.pattern);
            if (analysis.sanitized !== q.pattern) {
              try {
                return await runTextOrRegexWithRg(
                  q,
                  root,
                  baseCwd,
                  effectiveBudget,
                  analysis.sanitized,
                  effectiveTierOpts,
                );
              } catch (retryErr) {
                if (retryErr instanceof Error && retryErr.message.startsWith("rg spawn error:")) {
                  return await runTextOrRegexWithNode(
                    q,
                    root,
                    baseCwd,
                    effectiveBudget,
                    effectiveTierOpts,
                    linearRelax,
                  );
                } else if (
                  retryErr instanceof Error &&
                  /unrecognized escape sequence/i.test(retryErr.message) &&
                  analysis.hasPreservedSafeIdentityEscape &&
                  !analysis.hasUnknownEscape
                ) {
                  return await runTextOrRegexWithNode(
                    { ...q, pattern: analysis.sanitized },
                    root,
                    baseCwd,
                    effectiveBudget,
                    effectiveTierOpts,
                    linearRelax,
                  );
                } else {
                  throw retryErr;
                }
              }
            } else if (
              analysis.hasPreservedSafeIdentityEscape &&
              !analysis.hasUnknownEscape
            ) {
              return await runTextOrRegexWithNode(
                q,
                root,
                baseCwd,
                effectiveBudget,
                effectiveTierOpts,
                linearRelax,
              );
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
      }
      return await runTextOrRegexWithNode(
        q,
        root,
        baseCwd,
        effectiveBudget,
        effectiveTierOpts,
        linearRelax,
      );
    };

    if (query.type === "related") {
      const related = await runRelatedQuery({
        header,
        pattern: query.pattern,
        baseCwd,
        searchRoot: targetStat.isDirectory() ? searchRoot : baseCwd,
        remainingMs: getRemainingMs(budget.callDeadline),
        searchText: async (needle, root, maxResults) => {
          const res = await runContentSearch(
            { type: "text", pattern: needle, maxResults, contextLines: 0 },
            root,
          );
          return res.files;
        },
        searchRegex: async (pat, root, maxResults) => {
          const res = await runContentSearch(
            { type: "regex", pattern: pat, maxResults, contextLines: 0 },
            root,
          );
          return res.files;
        },
      });
      return { header, text: related.text, customFit: related.customFit };
    }

    if (query.type === "impact") {
      const impact = await runImpactQuery({
        header,
        pattern: query.pattern,
        baseCwd,
        searchRoot: targetStat.isDirectory() ? searchRoot : baseCwd,
        remainingMs: getRemainingMs(budget.callDeadline),
        maxResults: clampInt(query.maxResults, 1, 200, 40),
        hardenGitArgs: hardenGitExecArgs,
        searchText: async (needle, root, maxResults) => {
          const res = await runContentSearch(
            { type: "text", pattern: needle, maxResults, contextLines: 0 },
            root,
          );
          return res.files;
        },
        searchRegex: async (pat, root, maxResults) => {
          const res = await runContentSearch(
            { type: "regex", pattern: pat, maxResults, contextLines: 0 },
            root,
          );
          return res.files;
        },
      });
      return { header, text: impact.text, customFit: impact.customFit };
    }

    if (query.type === "map") {
      const allowTests = Boolean(
        effectivePath && /(?:^|[\\/])(?:test|tests|__tests__|spec|specs)(?:$|[\\/])/i.test(effectivePath),
      );
      const allowDocs = Boolean(
        effectivePath && /(?:^|[\\/])(?:docs?|documentation)(?:$|[\\/])/i.test(effectivePath),
      );
      const mapSec = await runMapQuery({
        header,
        pattern: query.pattern,
        baseCwd,
        searchRoot: targetStat.isDirectory() ? searchRoot : path.dirname(searchRoot),
        outputMode: query.outputMode,
        maxResults: query.maxResults !== undefined ? clampInt(query.maxResults, 1, 200, 15) : undefined,
        allowTests,
        allowDocs,
        remainingMs: getRemainingMs(budget.callDeadline),
        dirCache: budget.dirCache,
      });
      return { header, text: mapSec.text, customFit: mapSec.customFit };
    }

    if (query.type === "symbol" || query.type === "text" || query.type === "regex") {
      const isSymbol = query.type === "symbol";
      const symName = isSymbol ? query.pattern.trim() : "";
      if (isSymbol && !symName) {
        throw new Error(
          withValidationExample(
            "Symbol 'pattern' must be a non-empty identifier",
            TOOL_VALIDATION_EXAMPLES.batch_search,
          ),
        );
      }
      const summaryMode =
        query.outputMode === "count" || query.outputMode === "files_with_matches";
      const requestedMax = clampInt(query.maxResults, 1, 200, 40);
      const execQuery: SearchQuery = isSymbol
        ? {
            ...query,
            type: "regex",
            pattern: buildSymbolRegexPattern(symName),
            multiline: false,
            maxResults: summaryMode ? requestedMax : Math.max(requestedMax, 200),
            contextLines: 0,
          }
        : query.enclosing && !summaryMode
          ? { ...query, contextLines: 0 }
          : query;
      const tierOpts: FileTierOptions = {
        allowDocs: shouldAllowDocsTier({ ...query, path: effectivePath }),
        allowTests: shouldAllowTestsTier({ ...query, path: effectivePath }),
      };
      let res = await runContentSearch(execQuery, searchRoot, {
        tierOpts: summaryMode ? undefined : tierOpts,
      });
      let effectiveCaseSensitive = query.caseSensitive !== false;
      let discoveryNote: string | undefined;
      let shortDiscoveryNote: string | undefined;
      let symbolPatternOverride: string | undefined;

      // Discovery ladder (greeg-inspired): only runs when caller opts into non-strict
      // `caseSensitive: false` (omitted `caseSensitive` === `true` stays strictly exact),
      // bounded by per-rung timeout, shared batch rung budget, candidate presence, and budgetExceeded.
      if (
        res.files.length === 0 &&
        !summaryMode &&
        !res.budgetExceeded &&
        !res.permissionDenied &&
        !res.zeroCandidates &&
        (query.type === "symbol" || query.type === "text")
      ) {
        const rungs = buildDiscoveryLadderRungs({
          queryType: query.type,
          pattern: isSymbol ? symName : query.pattern,
          explicitCaseSensitive: query.caseSensitive,
          multiline: Boolean(query.multiline),
        });
        for (const rung of rungs) {
          if (getRemainingMs(budget.callDeadline) <= 300) break;
          if (
            budget.ladderRungsRemaining !== undefined &&
            budget.ladderRungsRemaining <= 0
          ) {
            break;
          }
          if (budget.ladderRungsRemaining !== undefined) {
            budget.ladderRungsRemaining -= 1;
          }
          const rungDeadline = Math.min(budget.callDeadline, Date.now() + LADDER_RUNG_TIMEOUT_MS);
          const rungBudget: QueryBudgetContext = {
            ...budget,
            callDeadline: rungDeadline,
            walkTimeoutMs: Math.min(budget.walkTimeoutMs, LADDER_RUNG_TIMEOUT_MS),
          };
          const rungQuery: SearchQuery = {
            ...execQuery,
            type: rung.type,
            pattern: rung.pattern,
            caseSensitive: rung.caseSensitive,
          };
          const cand = await runContentSearch(rungQuery, searchRoot, {
            budgetOverride: rungBudget,
            tierOpts,
            linearTokenRelax:
              rung.linearTokens && !query.multiline
                ? {
                    tokens: rung.linearTokens,
                    maxGap: rung.linearMaxGap ?? 40,
                    caseSensitive: rung.caseSensitive,
                  }
                : undefined,
          });
          if (cand.budgetExceeded) {
            res = { ...res, budgetExceeded: true };
            break;
          }
          if (cand.files.length > 0) {
            res = cand;
            effectiveCaseSensitive = rung.caseSensitive;
            discoveryNote = `... [discovery: 0 exact hits -> matched via ${rung.label} (${rung.detail})]`;
            shortDiscoveryNote = `... [discovery: ${rung.label}]`;
            if (rung.type === "regex") {
              if (isSymbol) {
                symbolPatternOverride =
                  rung.label === "substring-relax"
                    ? `[A-Za-z0-9_$]*${rung.pattern}[A-Za-z0-9_$]*`
                    : rung.pattern;
              } else if (rung.label === "identifier-split") {
                symbolPatternOverride = rung.pattern;
              }
            }
            break;
          }
        }
      }
      const budgetNote = res.budgetExceeded ? "; scan budget reached — narrow 'path' or 'glob'" : "";
      const permNote = res.permissionDenied ? PERMISSION_DENIED_WARNING : "";
      const skippedErrors =
        res.skippedErrors ?? res.permissionDeniedCount ?? (res.permissionDenied ? 1 : 0);
      if (summaryMode) {
        const body = res.files.map((fm) => {
          const displayFile = formatMatchedFileHeader(fm);
          return query.outputMode === "count"
            ? `${displayFile}: ${fm.count} ${!isSymbol && query.multiline ? "matches" : "matching lines"}`
            : displayFile;
        }).join("\n") || (res.budgetExceeded ? "(no matches before scan budget reached — narrow 'path' or 'glob')" : "(no matches)");
        const alreadyNotedTruncation = Boolean(res.truncated && res.files.length > 0);
        const footer = alreadyNotedTruncation
          ? `\n... [truncated; showing ${res.files.length} files${budgetNote}]`
          : "";
        const verdict = formatSearchVerdict({
          matchCount: res.files.length,
          maxResults: requestedMax,
          hitCap: res.truncated,
          timedOut: res.budgetExceeded,
          skippedLargeFiles: res.skippedLargeFiles,
          skippedErrors,
          alreadyNotedTruncation,
        });
        return { header, text: `${appendSearchVerdict(`${header}\n${body}${footer}`, verdict)}${permNote}` };
      }
      if (query.enclosing) {
        const sec = await buildEnclosingSection({
          header,
          baseCwd,
          files: res.files,
          extractSymbols,
          ...(isSymbol
            ? {
                symbolMode: {
                  symbol: symName,
                  caseSensitive: effectiveCaseSensitive,
                  maxResults: requestedMax,
                  symbolPatternOverride,
                },
              }
            : {}),
          scanTruncated: res.truncated,
          budgetExceeded: res.budgetExceeded,
          tierOpts,
          discoveryNote,
          shortDiscoveryNote,
        });
        const matchCount = sec.matchCount ?? (res.files.length > 0 ? res.totalMatches : 0);
        const verdict = formatSearchVerdict({
          matchCount,
          maxResults: requestedMax,
          hitCap: res.truncated,
          timedOut: res.budgetExceeded,
          skippedLargeFiles: res.skippedLargeFiles,
          skippedErrors,
          alreadyNotedTruncation: Boolean(sec.hasTruncationFooter),
        });
        return {
          header,
          text: `${appendSearchVerdict(sec.text, verdict)}${permNote}`,
          customFit: wrapCustomFitWithPermNote(sec.customFit, permNote),
        };
      }
      if (isSymbol) {
        await annotateMatchedFilesWithHints(res.files, baseCwd, budget);
        const sec = buildSymbolSection({
          header,
          files: res.files,
          symbol: symName,
          caseSensitive: effectiveCaseSensitive,
          maxResults: requestedMax,
          scanTruncated: res.truncated,
          budgetExceeded: res.budgetExceeded,
          tierOpts,
          discoveryNote,
          shortDiscoveryNote,
          symbolPatternOverride,
          scopedPath: effectivePath,
          baseCwd,
          formatSnippet: formatLineSnippet,
        });
        const matchCount = sec.matchCount ?? (res.files.length > 0 ? res.totalMatches : 0);
        const verdict = formatSearchVerdict({
          matchCount,
          maxResults: requestedMax,
          hitCap: res.truncated,
          timedOut: res.budgetExceeded,
          skippedLargeFiles: res.skippedLargeFiles,
          skippedErrors,
          alreadyNotedTruncation: Boolean(sec.hasTruncationFooter),
        });
        return {
          header,
          text: `${appendSearchVerdict(sec.text, verdict)}${permNote}`,
          customFit: wrapCustomFitWithPermNote(sec.customFit, permNote),
        };
      }
      const sortedFiles =
        res.files.length > 1 ? demoteAndSortFiles(res.files, tierOpts).files : res.files;
      const effectiveContextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
      const orderedFiles =
        query.type === "text" &&
        isBareIdentifier(query.pattern) &&
        effectiveContextLines === 0 &&
        !query.multiline &&
        sortedFiles.length >= 1
          ? bubbleDefinitionMatches(sortedFiles, query.pattern, effectiveCaseSensitive)
          : sortedFiles;
      await annotateMatchedFilesWithHints(orderedFiles, baseCwd, budget);
      const facetSummary =
        orderedFiles.length > 0
          ? computeFacetSummary({
              files: orderedFiles,
              needle: query.pattern,
              queryType: query.type,
              caseSensitive: effectiveCaseSensitive,
              scanTruncated: res.truncated,
              tierOpts,
              symbolPatternOverride,
              scopedPath: effectivePath,
              baseCwd,
            })
          : null;
      const facetLines =
        facetSummary && shouldShowFacetHeader(facetSummary)
          ? formatFacetHeaderLines(facetSummary)
          : undefined;
      const discOnlyPrefix = discoveryNote ? `${discoveryNote}\n` : "";
      const prefixLines: string[] = [];
      if (discoveryNote) prefixLines.push(discoveryNote);
      if (facetLines) {
        prefixLines.push(facetLines.facetsLine);
        if (facetLines.areasLine) prefixLines.push(facetLines.areasLine);
        if (facetLines.nextLine) prefixLines.push(facetLines.nextLine);
      }
      const metaPrefix = prefixLines.length > 0 ? `${prefixLines.join("\n")}\n` : "";

      const formattedBody =
        orderedFiles.length === 0 && res.budgetExceeded
          ? "(no matches before scan budget reached — narrow 'path' or 'glob')"
          : formatFileMatches(orderedFiles, res.totalMatches, res.truncated) +
            (res.budgetExceeded && orderedFiles.length > 0
              ? "\n... [scan budget reached — narrow 'path' or 'glob']"
              : "");
      const alreadyNotedTruncation = Boolean(res.truncated && orderedFiles.length > 0);
      const verdict = formatSearchVerdict({
        matchCount: orderedFiles.length > 0 ? res.totalMatches : 0,
        maxResults: requestedMax,
        hitCap: res.truncated,
        timedOut: res.budgetExceeded,
        skippedLargeFiles: res.skippedLargeFiles,
        skippedErrors,
        alreadyNotedTruncation,
      });
      const text = `${appendSearchVerdict(`${header}\n${metaPrefix}${formattedBody}`, verdict)}${permNote}`;
      const textWithoutFacets = facetLines
        ? `${appendSearchVerdict(`${header}\n${discOnlyPrefix}${formattedBody}`, verdict)}${permNote}`
        : undefined;
      return {
        header,
        text,
        ...(textWithoutFacets ? { textWithoutFacets } : {}),
        contentResult:
          orderedFiles.length > 0
            ? {
                files: orderedFiles,
                totalMatches: res.totalMatches,
                truncated: res.truncated,
                contextLines: effectiveContextLines,
                outputModeOmitted: query.outputMode === undefined,
                pattern: query.pattern,
                caseSensitive: query.caseSensitive !== false,
                ...(res.permissionDenied ? { permissionDenied: true } : {}),
                ...(res.budgetExceeded ? { budgetExceeded: true } : {}),
                ...(discoveryNote ? { discoveryNote, shortDiscoveryNote } : {}),
                ...(facetLines ? { facetLines } : {}),
              }
            : undefined,
      };
    }

    throw new Error(
      withValidationExample(
        `Unsupported query type: ${String(query.type)}`,
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
    );
  } catch (err) {
    return { header, text: `${header}\nERROR: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export type SearchEngineMode = "auto" | "rg" | "node";

/**
 * Normalizes `AGY_FAST_SEARCH_ENGINE` (`auto` | `rg` | `node`).
 * Unset or unrecognized values fail open to `"auto"`.
 */
export function parseSearchEngineMode(raw: string | undefined): SearchEngineMode {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "node" || norm === "rg" || norm === "auto") {
    return norm;
  }
  return "auto";
}

export async function runBatchSearch(
  input: BatchSearchInput,
  options: BatchSearchRuntimeOptions = {},
): Promise<{ text: string; isError: boolean }> {
  const normalizedInput = coerceBatchSearchArgs(input);
  const parsedQueries = parseMaybeJsonArray(normalizedInput?.queries);
  if (!parsedQueries.ok) {
    if (
      parsedQueries.kind === "corrupted_literal" ||
      (parsedQueries.kind === "wrong_type" &&
        (typeof normalizedInput?.queries === "boolean" || normalizedInput?.queries === null))
    ) {
      return {
        text: formatCorruptedArrayError({
          header: "Validation failed",
          toolName: "batch_search",
          items: [
            {
              label: "queries",
              value:
                parsedQueries.kind === "corrupted_literal"
                  ? parsedQueries.value
                  : normalizedInput.queries,
              expected: "an array of query objects",
            },
          ],
          fallbackAdvice:
            "split into smaller queries or use a single compound read-only run_command.",
        }),
        isError: true,
      };
    }
    return {
      text: withValidationExample(
        "Error: 'queries' must be a non-empty array of search queries.",
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
      isError: true,
    };
  }
  const rawQueries = parsedQueries.value;
  if (rawQueries.length === 0) {
    return {
      text: withValidationExample(
        "Error: 'queries' must be a non-empty array of search queries.",
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
      isError: true,
    };
  }
  if (rawQueries.length > 20) {
    return {
      text: "Error: 'queries' supports at most 20 queries per call.",
      isError: true,
    };
  }

  const corruptedQueries: CorruptedItem[] = [];
  for (let i = 0; i < rawQueries.length; i++) {
    if (!isPlainObject(rawQueries[i])) {
      corruptedQueries.push({
        label: `queries[${i}]`,
        value: rawQueries[i],
        expected: "a query object ({ type, pattern, ... })",
      });
    }
  }
  if (corruptedQueries.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "batch_search",
        items: corruptedQueries,
        fallbackAdvice:
          "split into smaller queries or use a single compound read-only run_command.",
      }),
      isError: true,
    };
  }
  const queries = rawQueries as unknown as SearchQuery[];

  const baseCwd = resolvePath(normalizedInput.cwd || process.cwd());
  try {
    const st = await fs.stat(baseCwd);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }

  const maxChars = clampInt(normalizedInput.maxChars, 500, DEFAULT_INLINE_MAX_BYTES, 8_500);
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;
  const needsTextSearch = queries.some(
    (q) =>
      q.type === "text" ||
      q.type === "regex" ||
      q.type === "symbol" ||
      q.type === "related" ||
      q.type === "impact",
  );
  const engineMode = parseSearchEngineMode(process.env.AGY_FAST_SEARCH_ENGINE);
  const useRg =
    engineMode !== "node" &&
    needsTextSearch &&
    !options.forceNodeFallback &&
    (await isRipgrepAvailable());

  const callTimeoutMs =
    options.callTimeoutMs !== undefined &&
    Number.isFinite(options.callTimeoutMs) &&
    options.callTimeoutMs > 0
      ? Math.max(1, Math.trunc(options.callTimeoutMs))
      : DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS;
  const walkTimeoutMs =
    options.walkTimeoutMs !== undefined &&
    Number.isFinite(options.walkTimeoutMs) &&
    options.walkTimeoutMs > 0
      ? Math.max(1, Math.trunc(options.walkTimeoutMs))
      : DEFAULT_WALK_TIMEOUT_MS;
  const walkMaxDirs =
    options.walkMaxDirs !== undefined &&
    Number.isFinite(options.walkMaxDirs) &&
    options.walkMaxDirs > 0
      ? Math.max(1, Math.trunc(options.walkMaxDirs))
      : DEFAULT_WALK_MAX_DIRS;
  const walkQueryCount = queries.reduce((count, q) => {
    if (q.type === "glob" || q.type === "fuzzy" || q.type === "map") return count + 1;
    if (
      !useRg &&
      (q.type === "text" || q.type === "regex" || q.type === "symbol" || q.type === "related" || q.type === "impact")
    ) {
      return count + 1;
    }
    return count;
  }, 0);
  const hasGlobFallbackCandidate =
    walkQueryCount === 1 &&
    queries.some(
      (q) =>
        q.type === "glob" &&
        typeof q.pattern === "string" &&
        buildGlobFallbackPlan(q.pattern.trim() || "**/*") !== null,
    );
  const hasLadderEligibleNodeQuery =
    !useRg &&
    queries.some(
      (q) =>
        (q.type === "symbol" || q.type === "text") &&
        q.caseSensitive === false &&
        q.outputMode !== "count" &&
        q.outputMode !== "files_with_matches",
    );
  const budget: QueryBudgetContext = {
    callDeadline: Date.now() + callTimeoutMs,
    walkTimeoutMs,
    walkMaxDirs,
    ladderRungsRemaining: MAX_BATCH_LADDER_RUNGS,
    ...(walkQueryCount >= 2 || hasGlobFallbackCandidate || hasLadderEligibleNodeQuery
      ? { dirCache: new Map<string, Promise<WalkDirEntry[] | null>>() }
      : {}),
    ...(walkQueryCount >= 1
      ? { ignoreCache: new Map<string, Promise<GitignoreRule[]>>() }
      : {}),
    ...(needsTextSearch
      ? { statCache: new Map<string, Promise<Stats | null>>() }
      : {}),
  };

  const rawExecuted = await Promise.all(
    queries.map((q, idx) => executeSingleQuery(q, idx, baseCwd, useRg, budget)),
  );

  const separator = "\n\n";
  const sepChars = separator.length * Math.max(0, rawExecuted.length - 1);
  const sepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, rawExecuted.length - 1);

  // Auto-compact broad default-mode (outputMode omitted) text/regex overflows spanning >= 12 files
  const preCharLens = rawExecuted.map((e) => e.text.length);
  const preByteLens = rawExecuted.map((e) => Buffer.byteLength(e.text, "utf8"));
  const preJoinedChars = preCharLens.reduce((acc, n) => acc + n, 0) + sepChars;
  const preJoinedBytes = preByteLens.reduce((acc, n) => acc + n, 0) + sepBytes;
  const preByteBudgets =
    preJoinedBytes > maxBytes
      ? computeWaterFillBudgets(preByteLens, Math.max(0, maxBytes - sepBytes))
      : preByteLens.map(() => maxBytes);
  const preCharBudgets =
    preJoinedChars > maxChars
      ? computeWaterFillBudgets(preCharLens, Math.max(0, maxChars - sepChars))
      : preCharLens.map(() => maxChars);

  const executed = rawExecuted.map((ex, idx): ExecutedQuerySection => {
    const cr = ex.contentResult;
    if (!cr || !cr.outputModeOmitted || cr.files.length < AUTO_COMPACT_MIN_FILES) {
      return ex;
    }
    const qCharBudget = preCharBudgets[idx] ?? maxChars;
    const qByteBudget = preByteBudgets[idx] ?? maxBytes;
    const hitsBroadOverflow =
      cr.truncated ||
      preCharLens[idx]! > qCharBudget * AUTO_COMPACT_OVERFLOW_RATIO ||
      preByteLens[idx]! > qByteBudget * AUTO_COMPACT_OVERFLOW_RATIO;
    if (!hitsBroadOverflow) {
      return ex;
    }
    const permNote = cr.permissionDenied ? PERMISSION_DENIED_WARNING : "";
    const renderCompact = (cb: number, bb: number): string | null =>
      formatAutoCompactedSection({
        header: ex.header,
        files: cr.files,
        totalMatches: cr.totalMatches,
        pattern: cr.pattern,
        caseSensitive: cr.caseSensitive,
        permNote,
        charBudget: cb,
        byteBudget: bb,
      });
    const compactText = renderCompact(Infinity, Infinity);
    if (!compactText) return ex;
    return {
      header: ex.header,
      text: compactText,
      customFit: renderCompact,
    };
  });

  // Optional facet headers must never push an otherwise-fitting batch over maxChars/maxBytes
  // and evict real matches or trigger unnecessary spill files.
  let baseSections = executed.map((e) => e.text);
  let baseJoined = baseSections.join(separator);
  let baseJoinedBytes = Buffer.byteLength(baseJoined, "utf8");
  if ((baseJoined.length > maxChars || baseJoinedBytes > maxBytes) && executed.some((e) => e.textWithoutFacets)) {
    const strippedSections = executed.map((e) => e.textWithoutFacets ?? e.text);
    const strippedJoined = strippedSections.join(separator);
    const strippedBytes = Buffer.byteLength(strippedJoined, "utf8");
    if (strippedJoined.length <= maxChars && strippedBytes <= maxBytes) {
      baseSections = strippedSections;
      baseJoined = strippedJoined;
      baseJoinedBytes = strippedBytes;
    }
  }
  // Trigger cross-query deduplication when output still exceeds the inline budget so
  // small/self-contained batches stay verbatim while oversized multi-query batches
  // reclaim budget from duplicate lines before truncating or spilling.
  const needsDedup = baseJoined.length > maxChars || baseJoinedBytes > maxBytes;
  const dedupInitial = needsDedup
    ? applyCrossQueryDedup(executed)
    : { texts: baseSections, referencedSources: executed.map(() => new Set<number>()) };
  const rawSections = dedupInitial.texts;
  const joined = rawSections.join(separator);
  const joinedBytes = Buffer.byteLength(joined, "utf8");
  const rawCharLens = rawSections.map((s) => s.length);
  const rawByteLens = rawSections.map((s) => Buffer.byteLength(s, "utf8"));

  const broadScanTip =
    '\n... [tip: for broad scans, use outputMode: "files_with_matches" or "count"]';
  const broadScanTipBytes = Buffer.byteLength(broadScanTip, "utf8");
  const overBaseChars = joined.length > maxChars;
  const overBaseBytes = joinedBytes > maxBytes;
  const hasBroadContentTruncation = executed.some(
    (ex, idx) =>
      Boolean(ex.contentResult) &&
      ((ex.contentResult!.truncated && ex.contentResult!.totalMatches >= 40) ||
        ((overBaseChars || overBaseBytes) &&
          (ex.contentResult!.totalMatches >= 10 ||
            (ex.contentResult!.totalMatches >= 4 && rawSections[idx]!.length >= 1200)))),
  );

  const renderFittedSections = (targetMaxChars: number, targetMaxBytes: number): string => {
    let activeTexts = rawSections;
    let activeCharLens = rawCharLens;
    let activeByteLens = rawByteLens;
    let activeJoined = joined;
    let activeJoinedBytes = joinedBytes;

    let overChars = activeJoined.length > targetMaxChars;
    let overBytes = activeJoinedBytes > targetMaxBytes;

    let finalSections = activeTexts;
    if (overChars || overBytes) {
      const computeBudgets = (charLens: number[], byteLens: number[], isOverChars: boolean, isOverBytes: boolean) => {
        const byteBudgets = isOverBytes
          ? computeWaterFillBudgets(byteLens, Math.max(0, targetMaxBytes - sepBytes))
          : byteLens.map(() => targetMaxBytes);
        const charBudgets = isOverChars
          ? computeWaterFillBudgets(charLens, Math.max(0, targetMaxChars - sepChars))
          : computeWaterFillBudgets(
              charLens.map((len, idx) =>
                byteLens[idx]! > byteBudgets[idx]! ? targetMaxChars : len,
              ),
              Math.max(0, targetMaxChars - sepChars),
            );
        return { charBudgets, byteBudgets };
      };

      let { charBudgets, byteBudgets } = computeBudgets(
        activeCharLens,
        activeByteLens,
        overChars,
        overBytes,
      );

      // Never emit `[same as Query J: ...]` pointing at a Query J that will be truncated
      // (its referenced lines might be dropped during budgeting). Iterate until fixed point
      // in case expanding Query K causes another earlier source to overflow its budget.
      let activeRefs = dedupInitial.referencedSources;
      const safeSources = new Set<number>(executed.map((_, i) => i));
      for (let pass = 0; pass < executed.length; pass++) {
        let removedAny = false;
        for (let i = 0; i < activeTexts.length; i++) {
          if (
            safeSources.has(i) &&
            (activeCharLens[i]! > (charBudgets[i] ?? 0) ||
              activeByteLens[i]! > (byteBudgets[i] ?? 0))
          ) {
            const isReferenced = activeRefs.some((refs) => refs.has(i));
            if (isReferenced) {
              safeSources.delete(i);
              removedAny = true;
            }
          }
        }
        if (!removedAny) break;
        const safeDedup = applyCrossQueryDedup(executed, safeSources);
        activeTexts = safeDedup.texts;
        activeRefs = safeDedup.referencedSources;
        activeCharLens = activeTexts.map((s) => s.length);
        activeByteLens = activeTexts.map((s) => Buffer.byteLength(s, "utf8"));
        activeJoined = activeTexts.join(separator);
        activeJoinedBytes = Buffer.byteLength(activeJoined, "utf8");
        overChars = activeJoined.length > targetMaxChars;
        overBytes = activeJoinedBytes > targetMaxBytes;
        ({ charBudgets, byteBudgets } = computeBudgets(
          activeCharLens,
          activeByteLens,
          overChars,
          overBytes,
        ));
      }

      finalSections = executed.map((ex, idx) => {
        const charBudget = charBudgets[idx] ?? 0;
        const byteBudget = byteBudgets[idx] ?? 0;
        if (activeCharLens[idx]! <= charBudget && activeByteLens[idx]! <= byteBudget) {
          return activeTexts[idx]!;
        }
        if (ex.customFit) {
          return ex.customFit(charBudget, byteBudget) ?? activeTexts[idx]!;
        }
        if (!ex.contentResult) {
          return activeTexts[idx]!;
        }
        const permNote = ex.contentResult.permissionDenied ? PERMISSION_DENIED_WARNING : "";
        const permNoteBytes = permNote ? Buffer.byteLength(permNote, "utf8") : 0;
        const reservePerm = Boolean(
          permNote && charBudget > permNote.length && byteBudget > permNoteBytes,
        );
        const budgeted = formatBudgetedContentSection({
          header: ex.header,
          files: ex.contentResult.files,
          totalMatches: ex.contentResult.totalMatches,
          maxResultsTruncated: ex.contentResult.truncated,
          contextLines: ex.contentResult.contextLines,
          charBudget: reservePerm ? charBudget - permNote.length : charBudget,
          byteBudget: reservePerm ? byteBudget - permNoteBytes : byteBudget,
          discoveryNote: ex.contentResult.discoveryNote,
          shortDiscoveryNote: ex.contentResult.shortDiscoveryNote,
          facetLines: ex.contentResult.facetLines,
        });
        if (budgeted !== null) return reservePerm ? `${budgeted}${permNote}` : budgeted;
        if (ex.contentResult.contextLines > 0) {
          const matchOnlyFiles: FileMatches[] = ex.contentResult.files
            .map((fm) => ({
              ...fm,
              lines: fm.lines.filter((l) => l.isMatch),
            }))
            .filter((fm) => fm.lines.length > 0);
          if (matchOnlyFiles.length > 0) {
            const discPrefix = ex.contentResult.discoveryNote
              ? `${ex.contentResult.discoveryNote}\n`
              : "";
            return `${ex.header}\n${discPrefix}${formatFileMatches(
              matchOnlyFiles,
              ex.contentResult.totalMatches,
              ex.contentResult.truncated,
            )}${permNote}`;
          }
        }
        return activeTexts[idx]!;
      });
    }

    const joinedFinal = finalSections.join(separator);
    if (
      joinedFinal.length > targetMaxChars ||
      Buffer.byteLength(joinedFinal, "utf8") > targetMaxBytes
    ) {
      const interned = internRepeatedPathsSections(finalSections, separator);
      if (interned.interned) {
        const headerChars = interned.header.length;
        const headerBytes = Buffer.byteLength(interned.header, "utf8");
        if (targetMaxChars > headerChars + 40 && targetMaxBytes > headerBytes + 40) {
          return `${interned.header}${fitSectionsToByteBudget(
            interned.sections,
            targetMaxChars - headerChars,
            targetMaxBytes - headerBytes,
            separator,
          )}`;
        }
      }
    }

    // Allocate budget fairly across queries via water-filling within targetMaxChars & UTF-8 byte ceiling
    return fitSectionsToByteBudget(finalSections, targetMaxChars, targetMaxBytes, separator);
  };

  const hasInlineFilesModeHint = (text: string): boolean =>
    text.includes('use outputMode: "files_with_matches"]') ||
    text.includes('outputMode:"count"');

  const renderWithOptionalTip = (
    targetMaxChars: number,
    targetMaxBytes: number,
    allowShrinkForTip: boolean,
  ): string => {
    if (!allowShrinkForTip) {
      if (
        hasBroadContentTruncation &&
        !hasInlineFilesModeHint(initialFitted) &&
        initialFitted.length + broadScanTip.length <= targetMaxChars &&
        Buffer.byteLength(initialFitted, "utf8") + broadScanTipBytes <= targetMaxBytes
      ) {
        return `${initialFitted}${broadScanTip}`;
      }
      return initialFitted;
    }
    if (
      hasBroadContentTruncation &&
      targetMaxChars >= 400 + broadScanTip.length &&
      targetMaxBytes >= 400 + broadScanTipBytes
    ) {
      const fitted = renderFittedSections(
        targetMaxChars - broadScanTip.length,
        targetMaxBytes - broadScanTipBytes,
      );
      if (
        !hasInlineFilesModeHint(fitted) &&
        fitted.length + broadScanTip.length <= targetMaxChars &&
        Buffer.byteLength(fitted, "utf8") + broadScanTipBytes <= targetMaxBytes
      ) {
        return `${fitted}${broadScanTip}`;
      }
    }
    return renderFittedSections(targetMaxChars, targetMaxBytes);
  };

  const initialFitted = renderFittedSections(maxChars, maxBytes);
  const wasTruncated = overBaseChars || overBaseBytes || initialFitted !== joined;

  if (wasTruncated) {
    const spillContent = joined.endsWith("\n") ? joined : `${joined}\n`;
    const reservation = reserveSpill({
      tool: "batch_search",
      rawContent: spillContent,
      totalMaxChars: maxChars,
      totalMaxBytes: maxBytes,
      availableBodyChars: Math.max(0, maxChars - sepChars),
      availableBodyBytes: Math.max(0, maxBytes - sepBytes),
    });
    if (reservation) {
      const footer = reservation.commit();
      if (footer) {
        const reducedText = renderWithOptionalTip(
          maxChars - reservation.footerChars,
          maxBytes - reservation.footerBytes,
          true,
        );
        const withFooter = `${reducedText}${footer}`;
        if (
          withFooter.length <= maxChars &&
          Buffer.byteLength(withFooter, "utf8") <= maxBytes
        ) {
          return { text: withFooter, isError: false };
        }
      }
    }
  }

  return {
    text: renderWithOptionalTip(maxChars, maxBytes, wasTruncated),
    isError: false,
  };
}

function globTargetsDir(glob: string, dir: string): boolean {
  const normalized = glob
    .replace(/\\/g, "/")
    .replace(/(^|[,{])(?:\.\/)+/g, "$1");
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[/,{])${escaped}(?:$|[/},])`).test(normalized);
}

function clampInt(val: unknown, min: number, max: number, fallback = min): number {
  const num =
    typeof val === "number"
      ? val
      : typeof val === "string" && val.trim() !== ""
        ? Number(val)
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}
