import path from "node:path";
import {
  GRAPH_CODE_EXTS,
  getOrBuildWorkspaceImportGraph,
} from "./module-graph.js";
import { findMatchingTests, isTestFilePath } from "./smart-search.js";

export interface CompactEditImpactOptions {
  timeoutMs?: number;
  maxCallers?: number;
  maxTests?: number;
}

export const DEFAULT_EDIT_IMPACT_TIMEOUT_MS = 250;
export const DEFAULT_EDIT_IMPACT_MAX_CALLERS = 4;
export const DEFAULT_EDIT_IMPACT_MAX_TESTS = 3;
export const MAX_EDIT_IMPACT_FILES = 3;
export const MAX_EDIT_IMPACT_FOOTER_CHARS = 220;

const MAX_EDIT_IMPACT_GRAPH_FILES = 4_000;
const DISABLED_VALUES = new Set(["0", "false", "off"]);

const CODE_EXTS = new Set([
  ...GRAPH_CODE_EXTS,
  ".java",
  ".kt",
  ".kts",
  ".cs",
  ".php",
  ".rb",
]);

const EDIT_IMPACT_TEST_RE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[^.]+$|_test\.[^.]+$|(?:^|\/)test_[^/]+$/i;

function isEditImpactDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  let raw = env.AGY_FAST_EDIT_IMPACT;
  if (raw === undefined && process.platform === "win32") {
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === "agy_fast_edit_impact") {
        raw = v;
        break;
      }
    }
  }
  if (raw === undefined) return false;
  return DISABLED_VALUES.has(raw.trim().toLowerCase());
}

function normalizeRelPosix(relPath: string): string {
  return relPath.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

function pathKey(relPosix: string): string {
  return process.platform === "win32" ? relPosix.toLowerCase() : relPosix;
}

function isImpactTestPath(relPosix: string): boolean {
  return isTestFilePath(relPosix) || EDIT_IMPACT_TEST_RE.test(relPosix);
}

function isImpactCodePath(relPosix: string): boolean {
  if (!relPosix || isImpactTestPath(relPosix)) return false;
  const ext = path.posix.extname(relPosix).toLowerCase();
  return CODE_EXTS.has(ext);
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function compactLongPath(relPath: string, maxLen: number): string {
  if (relPath.length <= maxLen) return relPath;
  if (maxLen <= 4) return relPath.slice(0, maxLen);
  const base = path.posix.basename(relPath);
  if (base.length + 4 <= maxLen) {
    return `.../${base}`;
  }
  return `...${relPath.slice(-(maxLen - 3))}`;
}

function formatListSegment(
  label: string,
  items: readonly string[],
  shownCount: number,
  maxSinglePathLen?: number,
): string {
  if (items.length === 0) return "";
  if (shownCount <= 0) {
    return `${label}: ${items.length} file${items.length === 1 ? "" : "s"}`;
  }
  const shown = items.slice(0, shownCount).map((item) =>
    maxSinglePathLen !== undefined ? compactLongPath(item, maxSinglePathLen) : item,
  );
  const overflow = items.length - shown.length;
  const suffix = overflow > 0 ? ` (+${overflow})` : "";
  return `${label}: ${shown.join(", ")}${suffix}`;
}

function formatEditImpactFooter(
  callers: readonly string[],
  tests: readonly string[],
  maxCallers: number,
  maxTests: number,
): string | null {
  if (callers.length === 0 && tests.length === 0) return null;

  const prefix = "[EDIT IMPACT] ";
  const sep = " · ";
  const build = (
    cCount: number,
    tCount: number,
    cPathMax?: number,
    tPathMax?: number,
  ): string => {
    const segs: string[] = [];
    if (callers.length > 0) {
      segs.push(formatListSegment("callers", callers, cCount, cPathMax));
    }
    if (tests.length > 0) {
      segs.push(formatListSegment("tests", tests, tCount, tPathMax));
    }
    return `${prefix}${segs.join(sep)}`;
  };

  let cCount = Math.min(callers.length, maxCallers);
  let tCount = Math.min(tests.length, maxTests);
  let candidate = build(cCount, tCount);

  while (candidate.length > MAX_EDIT_IMPACT_FOOTER_CHARS) {
    if (cCount > 1 && (cCount >= tCount || tCount <= 1)) {
      cCount -= 1;
    } else if (tCount > 1) {
      tCount -= 1;
    } else {
      break;
    }
    candidate = build(cCount, tCount);
  }

  if (candidate.length <= MAX_EDIT_IMPACT_FOOTER_CHARS) {
    return candidate;
  }

  // Handle unusually long single paths while staying strictly <= MAX_EDIT_IMPACT_FOOTER_CHARS
  const hasBoth = callers.length > 0 && tests.length > 0;
  const fixedOverhead =
    prefix.length +
    (hasBoth ? sep.length : 0) +
    (callers.length > 0
      ? "callers: ".length + (callers.length > 1 ? ` (+${callers.length - 1})`.length : 0)
      : 0) +
    (tests.length > 0
      ? "tests: ".length + (tests.length > 1 ? ` (+${tests.length - 1})`.length : 0)
      : 0);
  const availableForPaths = MAX_EDIT_IMPACT_FOOTER_CHARS - fixedOverhead;
  const perPathBudget = hasBoth ? Math.floor(availableForPaths / 2) : availableForPaths;
  if (perPathBudget >= 12) {
    const compacted = build(
      callers.length > 0 ? 1 : 0,
      tests.length > 0 ? 1 : 0,
      perPathBudget,
      perPathBudget,
    );
    if (compacted.length <= MAX_EDIT_IMPACT_FOOTER_CHARS) {
      return compacted;
    }
  }

  const countOnly = build(0, 0);
  return countOnly.length <= MAX_EDIT_IMPACT_FOOTER_CHARS
    ? countOnly
    : countOnly.slice(0, MAX_EDIT_IMPACT_FOOTER_CHARS);
}

/**
 * Computes a compact 1-line `[EDIT IMPACT]` footer listing direct importers (`callers`)
 * and related tests (`tests`) for recently modified code files.
 *
 * Best-effort and strictly time-bounded: returns `null` when disabled, when only
 * non-code/test files were modified, when no callers/tests are found, or on timeout/error.
 */
export async function computeCompactEditImpact(
  cwd: string,
  modifiedRelPaths: string[],
  options: CompactEditImpactOptions = {},
): Promise<string | null> {
  if (isEditImpactDisabled()) return null;
  if (!cwd || !Array.isArray(modifiedRelPaths) || modifiedRelPaths.length === 0) {
    return null;
  }

  const modifiedKeys = new Set<string>();
  const codeTargets: string[] = [];
  const seenTargets = new Set<string>();

  for (const rawRel of modifiedRelPaths) {
    if (typeof rawRel !== "string") continue;
    const norm = normalizeRelPosix(rawRel);
    if (!norm) continue;
    const key = pathKey(norm);
    modifiedKeys.add(key);
    if (isImpactCodePath(norm) && !seenTargets.has(key)) {
      seenTargets.add(key);
      if (codeTargets.length < MAX_EDIT_IMPACT_FILES) {
        codeTargets.push(norm);
      }
    }
  }

  if (codeTargets.length === 0) return null;

  const timeoutMs = clampInt(options.timeoutMs, 10, 5_000, DEFAULT_EDIT_IMPACT_TIMEOUT_MS);
  const maxCallers = clampInt(options.maxCallers, 1, 20, DEFAULT_EDIT_IMPACT_MAX_CALLERS);
  const maxTests = clampInt(options.maxTests, 1, 20, DEFAULT_EDIT_IMPACT_MAX_TESTS);
  const resolvedCwd = path.resolve(cwd);

  const needsGraph = codeTargets.some((rel) =>
    GRAPH_CODE_EXTS.has(path.posix.extname(rel).toLowerCase()),
  );

  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    const computeWork = async (): Promise<string | null> => {
      const [graph, matchedTestLists] = await Promise.all([
        needsGraph
          ? getOrBuildWorkspaceImportGraph(resolvedCwd, resolvedCwd, {
              timeoutMs,
              maxFiles: MAX_EDIT_IMPACT_GRAPH_FILES,
            }).catch(() => null)
          : Promise.resolve(null),
        Promise.all(
          codeTargets.map((rel) => findMatchingTests(rel, resolvedCwd).catch(() => [] as string[])),
        ),
      ]);

      const callers = new Map<string, string>();
      const tests = new Map<string, string>();

      if (graph) {
        let lowerInEdges: Map<string, string[]> | null = null;
        for (const rel of codeTargets) {
          let incoming = graph.inEdges.get(rel);
          if (!incoming && process.platform === "win32") {
            if (lowerInEdges === null) {
              lowerInEdges = new Map<string, string[]>();
              for (const [k, v] of graph.inEdges.entries()) {
                lowerInEdges.set(k.toLowerCase(), v);
              }
            }
            incoming = lowerInEdges.get(rel.toLowerCase());
          }
          if (!incoming) continue;
          for (const rawImp of incoming) {
            const imp = normalizeRelPosix(rawImp);
            if (!imp) continue;
            const key = pathKey(imp);
            if (modifiedKeys.has(key)) continue;
            if (isImpactTestPath(imp)) {
              if (!tests.has(key)) tests.set(key, imp);
            } else {
              if (!callers.has(key)) callers.set(key, imp);
            }
          }
        }
      }

      for (const testList of matchedTestLists) {
        for (const rawTest of testList) {
          const testRel = normalizeRelPosix(rawTest);
          if (!testRel) continue;
          const key = pathKey(testRel);
          if (modifiedKeys.has(key)) continue;
          if (!tests.has(key)) tests.set(key, testRel);
        }
      }

      const sortedCallers = [...callers.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const sortedTests = [...tests.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return formatEditImpactFooter(sortedCallers, sortedTests, maxCallers, maxTests);
    };

    const timeoutPromise = new Promise<null>((resolve) => {
      timeoutTimer = setTimeout(() => resolve(null), timeoutMs);
      timeoutTimer.unref?.();
    });

    return await Promise.race([computeWork(), timeoutPromise]);
  } catch {
    return null;
  } finally {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
    }
  }
}
