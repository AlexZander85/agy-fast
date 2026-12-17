import path from "node:path";
import {
  GRAPH_CODE_EXTS,
  getOrBuildWorkspaceImportGraph,
} from "./module-graph.js";
import { isTestFilePath } from "./smart-search.js";

const DISABLED_VALUES = new Set(["0", "false", "off", "no"]);
const MAX_GUARD_FILES = 6;
const MAX_GUARD_LINE_CHARS = 220;
const GUARD_GRAPH_TIMEOUT_MS = 200;
const GUARD_GRAPH_MAX_FILES = 4_000;

const EDIT_GUARD_TEST_RE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[^.]+$|_test\.[^.]+$|(?:^|\/)test_[^/]+$/i;

const JS_TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const ELIGIBLE_CODE_EXTS = new Set([
  ...JS_TS_EXTS,
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".cs",
  ".php",
  ".rb",
]);

const COMMENT_OR_IMPORT_RE = /^(?:\/\/|\/\*|\*|#|\s*import\b|\s*from\s+['"]|\s*use\s+)/;
const TS_EXPORT_DECL_RE =
  /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/;
const TS_EXPORT_LIST_RE = /^export\s+(?:type\s+)?\{([^}]{1,300})\}/;
const PY_PUBLIC_DEF_RE = /^(?:async\s+)?def\s+([A-Za-z]\w*)\s*\(/;
const PY_PUBLIC_CLASS_RE = /^class\s+([A-Za-z]\w*)\b/;
const GO_PUBLIC_FUNC_RE = /^func\s+(?:\([^)]+\)\s+)?([A-Z]\w*)\s*\(/;
const GO_PUBLIC_TYPE_RE = /^type\s+([A-Z]\w*)\b/;
const RS_PUBLIC_ITEM_RE =
  /^pub(?:\([^)]+\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|const|static)\s+([A-Za-z_]\w*)/;

interface GuardRule {
  label: string;
  re: RegExp;
}

const SECURITY_GUARD_RULES: readonly GuardRule[] = [
  {
    label: "auth/permission",
    re: /\b(?:requireAuth|checkAuth|isAuthenticated|isAdmin|authorize|hasPermission|verifyToken|verifyJwt|checkCsrf|csrfToken|Forbidden|Unauthorized)\b|(?:status(?:Code)?|code)\s*[:=(]\s*(?:401|403)\b/i,
  },
  {
    label: "path-traversal",
    re: /\b(?:realpathSync|realpath|outsideWorkspace|withinRoot|isInsideRoot|pathTraversal)\b|(?:startsWith\s*\([^)]*(?:root|base|cwd|dir)|path\.resolve\s*\([^)]*\)\s*\.startsWith|\.\.[\\/])/i,
  },
  {
    label: "input-validation",
    re: /\b(?:sanitize[A-Za-z0-9_]*|escapeHtml|escapeXml|escapeSql|DOMPurify|safeParse|validate[A-Z]\w*|allowlist|whitelist|encodeURIComponent|isSafeUrl|hasUnsafeControlChars)\b/,
  },
  {
    label: "bounds/limits",
    re: /\b(?:maxLength|MAX_[A-Z0-9_]*(?:BYTES|CHARS|SIZE|LEN|FILES|LIMIT)|rateLimit|AbortSignal|Number\.isFinite|clampInt)\b/,
  },
];

const GUARD_ACTION_CONTEXT_RE =
  /\b(?:if|throw|return|assert|startsWith|realpath(?:Sync)?|safeParse|clamp(?:Int)?|limit|timeout|401|403|Forbidden|Unauthorized|allowlist|whitelist|isFinite|hasUnsafeControlChars|(?:check|verify|validate|sanitize|escape|authorize|require)[A-Za-z0-9_]*)\b/i;

export interface EditedFilePair {
  relPath: string;
  beforeContent: string;
  afterContent: string;
}

function getEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (process.platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

export function isEditGuardsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = getEnvValue(env, "AGY_FAST_EDIT_GUARDS")?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}

function normalizeRelPosix(relPath: string): string {
  return relPath.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

function pathKey(relPosix: string): string {
  return process.platform === "win32" ? relPosix.toLowerCase() : relPosix;
}

export function isGuardEligibleCodeFile(relPath: string): boolean {
  const norm = normalizeRelPosix(relPath);
  if (!norm || isTestFilePath(norm) || EDIT_GUARD_TEST_RE.test(norm)) return false;
  const ext = path.posix.extname(norm).toLowerCase();
  return ELIGIBLE_CODE_EXTS.has(ext);
}

export function extractPublicExports(content: string, ext: string): Set<string> {
  const out = new Set<string>();
  const lowerExt = ext.toLowerCase();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//") || line.startsWith("/*") || line.startsWith("*") || line.startsWith("#")) {
      continue;
    }
    if (JS_TS_EXTS.has(lowerExt)) {
      const mDecl = TS_EXPORT_DECL_RE.exec(line);
      if (mDecl?.[1]) {
        out.add(mDecl[1]);
        continue;
      }
      const mList = TS_EXPORT_LIST_RE.exec(line);
      if (mList?.[1]) {
        for (const item of mList[1].split(",")) {
          const cleaned = item.replace(/^type\s+/, "").trim();
          if (!cleaned) continue;
          const asParts = cleaned.split(/\s+as\s+/);
          const sym = (asParts[1] ?? asParts[0] ?? "").trim();
          if (/^[A-Za-z_$][\w$]*$/.test(sym)) out.add(sym);
        }
      }
    } else if (lowerExt === ".py") {
      // Only top-level defs/classes (no leading indentation)
      if (rawLine.startsWith(" ") || rawLine.startsWith("\t")) continue;
      const mDef = PY_PUBLIC_DEF_RE.exec(rawLine);
      if (mDef?.[1] && !mDef[1].startsWith("_")) out.add(mDef[1]);
      const mCls = PY_PUBLIC_CLASS_RE.exec(rawLine);
      if (mCls?.[1] && !mCls[1].startsWith("_")) out.add(mCls[1]);
    } else if (lowerExt === ".go") {
      const mFn = GO_PUBLIC_FUNC_RE.exec(line);
      if (mFn?.[1]) out.add(mFn[1]);
      const mTp = GO_PUBLIC_TYPE_RE.exec(line);
      if (mTp?.[1]) out.add(mTp[1]);
    } else if (lowerExt === ".rs") {
      const mRs = RS_PUBLIC_ITEM_RE.exec(line);
      if (mRs?.[1]) out.add(mRs[1]);
    }
  }
  return out;
}

/**
 * Linear-time diff of trimmed code lines to detect security/validation guard categories
 * present in removed lines and completely absent from added lines (0 false positives on refactors).
 */
export function detectRemovedSecurityGuards(beforeContent: string, afterContent: string): string[] {
  const beforeCounts = new Map<string, number>();
  for (const raw of beforeContent.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || COMMENT_OR_IMPORT_RE.test(line)) continue;
    beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  }
  const addedLines: string[] = [];
  for (const raw of afterContent.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || COMMENT_OR_IMPORT_RE.test(line)) continue;
    const c = beforeCounts.get(line);
    if (c && c > 0) {
      if (c === 1) beforeCounts.delete(line);
      else beforeCounts.set(line, c - 1);
    } else {
      addedLines.push(line);
    }
  }
  if (beforeCounts.size === 0) return [];

  const removedLines = [...beforeCounts.keys()];
  const removedGuardCategories: string[] = [];
  for (const rule of SECURITY_GUARD_RULES) {
    const wasRemoved = removedLines.some(
      (line) => GUARD_ACTION_CONTEXT_RE.test(line) && rule.re.test(line),
    );
    if (!wasRemoved) continue;
    const stillInAdded = addedLines.some((line) => rule.re.test(line));
    if (!stillInAdded) {
      removedGuardCategories.push(rule.label);
    }
  }
  return removedGuardCategories;
}

function capLine(line: string, maxChars: number): string {
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 3)}...`;
}

/**
 * Computes at most 2 compact advisory warning lines (`[CONTRACT WARN]` / `[GUARD WARN]`)
 * for non-test code files edited by `apply_edits`. Never blocks writes and never throws.
 */
export async function computeEditGuardWarnings(
  cwd: string,
  editedPairs: readonly EditedFilePair[],
  allEditedRelPaths: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  if (!cwd || !isEditGuardsEnabled(env) || editedPairs.length === 0) return [];

  const eligible = editedPairs
    .filter((p) => isGuardEligibleCodeFile(p.relPath))
    .slice(0, MAX_GUARD_FILES);
  if (eligible.length === 0) return [];

  const editedKeySet = new Set(allEditedRelPaths.map((r) => pathKey(normalizeRelPosix(r))));
  const contractCandidates: Array<{ relPath: string; ext: string; removed: string[] }> = [];
  const guardHits: Array<{ relPath: string; labels: string[] }> = [];

  for (const pair of eligible) {
    const normRel = normalizeRelPosix(pair.relPath);
    const ext = path.posix.extname(normRel).toLowerCase();
    const beforeExp = extractPublicExports(pair.beforeContent, ext);
    if (beforeExp.size > 0) {
      const afterExp = extractPublicExports(pair.afterContent, ext);
      const removed = [...beforeExp].filter((sym) => !afterExp.has(sym));
      if (removed.length > 0) {
        contractCandidates.push({ relPath: normRel, ext, removed });
      }
    }
    const labels = detectRemovedSecurityGuards(pair.beforeContent, pair.afterContent);
    if (labels.length > 0) {
      guardHits.push({ relPath: normRel, labels });
    }
  }

  const warnings: string[] = [];

  if (contractCandidates.length > 0) {
    const needsGraph = contractCandidates.some((c) => GRAPH_CODE_EXTS.has(c.ext));
    const resolvedCwd = path.resolve(cwd);
    const graph = needsGraph
      ? await getOrBuildWorkspaceImportGraph(resolvedCwd, resolvedCwd, {
          timeoutMs: GUARD_GRAPH_TIMEOUT_MS,
          maxFiles: GUARD_GRAPH_MAX_FILES,
        }).catch(() => null)
      : null;

    let lowerInEdges: Map<string, string[]> | null = null;
    const contractParts: string[] = [];
    for (const c of contractCandidates) {
      const syms =
        c.removed.length <= 3
          ? c.removed.join(", ")
          : `${c.removed.slice(0, 3).join(", ")} (+${c.removed.length - 3})`;
      if (GRAPH_CODE_EXTS.has(c.ext) && graph) {
        let incoming = graph.inEdges.get(c.relPath);
        if (!incoming && process.platform === "win32") {
          if (lowerInEdges === null) {
            lowerInEdges = new Map<string, string[]>();
            for (const [k, v] of graph.inEdges.entries()) {
              lowerInEdges.set(k.toLowerCase(), v);
            }
          }
          incoming = lowerInEdges.get(c.relPath.toLowerCase());
        }
        const uneditedCallers = (incoming ?? []).filter(
          (imp) => !editedKeySet.has(pathKey(normalizeRelPosix(imp))),
        );
        if (uneditedCallers.length > 0) {
          contractParts.push(
            `${c.relPath}: ${syms} (${uneditedCallers.length} unedited caller${uneditedCallers.length === 1 ? "" : "s"})`,
          );
        }
      } else {
        contractParts.push(`${c.relPath}: ${syms}`);
      }
    }

    if (contractParts.length > 0) {
      warnings.push(
        capLine(
          `[CONTRACT WARN] Removed/renamed export(s) in ${contractParts.join("; ")} — verify spec/callers`,
          MAX_GUARD_LINE_CHARS,
        ),
      );
    }
  }

  if (guardHits.length > 0) {
    const parts = guardHits.map((g) => `${g.relPath} (${g.labels.join(", ")})`);
    warnings.push(
      capLine(
        `[GUARD WARN] Removed security/validation check(s) in ${parts.join("; ")} — confirm intentional`,
        MAX_GUARD_LINE_CHARS,
      ),
    );
  }

  return warnings;
}
