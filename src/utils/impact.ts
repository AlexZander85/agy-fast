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
  extractLocalAliasesForSymbols,
  getWorkspaceModuleResolver,
  isInsideDir,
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
const MAX_DIFF_FILES = 12;
const MAX_CONE_READ_FILES = 600;
const MAX_TOTAL_CONCURRENT_READS = 16;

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
}

interface ConeHitSummary {
  file: string;
  viaBarrel?: string;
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
      }
    }
    modeLabel = "symbol";
    targets.push({
      absFile: probe.absFile,
      relFile: probe.relFile,
      displaySymbols,
      scanSymbols: [...scanSymbols],
      barrelSymbols: [...barrelSymbols],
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

    const diffTimedOut = await runWithConcurrency(inspectEntries, 6, deadline, async (entry) => {
      const absFile = path.resolve(cwd, entry.relFile);
      if (!isInsideDir(cwd, absFile)) return;
      const st = await fs.stat(absFile).catch(() => null);
      if (!st || !st.isFile()) return;
      const parsed = await readLinesAndSymbols(absFile, withFd);
      const changed = parsed
        ? collectChangedSymbolsForHunks(parsed.symbols, entry.ranges)
        : { displaySymbols: [], scanSymbols: [], barrelSymbols: [] };
      targets.push({
        relFile: entry.relFile,
        absFile,
        displaySymbols: changed.displaySymbols,
        scanSymbols: changed.scanSymbols,
        barrelSymbols: changed.barrelSymbols,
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

  const targetsTimedOut = await runWithConcurrency(targets, 4, deadline, async (target) => {
    if (Date.now() >= deadline) {
      budgetExceeded = true;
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
      const existing = bucket.get(relFile);
      if (!existing) {
        bucket.set(relFile, {
          file: relFile,
          viaBarrel: info.viaBarrel,
          isDirectTest: info.isDirectTest,
          hitCount: scan?.hitCount ?? 0,
          callCount: scan?.callCount ?? 0,
          sampleHits: scan?.sampleHits ?? [],
        });
      } else {
        existing.hitCount += scan?.hitCount ?? 0;
        existing.callCount += scan?.callCount ?? 0;
        if (!existing.viaBarrel && info.viaBarrel) existing.viaBarrel = info.viaBarrel;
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

  // Co-change for primary target file(s) if time remains
  const coChanges =
    Date.now() < deadline
      ? [
          ...new Set(
            (
              await Promise.all(
                targets.slice(0, 2).map((t) =>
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
  if (targets.length === 1) {
    const t = targets[0]!;
    metaLines.push(
      `... [target: ${t.relFile}${t.displaySymbols.length > 0 ? ` :: ${t.displaySymbols.join(", ")}` : ""}]`,
    );
  }
  metaLines.push(`... [impact (${modeLabel}): ${summaryParts.join(" · ")}]`);

  const sections: Array<{ label: string; items: string[]; emptyText?: string }> = [];
  if (targets.length > 1) {
    sections.push({
      label: "Changed targets",
      items: targets.map(
        (t) => `${t.relFile}${t.displaySymbols.length > 0 ? ` :: ${t.displaySymbols.join(", ")}` : ""}`,
      ),
    });
  }
  sections.push(
    { label: "Affected production", items: prodItems, emptyText: "(none)" },
    { label: "Tests to run", items: testItems, emptyText: "(none)" },
    { label: "Git co-change", items: coChanges, emptyText: "(none)" },
  );

  return renderBudgetedMultiSection(header, metaLines, sections);
}
