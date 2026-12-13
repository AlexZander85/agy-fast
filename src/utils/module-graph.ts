import { promises as fs } from "node:fs";
import path from "node:path";
import {
  isLikelyBinary,
  toPosixPath,
  walkFiles,
  type WalkDirEntry,
} from "./fs-utils.js";

export const EXT_CANDS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".json",
];
export const IDX_CANDS = [
  "index.ts",
  "index.tsx",
  "index.mts",
  "index.cts",
  "index.js",
  "index.jsx",
  "index.mjs",
  "index.cjs",
  "__init__.py",
];
export const ESM_MAP: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".mts", ".cts"],
  ".jsx": [".tsx", ".ts"],
  ".mjs": [".mts", ".ts"],
  ".cjs": [".cts", ".ts"],
};
export const JS_TS_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);
export const C_EXTS = new Set([
  ".java",
  ".kt",
  ".kts",
  ".cs",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hh",
  ".hpp",
  ".hxx",
  ".m",
  ".mm",
  ".swift",
]);
export const GRAPH_CODE_EXTS = new Set([
  ...JS_TS_EXTS,
  ".vue",
  ".svelte",
  ".astro",
  ".py",
  ".pyi",
  ".go",
  ".rs",
]);

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default",
]);

const EXPORT_CONDITION_ORDER = [
  "source",
  "development",
  "types",
  "import",
  "module",
  "default",
  "require",
  "node",
  "browser",
];

const RESOLVER_CACHE_TTL_MS = 10_000;
const RESOLVER_CACHE_MAX = 8;
const MAX_FILE_EXISTS_CACHE_ENTRIES = 20_000;
const IMPORT_HEADER_CACHE_MAX = 8_000;
const IMPORT_GRAPH_CACHE_TTL_MS = 10_000;
const TIMED_OUT_GRAPH_CACHE_TTL_MS = 30_000;
const IMPORT_GRAPH_CACHE_MAX = 6;
const HEADER_READ_BYTES = 4_096;
const BARREL_HEADER_READ_BYTES = 16_384;
const SFC_HEADER_READ_BYTES = 32_768;
export const MAX_COCHANGE_FILES_PER_COMMIT = 20;

const MAX_WORKSPACE_PACKAGES = 128;
const MAX_TSCONFIG_EXTENDS_DEPTH = 16;
const MAX_LOCAL_TSCONFIG_EXTENDS_DEPTH = 5;
const MAX_DIR_CONFIG_CACHE_ENTRIES = 512;
const MAX_PY_MARKER_CACHE_ENTRIES = 1_024;
const MAX_CONFIG_FILE_BYTES = 512 * 1024;

export interface ParsedImportRef {
  spec: string;
  isReExport: boolean;
  /** `"*"` for `export * from`, list of exported/local names for `export { a, b as c } from`, undefined for normal imports. */
  exportedNames?: "*" | string[];
}

export interface WorkspaceExportMapping {
  subpath: string;
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
  /** Ordered target templates by `EXPORT_CONDITION_ORDER` so missing `dist/` falls back to `src/`. */
  targetTemplates: string[];
  /** Primary target template (first candidate) for convenience/backwards compatibility. */
  targetTemplate: string;
  targetPrefix: string;
  targetSuffix: string;
}

export interface WorkspacePackageInfo {
  name: string;
  dirAbs: string;
  dirRel: string;
  exports: WorkspaceExportMapping[];
  mainRel: string | null;
}

export interface TsPathMapping {
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
  targets: string[];
  baseDirAbs: string;
}

export interface DirTsConfig {
  configDirAbs: string;
  baseUrls: string[];
  tsPaths: TsPathMapping[];
}

export interface PyDirMarkers {
  hasProjectFile: boolean;
  hasSrcDir: boolean;
}

export interface WorkspaceModuleResolver {
  cwd: string;
  realCwd: string;
  createdAtMs: number;
  baseUrls: string[];
  tsPaths: TsPathMapping[];
  packages: Map<string, WorkspacePackageInfo>;
  packageNamesLongestFirst: string[];
  /** Exact workspace-relative POSIX file path -> direct package/alias specifiers that resolve to it. */
  fileToSpecifiers: Map<string, string[]>;
  fileExistsCache: Map<string, boolean>;
  /** Module path from root `go.mod` (e.g. `github.com/acme/proj`) for internal Go package resolution. */
  goModulePath?: string | null;
  /** Per-directory nearest tsconfig.json / jsconfig.json cache (parsed at most once per dir). */
  dirConfigCache: Map<string, Promise<DirTsConfig | null>>;
  dirConfigResolved: Map<string, DirTsConfig | null>;
  /** Per-directory Python project marker cache (`pyproject.toml`, `setup.py`, `src/`). */
  pyMarkerCache: Map<string, Promise<PyDirMarkers>>;
}

interface CachedImportHeader {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  dev: number;
  refs: ParsedImportRef[];
  isBarrel: boolean;
}

export interface WorkspaceImportGraph {
  cwd: string;
  realCwd: string;
  searchRoot: string;
  realSearchRoot: string;
  createdAtMs: number;
  files: string[];
  outEdges: Map<string, string[]>;
  inEdges: Map<string, string[]>;
  barrels: Set<string>;
  truncated: boolean;
  timedOut: boolean;
}

const resolverCache = new Map<string, WorkspaceModuleResolver>();
const importHeaderCache = new Map<string, CachedImportHeader>();
const importGraphCache = new Map<string, WorkspaceImportGraph>();
const inFlightImportGraphs = new Map<string, { gen: number; promise: Promise<WorkspaceImportGraph> }>();
let moduleGraphGeneration = 0;

function normKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normInvalidationKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

function isPathUnderRoot(normTarget: string, normRoot: string): boolean {
  return (
    normTarget === normRoot ||
    normTarget.startsWith(normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`)
  );
}

export function isInsideDir(root: string, cand: string): boolean {
  const rel = path.relative(root, cand);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isModuleConfigBasename(baseLower: string): boolean {
  return (
    baseLower === "package.json" ||
    baseLower === "pnpm-workspace.yaml" ||
    baseLower === "go.mod" ||
    baseLower === "cargo.toml" ||
    baseLower === "pyproject.toml" ||
    baseLower === "setup.py" ||
    /^tsconfig(?:\.[^.]+)?\.json$/.test(baseLower) ||
    /^jsconfig(?:\.[^.]+)?\.json$/.test(baseLower)
  );
}

export function invalidateModuleGraphCaches(
  writtenAbsPath?: string,
  createdAny = false,
): void {
  moduleGraphGeneration++;
  if (!writtenAbsPath) {
    resolverCache.clear();
    importHeaderCache.clear();
    importGraphCache.clear();
    inFlightImportGraphs.clear();
    return;
  }
  const key = normKey(writtenAbsPath);
  importHeaderCache.delete(key);
  if (process.platform === "darwin") {
    const lower = key.toLowerCase();
    for (const cachedKey of importHeaderCache.keys()) {
      if (cachedKey.toLowerCase() === lower) {
        importHeaderCache.delete(cachedKey);
      }
    }
  }

  const normTarget = normInvalidationKey(writtenAbsPath);
  const baseLower = path.basename(writtenAbsPath).toLowerCase();
  const isConfigFile = isModuleConfigBasename(baseLower);

  for (const [resKey, res] of resolverCache.entries()) {
    const matchesRoot =
      isPathUnderRoot(normTarget, normInvalidationKey(res.cwd)) ||
      isPathUnderRoot(normTarget, normInvalidationKey(res.realCwd));
    if (!matchesRoot) continue;
    if (isConfigFile) {
      resolverCache.delete(resKey);
    } else if (createdAny) {
      res.fileExistsCache.clear();
      res.pyMarkerCache.clear();
    } else {
      res.fileExistsCache.delete(key);
    }
  }

  for (const [graphKey, g] of importGraphCache.entries()) {
    if (
      isPathUnderRoot(normTarget, normInvalidationKey(g.cwd)) ||
      isPathUnderRoot(normTarget, normInvalidationKey(g.realCwd)) ||
      isPathUnderRoot(normTarget, normInvalidationKey(g.searchRoot)) ||
      isPathUnderRoot(normTarget, normInvalidationKey(g.realSearchRoot))
    ) {
      importGraphCache.delete(graphKey);
    }
  }
}

// Lightweight single-pass comment stripper that preserves single/double-quoted
// strings, template literals (including nested `${...}` expressions), and JS/TS
// regex literals so `"/*"` / `"*/"` inside strings or globs never swallow real
// import/require statements.
export function stripCommentsPreservingStrings(
  content: string,
  allowRegexLiterals = true,
): string {
  let out = "";
  const len = content.length;
  let inTemplateText = false;
  const templateExprBraces: number[] = [];
  let canStartRegex = true;

  for (let i = 0; i < len; ) {
    const ch = content[i]!;

    if (inTemplateText) {
      if (ch === "\\" && i + 1 < len) {
        out += ch + content[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === "`") {
        out += ch;
        inTemplateText = false;
        canStartRegex = false;
        i += 1;
        continue;
      }
      if (ch === "$" && content[i + 1] === "{") {
        out += "${";
        inTemplateText = false;
        templateExprBraces.push(0);
        canStartRegex = true;
        i += 2;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "`") {
      out += ch;
      inTemplateText = true;
      i += 1;
      continue;
    }

    if (templateExprBraces.length > 0) {
      if (ch === "{") {
        templateExprBraces[templateExprBraces.length - 1]! += 1;
        out += ch;
        canStartRegex = true;
        i += 1;
        continue;
      }
      if (ch === "}") {
        const top = templateExprBraces[templateExprBraces.length - 1]!;
        out += ch;
        i += 1;
        if (top === 0) {
          templateExprBraces.pop();
          inTemplateText = true;
        } else {
          templateExprBraces[templateExprBraces.length - 1] = top - 1;
          canStartRegex = false;
        }
        continue;
      }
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
      canStartRegex = false;
      continue;
    }

    if (ch === "/" && content[i + 1] === "/") {
      i += 2;
      while (i < len && content[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && content[i + 1] === "*") {
      i += 2;
      let hadNewline = false;
      while (i < len) {
        if (content[i] === "*" && content[i + 1] === "/") {
          i += 2;
          break;
        }
        if (content[i] === "\n") {
          out += "\n";
          hadNewline = true;
        }
        i += 1;
      }
      if (!hadNewline) out += " ";
      continue;
    }

    if (allowRegexLiterals && ch === "/" && canStartRegex) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const c = content[j]!;
        if (c === "\n" || c === "\r") break;
        if (c === "\\" && j + 1 < len) {
          const next = content[j + 1]!;
          if (next === "\n" || next === "\r") break;
          j += 2;
          continue;
        }
        if (c === "[") {
          inClass = true;
          j += 1;
          continue;
        }
        if (c === "]" && inClass) {
          inClass = false;
          j += 1;
          continue;
        }
        if (c === "/" && !inClass) {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        out += content.slice(i, j);
        i = j;
        canStartRegex = false;
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(content[j]!)) j += 1;
      const word = content.slice(i, j);
      out += word;
      canStartRegex = REGEX_PREV_KEYWORDS.has(word);
      i = j;
      continue;
    }

    if (ch >= "0" && ch <= "9") {
      let j = i + 1;
      while (j < len && /[0-9A-Za-z_.]/.test(content[j]!)) j += 1;
      out += content.slice(i, j);
      canStartRegex = false;
      i = j;
      continue;
    }

    out += ch;
    if (!/\s/.test(ch)) {
      if (ch === ">") {
        canStartRegex = i > 0 && content[i - 1] === "=";
      } else {
        canStartRegex = !")]<".includes(ch);
      }
    }
    i += 1;
  }

  return out;
}

export function parseJsonc(raw: string): Record<string, unknown> | null {
  try {
    const noComments = stripCommentsPreservingStrings(
      raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw,
      false,
    );
    // String-aware trailing comma removal so `,}` / `,]` inside string literals stay intact.
    let clean = "";
    for (let i = 0; i < noComments.length; ) {
      const ch = noComments[i]!;
      if (ch === '"') {
        clean += ch;
        i += 1;
        while (i < noComments.length) {
          const c = noComments[i]!;
          if (c === "\\" && i + 1 < noComments.length) {
            clean += c + noComments[i + 1]!;
            i += 2;
            continue;
          }
          clean += c;
          i += 1;
          if (c === '"' || c === "\n") break;
        }
        continue;
      }
      if (ch === ",") {
        let j = i + 1;
        while (j < noComments.length && /\s/.test(noComments[j]!)) j += 1;
        if (noComments[j] === "}" || noComments[j] === "]") {
          i += 1;
          continue;
        }
      }
      clean += ch;
      i += 1;
    }
    const parsed = JSON.parse(clean);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

async function readBoundedConfigFile(absPath: string): Promise<string | null> {
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) return null;
    return await fs.readFile(absPath, "utf8");
  } catch {
    return null;
  }
}

async function cachedIsRegFile(
  absPath: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const k = normKey(absPath);
  const hit = cache.get(k);
  if (hit !== undefined) return hit;
  const ok = await fs.stat(absPath).then(
    (s) => s.isFile(),
    () => false,
  );
  if (cache.size >= MAX_FILE_EXISTS_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(k, ok);
  return ok;
}

function buildFileCandidates(baseAbs: string): string[] {
  const cands = [baseAbs];
  const ext = path.extname(baseAbs).toLowerCase();
  if (ESM_MAP[ext]) {
    const stem = baseAbs.slice(0, -ext.length);
    for (const alt of ESM_MAP[ext]!) {
      cands.push(`${stem}${alt}`);
    }
    for (const idx of IDX_CANDS) {
      if (idx !== "__init__.py") cands.push(path.join(stem, idx));
    }
    return cands;
  }
  if (!EXT_CANDS.includes(ext)) {
    for (const s of EXT_CANDS) cands.push(`${baseAbs}${s}`);
  }
  for (const idx of IDX_CANDS) cands.push(path.join(baseAbs, idx));
  return cands;
}

async function resolvePythonFileFromBase(
  baseAbs: string,
  cwd: string,
  existsCache: Map<string, boolean>,
  knownPosixFiles?: ReadonlySet<string>,
  knownCoversRoot?: boolean,
): Promise<string | null> {
  if (!isInsideDir(cwd, baseAbs)) return null;
  const ext = path.extname(baseAbs).toLowerCase();
  const cands =
    ext === ".py" || ext === ".pyi"
      ? [baseAbs]
      : [
          `${baseAbs}.py`,
          `${baseAbs}.pyi`,
          path.join(baseAbs, "__init__.py"),
          path.join(baseAbs, "__init__.pyi"),
        ];
  for (const cand of cands) {
    if (!isInsideDir(cwd, cand)) continue;
    if (knownPosixFiles) {
      const relPosix = toPosixPath(path.relative(cwd, cand));
      if (knownPosixFiles.has(relPosix)) return cand;
      if (knownCoversRoot) continue;
    }
    if (await cachedIsRegFile(cand, existsCache)) return cand;
  }
  return null;
}

async function resolveFileFromBase(
  baseAbs: string,
  cwd: string,
  existsCache: Map<string, boolean>,
  knownPosixFiles?: ReadonlySet<string>,
  knownCoversRoot?: boolean,
): Promise<string | null> {
  if (!isInsideDir(cwd, baseAbs)) return null;
  const cands = buildFileCandidates(baseAbs);
  for (const cand of cands) {
    if (!isInsideDir(cwd, cand)) continue;
    if (knownPosixFiles) {
      const relPosix = toPosixPath(path.relative(cwd, cand));
      if (knownPosixFiles.has(relPosix)) return cand;
      if (knownCoversRoot) continue;
    }
    if (await cachedIsRegFile(cand, existsCache)) return cand;
  }
  return null;
}

function unwrapExportTargets(val: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (s: string) => {
    const t = s.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  const visit = (v: unknown) => {
    if (typeof v === "string") {
      add(v);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) visit(item);
      return;
    }
    if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      for (const cond of EXPORT_CONDITION_ORDER) {
        if (Object.hasOwn(obj, cond)) {
          visit(obj[cond]);
        }
      }
      for (const [k, child] of Object.entries(obj)) {
        if (!EXPORT_CONDITION_ORDER.includes(k)) {
          visit(child);
        }
      }
    }
  };
  visit(val);
  return out;
}

function parseWildcardPattern(raw: string): {
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
} {
  const starIdx = raw.indexOf("*");
  if (starIdx === -1) {
    return { prefix: raw, suffix: "", hasWildcard: false };
  }
  return {
    prefix: raw.slice(0, starIdx),
    suffix: raw.slice(starIdx + 1),
    hasWildcard: true,
  };
}

async function readWorkspaceGlobs(cwd: string): Promise<string[]> {
  const patterns: string[] = [];
  const rootPkgRaw = await readBoundedConfigFile(path.join(cwd, "package.json"));
  if (rootPkgRaw) {
    const pkg = parseJsonc(rootPkgRaw);
    const ws = pkg?.workspaces;
    if (Array.isArray(ws)) {
      for (const item of ws) {
        if (typeof item === "string" && item.trim() && !item.trim().startsWith("!")) {
          patterns.push(item.trim());
        }
      }
    } else if (ws && typeof ws === "object" && Array.isArray((ws as Record<string, unknown>).packages)) {
      for (const item of (ws as Record<string, unknown>).packages as unknown[]) {
        if (typeof item === "string" && item.trim() && !item.trim().startsWith("!")) {
          patterns.push(item.trim());
        }
      }
    }
  }

  const pnpmWsRaw = await readBoundedConfigFile(path.join(cwd, "pnpm-workspace.yaml"));
  if (pnpmWsRaw) {
    const cleanYaml = pnpmWsRaw.charCodeAt(0) === 0xfeff ? pnpmWsRaw.slice(1) : pnpmWsRaw;
    let inPackages = false;
    for (const rawLine of cleanYaml.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "");
      if (!inPackages) {
        const topMatch = /^packages\s*:(.*)$/.exec(line);
        if (!topMatch) continue;
        const inline = (topMatch[1] ?? "").trim();
        if (inline.startsWith("[")) {
          const closeIdx = inline.indexOf("]");
          const inner = closeIdx === -1 ? inline.slice(1) : inline.slice(1, closeIdx);
          for (const part of inner.split(",")) {
            const unq = part.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
            if (unq && !unq.startsWith("!")) patterns.push(unq);
          }
          break;
        }
        inPackages = true;
        continue;
      }
      if (!line.trim()) continue;
      const m = /^\s*-\s+(.+)$/.exec(line);
      if (m?.[1]) {
        const unq = m[1].trim().replace(/^(['"])(.*)\1$/, "$2").trim();
        if (unq && !unq.startsWith("!")) patterns.push(unq);
        continue;
      }
      if (/^\S/.test(line)) break;
    }
  }

  return [...new Set(patterns)];
}

async function expandWorkspacePackageDirs(
  cwd: string,
  patterns: string[],
): Promise<string[]> {
  const dirs = new Set<string>();
  for (const rawPat of patterns) {
    if (dirs.size >= MAX_WORKSPACE_PACKAGES) break;
    let clean = rawPat.trim().replace(/\\/g, "/");
    if (!clean || clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) continue;
    while (clean.startsWith("./")) clean = clean.slice(2);
    clean = clean.replace(/\/+$/, "");
    if (!clean || clean === "." || clean === "..") continue;
    if (clean.split("/").some((seg) => !seg || seg === "." || seg === "..")) continue;
    if (!clean.includes("*")) {
      const abs = path.resolve(cwd, clean);
      if (isInsideDir(cwd, abs)) dirs.add(abs);
      continue;
    }
    const parts = clean.split("/");
    const starIdx = parts.findIndex((p) => p.includes("*"));
    if (starIdx === -1) continue;
    const parentRel = parts.slice(0, starIdx).join("/");
    const parentAbs = parentRel ? path.resolve(cwd, parentRel) : cwd;
    if (!isInsideDir(cwd, parentAbs)) continue;
    const tail = parts.slice(starIdx + 1).join("/");
    const entries = await fs.readdir(parentAbs, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (dirs.size >= MAX_WORKSPACE_PACKAGES) break;
      if (!ent.isDirectory() || ent.name.startsWith(".") || ent.name === "node_modules") continue;
      const candAbs = tail ? path.join(parentAbs, ent.name, tail) : path.join(parentAbs, ent.name);
      if (isInsideDir(cwd, candAbs)) dirs.add(candAbs);
    }
  }
  return [...dirs].slice(0, MAX_WORKSPACE_PACKAGES);
}

async function loadTsConfigPaths(
  cwd: string,
  realCwd: string,
  configRel: string,
  visited = new Set<string>(),
  depth = 0,
  maxDepth = MAX_TSCONFIG_EXTENDS_DEPTH,
  originConfigDirAbs?: string,
): Promise<{ found: boolean; baseUrls: string[]; tsPaths: TsPathMapping[] }> {
  if (depth > maxDepth) {
    return { found: false, baseUrls: [], tsPaths: [] };
  }
  const abs = path.resolve(cwd, configRel);
  if (!isInsideDir(cwd, abs)) {
    return { found: false, baseUrls: [], tsPaths: [] };
  }
  const realAbs = await fs.realpath(abs).catch(() => null);
  if (!realAbs || !isInsideDir(realCwd, realAbs)) {
    return { found: false, baseUrls: [], tsPaths: [] };
  }
  const canonicalKey = normKey(realAbs);
  if (visited.has(canonicalKey)) {
    return { found: false, baseUrls: [], tsPaths: [] };
  }
  visited.add(canonicalKey);

  const raw = await readBoundedConfigFile(realAbs);
  if (!raw) return { found: false, baseUrls: [], tsPaths: [] };
  const parsed = parseJsonc(raw);
  if (!parsed) return { found: false, baseUrls: [], tsPaths: [] };

  const baseUrls: string[] = [];
  const tsPaths: TsPathMapping[] = [];
  const configDir = path.dirname(realAbs);
  const leafConfigDir = originConfigDirAbs ?? configDir;
  const leafConfigDirCwd = isInsideDir(realCwd, leafConfigDir)
    ? path.resolve(cwd, path.relative(realCwd, leafConfigDir))
    : cwd;

  const co =
    parsed.compilerOptions && typeof parsed.compilerOptions === "object"
      ? (parsed.compilerOptions as Record<string, unknown>)
      : null;

  const resolveConfigVar = (rawVal: string, dirForVar: string): string =>
    rawVal.includes("${configDir}")
      ? rawVal.replace(/\$\{configDir\}/g, dirForVar)
      : rawVal;

  const baseUrlRaw =
    typeof co?.baseUrl === "string"
      ? resolveConfigVar(co.baseUrl.trim(), leafConfigDir)
      : "";
  const effectiveBaseDir = baseUrlRaw ? path.resolve(configDir, baseUrlRaw) : configDir;
  if (baseUrlRaw && isInsideDir(realCwd, effectiveBaseDir)) {
    const relFromReal = path.relative(realCwd, effectiveBaseDir);
    const mappedBase = path.resolve(cwd, relFromReal);
    if (isInsideDir(cwd, mappedBase)) baseUrls.push(mappedBase);
  }

  const effectivePathBase = (() => {
    if (!isInsideDir(realCwd, effectiveBaseDir)) return cwd;
    const relFromReal = path.relative(realCwd, effectiveBaseDir);
    const mapped = path.resolve(cwd, relFromReal);
    return isInsideDir(cwd, mapped) ? mapped : cwd;
  })();

  if (co?.paths && typeof co.paths === "object" && !Array.isArray(co.paths)) {
    for (const [pattern, rawTargets] of Object.entries(
      co.paths as Record<string, unknown>,
    )) {
      if (!Array.isArray(rawTargets)) continue;
      const targets = rawTargets
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => resolveConfigVar(t.trim(), leafConfigDirCwd));
      if (targets.length === 0) continue;
      const wc = parseWildcardPattern(pattern.trim());
      tsPaths.push({
        prefix: wc.prefix,
        suffix: wc.suffix,
        hasWildcard: wc.hasWildcard,
        targets,
        baseDirAbs: effectivePathBase,
      });
    }
  }

  const extendsList: string[] =
    typeof parsed.extends === "string"
      ? [parsed.extends]
      : Array.isArray(parsed.extends)
        ? parsed.extends.filter((x): x is string => typeof x === "string")
        : [];
  for (const extSpec of extendsList) {
    if (!extSpec.startsWith(".")) continue;
    const parentAbs = path.resolve(configDir, extSpec);
    const parentCand = parentAbs.endsWith(".json") ? parentAbs : `${parentAbs}.json`;
    if (isInsideDir(realCwd, parentCand)) {
      const parentRel = path.relative(realCwd, parentCand);
      const inherited = await loadTsConfigPaths(
        cwd,
        realCwd,
        parentRel,
        visited,
        depth + 1,
        maxDepth,
        leafConfigDir,
      );
      baseUrls.push(...inherited.baseUrls);
      if (baseUrlRaw) {
        for (const inh of inherited.tsPaths) {
          if (normKey(inh.baseDirAbs) !== normKey(effectivePathBase)) {
            tsPaths.push({ ...inh, baseDirAbs: effectivePathBase });
          }
          tsPaths.push(inh);
        }
      } else {
        tsPaths.push(...inherited.tsPaths);
      }
    }
  }

  return { found: true, baseUrls: [...new Set(baseUrls)], tsPaths };
}

function addFileSpecifier(
  map: Map<string, string[]>,
  relPosix: string,
  spec: string,
): void {
  const existing = map.get(relPosix);
  if (!existing) {
    map.set(relPosix, [spec]);
  } else if (!existing.includes(spec)) {
    existing.push(spec);
  }
}

export async function getWorkspaceModuleResolver(
  cwd: string,
): Promise<WorkspaceModuleResolver> {
  const resolvedCwd = path.resolve(cwd);
  const cacheKey = normKey(resolvedCwd);
  const cached = resolverCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAtMs <= RESOLVER_CACHE_TTL_MS) {
    return cached;
  }

  const startGen = moduleGraphGeneration;
  const realCwd = await fs.realpath(resolvedCwd).catch(() => resolvedCwd);
  const existsCache = new Map<string, boolean>();
  const packages = new Map<string, WorkspacePackageInfo>();
  const fileToSpecifiers = new Map<string, string[]>();

  const [wsPatterns, ts1, ts2, js1, goModRaw] = await Promise.all([
    readWorkspaceGlobs(resolvedCwd),
    loadTsConfigPaths(resolvedCwd, realCwd, "tsconfig.json"),
    loadTsConfigPaths(resolvedCwd, realCwd, "tsconfig.base.json"),
    loadTsConfigPaths(resolvedCwd, realCwd, "jsconfig.json"),
    readBoundedConfigFile(path.join(resolvedCwd, "go.mod")),
  ]);
  const goModuleMatch = goModRaw ? /^module\s+(\S+)/m.exec(goModRaw) : null;
  const goModulePath = goModuleMatch?.[1]?.trim() || null;

  const baseUrls = [...new Set([...ts1.baseUrls, ...ts2.baseUrls, ...js1.baseUrls])];
  const tsPaths = [...ts1.tsPaths, ...ts2.tsPaths, ...js1.tsPaths];

  // Register exact non-wildcard tsconfig path targets for reverse lookup
  for (const mapping of tsPaths) {
    if (!mapping.hasWildcard && mapping.prefix) {
      for (const target of mapping.targets) {
        const resolved = await resolveFileFromBase(
          path.resolve(mapping.baseDirAbs, target),
          resolvedCwd,
          existsCache,
        );
        if (resolved) {
          addFileSpecifier(
            fileToSpecifiers,
            toPosixPath(path.relative(resolvedCwd, resolved)),
            mapping.prefix,
          );
          break;
        }
      }
    }
  }

  // Discover workspace packages
  const pkgDirs = await expandWorkspacePackageDirs(resolvedCwd, wsPatterns);
  await Promise.all(
    pkgDirs.map(async (dirAbs) => {
      const pkgRaw = await fs
        .readFile(path.join(dirAbs, "package.json"), "utf8")
        .catch(() => null);
      if (!pkgRaw) return;
      const pkg = parseJsonc(pkgRaw);
      const name = typeof pkg?.name === "string" ? pkg.name.trim() : "";
      if (!name) return;

      const dirRel = toPosixPath(path.relative(resolvedCwd, dirAbs));
      const exportsList: WorkspaceExportMapping[] = [];

      const rawExports = pkg?.exports;
      if (typeof rawExports === "string") {
        const cleanTarget = rawExports.trim();
        if (cleanTarget) {
          exportsList.push({
            subpath: ".",
            prefix: ".",
            suffix: "",
            hasWildcard: false,
            targetTemplates: [cleanTarget],
            targetTemplate: cleanTarget,
            targetPrefix: cleanTarget,
            targetSuffix: "",
          });
        }
      } else if (rawExports && typeof rawExports === "object" && !Array.isArray(rawExports)) {
        const expObj = rawExports as Record<string, unknown>;
        const keys = Object.keys(expObj);
        const hasSubpathKeys = keys.some((k) => k === "." || k.startsWith("./"));
        if (!hasSubpathKeys) {
          const targets = unwrapExportTargets(expObj);
          if (targets.length > 0) {
            exportsList.push({
              subpath: ".",
              prefix: ".",
              suffix: "",
              hasWildcard: false,
              targetTemplates: targets,
              targetTemplate: targets[0]!,
              targetPrefix: targets[0]!,
              targetSuffix: "",
            });
          }
        } else {
          for (const [subpath, rawVal] of Object.entries(expObj)) {
            const targets = unwrapExportTargets(rawVal);
            if (targets.length === 0) continue;
            const primary = targets[0]!;
            const subWc = parseWildcardPattern(subpath);
            const tgtWc = parseWildcardPattern(primary);
            exportsList.push({
              subpath,
              prefix: subWc.prefix,
              suffix: subWc.suffix,
              hasWildcard: subWc.hasWildcard && tgtWc.hasWildcard,
              targetTemplates: targets,
              targetTemplate: primary,
              targetPrefix: tgtWc.prefix,
              targetSuffix: tgtWc.suffix,
            });
          }
        }
      }

      // Resolve exact export targets for reverse lookup (trying ordered conditions until one exists on disk)
      for (const exp of exportsList) {
        if (exp.hasWildcard) continue;
        for (const tpl of exp.targetTemplates) {
          const resolved = await resolveFileFromBase(
            path.resolve(dirAbs, tpl),
            resolvedCwd,
            existsCache,
          );
          if (resolved) {
            const relPosix = toPosixPath(path.relative(resolvedCwd, resolved));
            const fullSpec =
              exp.subpath === "."
                ? name
                : `${name}/${exp.subpath.replace(/^\.\//, "")}`;
            addFileSpecifier(fileToSpecifiers, relPosix, fullSpec);
            break;
          }
        }
      }

      let mainRel: string | null = null;
      const mainCands = [
        typeof pkg?.source === "string" ? pkg.source : null,
        typeof pkg?.module === "string" ? pkg.module : null,
        typeof pkg?.main === "string" ? pkg.main : null,
        "./src/index.ts",
        "./src/index.js",
        "./index.ts",
        "./index.js",
      ].filter((x): x is string => Boolean(x));
      for (const cand of mainCands) {
        const resolved = await resolveFileFromBase(
          path.resolve(dirAbs, cand),
          resolvedCwd,
          existsCache,
        );
        if (resolved) {
          mainRel = toPosixPath(path.relative(resolvedCwd, resolved));
          if (!exportsList.some((e) => e.subpath === ".")) {
            addFileSpecifier(fileToSpecifiers, mainRel, name);
          }
          break;
        }
      }

      packages.set(name, {
        name,
        dirAbs,
        dirRel,
        exports: exportsList,
        mainRel,
      });
    }),
  );

  const packageNamesLongestFirst = [...packages.keys()].sort(
    (a, b) => b.length - a.length,
  );

  const resolver: WorkspaceModuleResolver = {
    cwd: resolvedCwd,
    realCwd,
    createdAtMs: Date.now(),
    baseUrls,
    tsPaths,
    packages,
    packageNamesLongestFirst,
    fileToSpecifiers,
    fileExistsCache: existsCache,
    goModulePath,
    dirConfigCache: new Map<string, Promise<DirTsConfig | null>>(),
    dirConfigResolved: new Map<string, DirTsConfig | null>(),
    pyMarkerCache: new Map<string, Promise<PyDirMarkers>>(),
  };

  if (startGen === moduleGraphGeneration) {
    if (resolverCache.size >= RESOLVER_CACHE_MAX) {
      const oldest = resolverCache.keys().next().value;
      if (oldest !== undefined) resolverCache.delete(oldest);
    }
    resolverCache.set(cacheKey, resolver);
  }
  return resolver;
}

function parseNamedExportsList(rawBraces: string): string[] {
  const names: string[] = [];
  for (const part of rawBraces.split(",")) {
    const clean = part
      .trim()
      .replace(/^type\s+/, "")
      .trim();
    if (!clean) continue;
    const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(
      clean,
    );
    if (asMatch) {
      names.push(asMatch[1]!, asMatch[2]!);
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) {
      names.push(clean);
    }
  }
  return names;
}

/**
 * Extracts all import and re-export specifiers (relative + workspace package + alias)
 * from source text after stripping comments while preserving strings/regexes.
 */
export function extractModuleImportRefs(
  content: string,
  ext: string,
): ParsedImportRef[] {
  const refs: ParsedImportRef[] = [];
  const seenKey = new Set<string>();
  const pushRef = (
    spec: string,
    isReExport: boolean,
    exportedNames?: "*" | string[],
  ) => {
    const trimmed = spec.trim();
    if (!trimmed) return;
    const key = `${isReExport ? "E" : "I"}\0${trimmed}`;
    if (seenKey.has(key)) {
      if (isReExport && exportedNames) {
        const prev = refs.find((r) => r.isReExport && r.spec === trimmed);
        if (prev) {
          if (exportedNames === "*" || prev.exportedNames === "*") {
            prev.exportedNames = "*";
          } else {
            prev.exportedNames = [
              ...new Set([...(prev.exportedNames ?? []), ...exportedNames]),
            ];
          }
        }
      }
      return;
    }
    seenKey.add(key);
    refs.push({ spec: trimmed, isReExport, ...(exportedNames ? { exportedNames } : {}) });
  };

  if (ext === ".py" || ext === ".pyi") {
    // Strip `# ...` comments outside quotes for reliable multiline `from ... import (...)` parsing
    const pyClean = content.replace(/#[^\n]*/g, "");
    const addPyFromSubmodules = (modPath: string, rawNames: string) => {
      let added = 0;
      for (const part of rawNames.split(",")) {
        if (added >= 8) break;
        const clean = part.replace(/[()]/g, "").trim();
        const id = clean.split(/\s+as\s+/)[0]?.trim();
        if (id && /^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) {
          pushRef(`py:${modPath}/${id}`, false);
          added += 1;
        }
      }
    };
    // 1. Multiline & single-line `from <dots><mod> import (...)` or `from <dots><mod> import ...`
    for (const m of pyClean.matchAll(
      /^[ \t]*from\s+(\.*)([A-Za-z0-9_.]*)\s+import\s+(?:\(([\s\S]*?)\)|([^\n]+))/gm,
    )) {
      const dots = m[1] ?? "";
      const mod = m[2] ?? "";
      const importedList = m[3] ?? m[4] ?? "";
      if (dots.length > 0) {
        const pfx = dots.length === 1 ? "." : Array(dots.length - 1).fill("..").join("/");
        if (mod) {
          pushRef(`${pfx}/${mod.replace(/\./g, "/")}`, false);
        } else {
          for (const p of importedList.split(",")) {
            const id = p.trim().split(/\s+as\s+/)[0]?.trim();
            if (id && /^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) {
              pushRef(`${pfx}/${id}`, false);
            }
          }
        }
      } else if (mod) {
        const modPath = mod.replace(/\./g, "/");
        pushRef(`py:${modPath}`, false);
        addPyFromSubmodules(modPath, importedList);
      }
    }
    // 2. Absolute `import pkg.sub, other.mod as o`
    for (const m of pyClean.matchAll(/^[ \t]*import\s+([A-Za-z0-9_., \t]+)$/gm)) {
      for (const part of (m[1] ?? "").split(",")) {
        const mod = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (mod && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(mod)) {
          pushRef(`py:${mod.replace(/\./g, "/")}`, false);
        }
      }
    }
    return refs;
  }

  if (ext === ".go") {
    const goClean = stripCommentsPreservingStrings(content, false);
    for (const m of goClean.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
      for (const q of (m[1] ?? "").matchAll(/"([^"]+)"/g)) {
        if (q[1]) pushRef(`go:${q[1]}`, false);
      }
    }
    for (const m of goClean.matchAll(/^[ \t]*import\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/gm)) {
      if (m[1]) pushRef(`go:${m[1]}`, false);
    }
    return refs;
  }

  if (ext === ".rs") {
    const rsClean = stripCommentsPreservingStrings(content, false);
    for (const m of rsClean.matchAll(/^[ \t]*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm)) {
      if (m[1]) pushRef(`rs-mod:${m[1]}`, false);
    }
    for (const m of rsClean.matchAll(/\buse\s+(crate|super|self)::([A-Za-z0-9_:]+)/g)) {
      const rootKind = m[1]!;
      const segs = (m[2] ?? "").split("::").filter(Boolean);
      if (segs.length === 0) continue;
      if (rootKind === "crate") {
        pushRef(`rs-crate:${segs.slice(0, 2).join("/")}`, false);
        if (segs.length >= 1) pushRef(`rs-crate:${segs[0]!}`, false);
      } else if (rootKind === "super") {
        pushRef(`rs-super:${segs[0]!}`, false);
      } else {
        pushRef(`rs-mod:${segs[0]!}`, false);
      }
    }
    return refs;
  }

  const clean = stripCommentsPreservingStrings(content, JS_TS_EXTS.has(ext));

  // 1. Re-exports: `export * from '...'` and `export * as ns from '...'`
  for (const m of clean.matchAll(
    /\bexport\s+(?:type\s+)?\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?\s+from\s+['"]([^'"]+)['"]/g,
  )) {
    if (m[1]) pushRef(m[1], true, "*");
  }

  // 2. Named re-exports: `export [type] { a, b as c } from '...'`
  for (const m of clean.matchAll(
    /\bexport\s+(?:type\s+)?\{([^}]*)\}\s*from\s+['"]([^'"]+)['"]/g,
  )) {
    if (m[2]) {
      pushRef(m[2], true, parseNamedExportsList(m[1] ?? ""));
    }
  }

  // 3. Standard imports & side-effect imports & dynamic import() / require()
  for (const re of [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /^[ \t]*import\s+['"]([^'"]+)['"]/gm,
    /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /^[ \t]*@import\s+['"]([^'"]+)['"]/gm,
  ]) {
    for (const m of clean.matchAll(re)) {
      if (m[1] && !seenKey.has(`E\0${m[1].trim()}`)) {
        pushRef(m[1], false);
      }
    }
  }

  if (C_EXTS.has(ext)) {
    for (const m of clean.matchAll(/^[ \t]*#include\s+"([^"]+)"/gm)) {
      if (m[1]) pushRef(m[1].startsWith(".") ? m[1] : `./${m[1]}`, false);
    }
  }

  return refs;
}

function getDirTsConfig(
  dirAbs: string,
  resolver: WorkspaceModuleResolver,
  knownPosixFiles?: ReadonlySet<string>,
  knownCoversRoot?: boolean,
): Promise<DirTsConfig | null> {
  const key = normKey(dirAbs);
  const cached = resolver.dirConfigCache.get(key);
  if (cached) return cached;

  const promise = (async (): Promise<DirTsConfig | null> => {
    for (const cfgName of ["tsconfig.json", "jsconfig.json"]) {
      const cfgAbs = path.join(dirAbs, cfgName);
      if (knownPosixFiles && knownCoversRoot) {
        const relPosix = toPosixPath(path.relative(resolver.cwd, cfgAbs));
        if (!knownPosixFiles.has(relPosix)) continue;
      } else {
        const exists = await cachedIsRegFile(cfgAbs, resolver.fileExistsCache);
        if (!exists) continue;
      }
      const cfgRel = path.relative(resolver.cwd, cfgAbs);
      const loaded = await loadTsConfigPaths(
        resolver.cwd,
        resolver.realCwd,
        cfgRel,
        new Set<string>(),
        0,
        MAX_LOCAL_TSCONFIG_EXTENDS_DEPTH,
      );
      if (loaded.found) {
        const cfg: DirTsConfig = {
          configDirAbs: dirAbs,
          baseUrls: loaded.baseUrls,
          tsPaths: loaded.tsPaths,
        };
        resolver.dirConfigResolved.set(key, cfg);
        return cfg;
      }
    }
    resolver.dirConfigResolved.set(key, null);
    return null;
  })();

  if (resolver.dirConfigCache.size >= MAX_DIR_CONFIG_CACHE_ENTRIES) {
    const oldest = resolver.dirConfigCache.keys().next().value;
    if (oldest !== undefined) {
      resolver.dirConfigCache.delete(oldest);
      resolver.dirConfigResolved.delete(oldest);
    }
  }
  resolver.dirConfigCache.set(key, promise);
  return promise;
}

export async function warmNearestTsConfig(
  fromDirAbs: string,
  resolver: WorkspaceModuleResolver,
): Promise<void> {
  const rootKey = normKey(resolver.cwd);
  let dir = path.resolve(fromDirAbs);
  while (isInsideDir(resolver.cwd, dir) && normKey(dir) !== rootKey) {
    const cfg = await getDirTsConfig(dir, resolver);
    if (cfg) return;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

async function matchTsPathsAndBaseUrls(
  cleaned: string,
  tsPaths: readonly TsPathMapping[],
  baseUrls: readonly string[],
  resolver: WorkspaceModuleResolver,
  knownPosixFiles?: ReadonlySet<string>,
  knownCoversRoot?: boolean,
): Promise<string | null> {
  for (const mapping of tsPaths) {
    if (!mapping.hasWildcard) {
      if (cleaned !== mapping.prefix) continue;
      for (const target of mapping.targets) {
        const hit = await resolveFileFromBase(
          path.resolve(mapping.baseDirAbs, target),
          resolver.cwd,
          resolver.fileExistsCache,
          knownPosixFiles,
          knownCoversRoot,
        );
        if (hit) return hit;
      }
    } else if (
      cleaned.startsWith(mapping.prefix) &&
      cleaned.endsWith(mapping.suffix) &&
      cleaned.length >= mapping.prefix.length + mapping.suffix.length
    ) {
      const captured = cleaned.slice(
        mapping.prefix.length,
        mapping.suffix.length > 0 ? cleaned.length - mapping.suffix.length : undefined,
      );
      for (const target of mapping.targets) {
        const substituted = target.replace("*", captured);
        const hit = await resolveFileFromBase(
          path.resolve(mapping.baseDirAbs, substituted),
          resolver.cwd,
          resolver.fileExistsCache,
          knownPosixFiles,
          knownCoversRoot,
        );
        if (hit) return hit;
      }
    }
  }

  for (const baseUrlAbs of baseUrls) {
    const hit = await resolveFileFromBase(
      path.resolve(baseUrlAbs, cleaned),
      resolver.cwd,
      resolver.fileExistsCache,
      knownPosixFiles,
      knownCoversRoot,
    );
    if (hit) return hit;
  }

  return null;
}

function getPyDirMarkers(
  dirAbs: string,
  resolver: WorkspaceModuleResolver,
  knownPosixFiles?: ReadonlySet<string>,
  knownCoversRoot?: boolean,
): Promise<PyDirMarkers> {
  const key = normKey(dirAbs);
  const cached = resolver.pyMarkerCache.get(key);
  if (cached) return cached;

  const promise = (async (): Promise<PyDirMarkers> => {
    const checkFile = async (name: string): Promise<boolean> => {
      const cand = path.join(dirAbs, name);
      if (knownPosixFiles && knownCoversRoot) {
        return knownPosixFiles.has(toPosixPath(path.relative(resolver.cwd, cand)));
      }
      return cachedIsRegFile(cand, resolver.fileExistsCache);
    };
    const [hasPyproject, hasSetup, hasSrcDir] = await Promise.all([
      checkFile("pyproject.toml"),
      checkFile("setup.py"),
      fs
        .stat(path.join(dirAbs, "src"))
        .then((s) => s.isDirectory(), () => false),
    ]);
    return {
      hasProjectFile: hasPyproject || hasSetup,
      hasSrcDir,
    };
  })();

  if (resolver.pyMarkerCache.size >= MAX_PY_MARKER_CACHE_ENTRIES) {
    const oldest = resolver.pyMarkerCache.keys().next().value;
    if (oldest !== undefined) resolver.pyMarkerCache.delete(oldest);
  }
  resolver.pyMarkerCache.set(key, promise);
  return promise;
}

async function getPythonAncestorRoots(
  fromDirAbs: string,
  resolver: WorkspaceModuleResolver,
  knownPosixFiles?: ReadonlySet<string>,
  knownCoversRoot?: boolean,
): Promise<string[]> {
  const roots: string[] = [];
  const seen = new Set<string>();
  const addRoot = (dirAbs: string) => {
    if (!isInsideDir(resolver.cwd, dirAbs)) return;
    const k = normKey(dirAbs);
    if (!seen.has(k)) {
      seen.add(k);
      roots.push(dirAbs);
    }
  };

  const rootKey = normKey(resolver.cwd);
  let dir = path.resolve(fromDirAbs);
  while (isInsideDir(resolver.cwd, dir)) {
    const isRoot = normKey(dir) === rootKey;
    if (!isRoot && path.basename(dir).toLowerCase() === "src") {
      addRoot(dir);
    }
    const markers = await getPyDirMarkers(dir, resolver, knownPosixFiles, knownCoversRoot);
    if (markers.hasProjectFile || isRoot) {
      if (markers.hasSrcDir) addRoot(path.join(dir, "src"));
      addRoot(dir);
    }
    if (isRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  addRoot(resolver.cwd);
  return roots;
}

function normalizePythonModuleSpec(cleaned: string, fromExt?: string): string | null {
  if (cleaned.startsWith(".") || cleaned.startsWith("@") || cleaned.startsWith("/")) {
    return null;
  }
  if (cleaned.includes("/")) {
    return /^[A-Za-z_][A-Za-z0-9_]*(?:\/[A-Za-z_][A-Za-z0-9_]*)*(?:\.pyi?)?$/.test(cleaned)
      ? cleaned
      : null;
  }
  if (cleaned.endsWith(".py") || cleaned.endsWith(".pyi")) {
    return /^[A-Za-z_][A-Za-z0-9_]*\.pyi?$/.test(cleaned) ? cleaned : null;
  }
  const ext = path.extname(cleaned).toLowerCase();
  if (ext && fromExt !== ".py" && fromExt !== ".pyi" && (JS_TS_EXTS.has(ext) || ext === ".json" || ext === ".css" || ext === ".scss")) {
    return null;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(cleaned)) {
    return cleaned.replace(/\./g, "/");
  }
  return null;
}

/**
 * Resolves a module specifier (relative, workspace package, nearest or root tsconfig path/baseUrl,
 * or Python ancestor-root module) to an absolute path strictly inside `resolver.cwd`.
 */
export async function resolveModuleSpecifier(
  spec: string,
  fromDirAbs: string,
  resolver: WorkspaceModuleResolver,
  knownPosixFiles?: ReadonlySet<string>,
  knownCoversRoot?: boolean,
  fromExt?: string,
): Promise<string | null> {
  const cleaned = spec.trim().replace(/[?#].*$/, "");
  if (!cleaned) return null;

  // 0a. Absolute Python local module (`py:pkg/sub`) via ancestor-root resolution
  if (cleaned.startsWith("py:")) {
    const modRel = cleaned.slice(3);
    const pyRoots = await getPythonAncestorRoots(
      fromDirAbs,
      resolver,
      knownPosixFiles,
      knownCoversRoot,
    );
    for (const pyRoot of pyRoots) {
      const hit = await resolvePythonFileFromBase(
        path.resolve(pyRoot, modRel),
        resolver.cwd,
        resolver.fileExistsCache,
        knownPosixFiles,
        knownCoversRoot,
      );
      if (hit) return hit;
    }
    return null;
  }

  // 0b. Internal Go package (`go:<modulePath>/<pkgRel>`)
  if (cleaned.startsWith("go:")) {
    const goPath = cleaned.slice(3);
    const mod = resolver.goModulePath;
    if (!mod || (!goPath.startsWith(`${mod}/`) && goPath !== mod)) return null;
    const pkgRel = goPath === mod ? "" : goPath.slice(mod.length + 1);
    const pkgBase = pkgRel ? path.posix.basename(pkgRel) : "";
    const prefix = pkgRel ? `${pkgRel}/` : "";
    if (knownPosixFiles) {
      let fallbackGo: string | null = null;
      for (const f of knownPosixFiles) {
        if (!f.endsWith(".go") || f.endsWith("_test.go")) continue;
        if (prefix ? !f.startsWith(prefix) : f.includes("/")) continue;
        const rest = prefix ? f.slice(prefix.length) : f;
        if (rest.includes("/")) continue;
        if (pkgBase && rest === `${pkgBase}.go`) return path.resolve(resolver.cwd, f);
        if (!fallbackGo || f < fallbackGo) fallbackGo = f;
      }
      if (fallbackGo) return path.resolve(resolver.cwd, fallbackGo);
    }
    const pkgDirAbs = pkgRel ? path.resolve(resolver.cwd, pkgRel) : resolver.cwd;
    if (!isInsideDir(resolver.cwd, pkgDirAbs)) return null;
    if (pkgBase) {
      const primary = path.join(pkgDirAbs, `${pkgBase}.go`);
      if (await cachedIsRegFile(primary, resolver.fileExistsCache)) return primary;
    }
    return null;
  }

  // 0c. Rust local modules (`rs-mod:`, `rs-super:`, `rs-crate:`)
  if (cleaned.startsWith("rs-mod:") || cleaned.startsWith("rs-super:") || cleaned.startsWith("rs-crate:")) {
    const tryRustBase = async (baseAbs: string): Promise<string | null> => {
      if (!isInsideDir(resolver.cwd, baseAbs)) return null;
      for (const cand of [`${baseAbs}.rs`, path.join(baseAbs, "mod.rs")]) {
        if (!isInsideDir(resolver.cwd, cand)) continue;
        if (knownPosixFiles) {
          const relPosix = toPosixPath(path.relative(resolver.cwd, cand));
          if (knownPosixFiles.has(relPosix)) return cand;
          if (knownCoversRoot) continue;
        }
        if (await cachedIsRegFile(cand, resolver.fileExistsCache)) return cand;
      }
      return null;
    };
    if (cleaned.startsWith("rs-mod:")) {
      const name = cleaned.slice(7);
      return tryRustBase(path.resolve(fromDirAbs, name));
    }
    if (cleaned.startsWith("rs-super:")) {
      const name = cleaned.slice(9);
      return tryRustBase(path.resolve(fromDirAbs, "..", name));
    }
    const crateRel = cleaned.slice(9);
    let cur = fromDirAbs;
    for (let depth = 0; depth < 8 && isInsideDir(resolver.cwd, cur); depth++) {
      if (path.basename(cur) === "src") {
        const hit = await tryRustBase(path.resolve(cur, crateRel));
        if (hit) return hit;
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return tryRustBase(path.resolve(resolver.cwd, "src", crateRel));
  }

  // 1. Relative specifier
  if (cleaned.startsWith(".")) {
    return resolveFileFromBase(
      path.resolve(fromDirAbs, cleaned),
      resolver.cwd,
      resolver.fileExistsCache,
      knownPosixFiles,
      knownCoversRoot,
    );
  }

  const isPythonFile = fromExt === ".py" || fromExt === ".pyi";

  // 2. Workspace package specifier (e.g. @uchitopia/math-core or @uchitopia/math-core/shell)
  if (!isPythonFile) {
    for (const pkgName of resolver.packageNamesLongestFirst) {
      if (cleaned !== pkgName && !cleaned.startsWith(`${pkgName}/`)) continue;
      const pkg = resolver.packages.get(pkgName)!;
      const subpath = cleaned === pkgName ? "." : `./${cleaned.slice(pkgName.length + 1)}`;

      // 2a. Exact export match (try ordered condition targets until one exists on disk)
      for (const exp of pkg.exports) {
        if (!exp.hasWildcard && exp.subpath === subpath) {
          for (const tpl of exp.targetTemplates) {
            const hit = await resolveFileFromBase(
              path.resolve(pkg.dirAbs, tpl),
              resolver.cwd,
              resolver.fileExistsCache,
              knownPosixFiles,
              knownCoversRoot,
            );
            if (hit) return hit;
          }
        }
      }

      // 2b. Wildcard export match (e.g. "./gen/*": "./src/gen/*.ts")
      for (const exp of pkg.exports) {
        if (!exp.hasWildcard) continue;
        if (
          subpath.startsWith(exp.prefix) &&
          subpath.endsWith(exp.suffix) &&
          subpath.length >= exp.prefix.length + exp.suffix.length
        ) {
          const captured = subpath.slice(
            exp.prefix.length,
            exp.suffix.length > 0 ? subpath.length - exp.suffix.length : undefined,
          );
          for (const tpl of exp.targetTemplates) {
            const wc = parseWildcardPattern(tpl);
            if (!wc.hasWildcard) continue;
            const mapped = `${wc.prefix}${captured}${wc.suffix}`;
            const hit = await resolveFileFromBase(
              path.resolve(pkg.dirAbs, mapped),
              resolver.cwd,
              resolver.fileExistsCache,
              knownPosixFiles,
              knownCoversRoot,
            );
            if (hit) return hit;
          }
        }
      }

      // 2c. Root package fallback (main/module/src/index)
      if (subpath === "." && pkg.mainRel) {
        return path.resolve(resolver.cwd, pkg.mainRel);
      }

      // 2d. Direct subpath inside package dir or pkg/src/
      if (subpath !== ".") {
        const subRel = subpath.slice(2);
        const direct = await resolveFileFromBase(
          path.resolve(pkg.dirAbs, subRel),
          resolver.cwd,
          resolver.fileExistsCache,
          knownPosixFiles,
          knownCoversRoot,
        );
        if (direct) return direct;
        const inSrc = await resolveFileFromBase(
          path.resolve(pkg.dirAbs, "src", subRel),
          resolver.cwd,
          resolver.fileExistsCache,
          knownPosixFiles,
          knownCoversRoot,
        );
        if (inSrc) return inSrc;
      }
      return null;
    }

    // 3. Nearest-config walk-up (package-level tsconfig.json / jsconfig.json strictly below cwd)
    const rootKey = normKey(resolver.cwd);
    let dir = path.resolve(fromDirAbs);
    while (isInsideDir(resolver.cwd, dir) && normKey(dir) !== rootKey) {
      const dirCfg = await getDirTsConfig(dir, resolver, knownPosixFiles, knownCoversRoot);
      if (dirCfg) {
        const localHit = await matchTsPathsAndBaseUrls(
          cleaned,
          dirCfg.tsPaths,
          dirCfg.baseUrls,
          resolver,
          knownPosixFiles,
          knownCoversRoot,
        );
        if (localHit) return localHit;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    // 4. Root tsconfig / jsconfig paths & baseUrl fallback
    const rootHit = await matchTsPathsAndBaseUrls(
      cleaned,
      resolver.tsPaths,
      resolver.baseUrls,
      resolver,
      knownPosixFiles,
      knownCoversRoot,
    );
    if (rootHit) return rootHit;
  }

  // 5. Python ancestor-root resolution (src/, pyproject.toml, setup.py, repo root)
  if (isPythonFile || fromExt === undefined) {
    const pyRel = normalizePythonModuleSpec(cleaned, fromExt);
    if (pyRel) {
      const pyRoots = await getPythonAncestorRoots(
        fromDirAbs,
        resolver,
        knownPosixFiles,
        knownCoversRoot,
      );
      for (const pyRoot of pyRoots) {
        const hit = await resolvePythonFileFromBase(
          path.resolve(pyRoot, pyRel),
          resolver.cwd,
          resolver.fileExistsCache,
          knownPosixFiles,
          knownCoversRoot,
        );
        if (hit) return hit;
      }
    }
  }

  return null;
}

/**
 * Computes workspace package / tsconfig alias specifiers that map directly to `relTargetPosix`.
 */
export function getReverseAliasSpecifiers(
  relTargetPosix: string,
  resolver: WorkspaceModuleResolver,
): string[] {
  const out = new Set<string>(resolver.fileToSpecifiers.get(relTargetPosix) ?? []);
  const targetAbs = path.resolve(resolver.cwd, relTargetPosix);

  // Check wildcard exports of the owning workspace package
  for (const pkg of resolver.packages.values()) {
    if (!isInsideDir(pkg.dirAbs, targetAbs)) continue;
    const relInPkg = `./${toPosixPath(path.relative(pkg.dirAbs, targetAbs))}`;
    for (const exp of pkg.exports) {
      if (!exp.hasWildcard) continue;
      const tryMatchTemplate = (candidate: string) => {
        if (
          candidate.startsWith(exp.targetPrefix) &&
          candidate.endsWith(exp.targetSuffix) &&
          candidate.length >= exp.targetPrefix.length + exp.targetSuffix.length
        ) {
          const mid = candidate.slice(
            exp.targetPrefix.length,
            exp.targetSuffix.length > 0
              ? candidate.length - exp.targetSuffix.length
              : undefined,
          );
          const sub = `${exp.prefix}${mid}${exp.suffix}`.replace(/^\.\//, "");
          out.add(`${pkg.name}/${sub}`);
        }
      };
      tryMatchTemplate(relInPkg);
      // Also match extensionless target templates (e.g. "./src/gen/*")
      const noExt = relInPkg.replace(/\.[^/.]+$/, "");
      if (noExt !== relInPkg) tryMatchTemplate(noExt);
    }
  }

  // Collect tsconfig paths from any cached ancestor package config plus root config
  const allTsPaths: TsPathMapping[] = [];
  const rootKey = normKey(resolver.cwd);
  let ancDir = path.dirname(targetAbs);
  while (isInsideDir(resolver.cwd, ancDir) && normKey(ancDir) !== rootKey) {
    const dirCfg = resolver.dirConfigResolved.get(normKey(ancDir));
    if (dirCfg) allTsPaths.push(...dirCfg.tsPaths);
    const parent = path.dirname(ancDir);
    if (parent === ancDir) break;
    ancDir = parent;
  }
  allTsPaths.push(...resolver.tsPaths);

  // Check exact & wildcard tsconfig paths (e.g. "@app/*": ["src/*"])
  for (const mapping of allTsPaths) {
    if (!isInsideDir(mapping.baseDirAbs, targetAbs)) continue;
    const relFromBase = toPosixPath(path.relative(mapping.baseDirAbs, targetAbs));
    const noExt = relFromBase.replace(/\.[^/.]+$/, "");
    if (!mapping.hasWildcard) {
      if (!mapping.prefix) continue;
      for (const target of mapping.targets) {
        const normTgt = target.replace(/^\.\//, "").replace(/\.[^/.]+$/, "");
        if (
          normTgt === noExt ||
          normTgt === relFromBase ||
          (noExt.endsWith("/index") && normTgt === noExt.slice(0, -"/index".length))
        ) {
          out.add(mapping.prefix);
          break;
        }
      }
      continue;
    }
    for (const target of mapping.targets) {
      const tgtWc = parseWildcardPattern(target.replace(/^\.\//, ""));
      if (!tgtWc.hasWildcard) continue;
      const tryCandidate = (cand: string) => {
        if (
          cand.startsWith(tgtWc.prefix) &&
          cand.endsWith(tgtWc.suffix) &&
          cand.length >= tgtWc.prefix.length + tgtWc.suffix.length
        ) {
          const mid = cand.slice(
            tgtWc.prefix.length,
            tgtWc.suffix.length > 0 ? cand.length - tgtWc.suffix.length : undefined,
          );
          out.add(`${mapping.prefix}${mid}${mapping.suffix}`);
        }
      };
      tryCandidate(noExt);
      if (noExt.endsWith("/index")) {
        tryCandidate(noExt.slice(0, -"/index".length));
      }
      tryCandidate(relFromBase);
    }
  }

  return [...out];
}

/**
 * Checks whether a single file re-exports from `targetAbs` (barrel file), and optionally
 * verifies whether it re-exports at least one of `symbolNames`.
 */
export async function checkBarrelReExport(
  barrelAbs: string,
  targetAbs: string,
  resolver: WorkspaceModuleResolver,
  symbolNames?: readonly string[],
): Promise<boolean> {
  try {
    const st = await fs.stat(barrelAbs);
    if (!st.isFile() || st.size > 512 * 1024) return false;
    const buf = await fs.readFile(barrelAbs);
    if (isLikelyBinary(buf)) return false;
    const refs = extractModuleImportRefs(
      buf.toString("utf8"),
      path.extname(barrelAbs).toLowerCase(),
    );
    const fromDir = path.dirname(barrelAbs);
    const normTarget = normKey(targetAbs);
    for (const ref of refs) {
      if (!ref.isReExport) continue;
      const resolved = await resolveModuleSpecifier(ref.spec, fromDir, resolver);
      if (!resolved || normKey(resolved) !== normTarget) continue;
      if (!symbolNames || symbolNames.length === 0) return true;
      if (ref.exportedNames === "*") return true;
      if (
        Array.isArray(ref.exportedNames) &&
        symbolNames.some((s) => ref.exportedNames!.includes(s))
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Extracts local aliases bound to `targetSymbols` via `import { sym as alias }` or
 * `import * as ns` in a JS/TS importer file so impact analysis catches aliased calls.
 */
export function extractLocalAliasesForSymbols(
  content: string,
  targetSymbols: readonly string[],
): { aliases: string[]; namespaces: string[] } {
  const symSet = new Set(targetSymbols);
  const aliases = new Set<string>();
  const namespaces = new Set<string>();
  const clean = stripCommentsPreservingStrings(content, true);

  for (const m of clean.matchAll(/\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s+['"][^'"]+['"]/g)) {
    for (const part of (m[1] ?? "").split(",")) {
      const trimmed = part.trim().replace(/^type\s+/, "").trim();
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(
        trimmed,
      );
      if (asMatch && symSet.has(asMatch[1]!)) {
        aliases.add(asMatch[2]!);
      }
    }
  }
  for (const m of clean.matchAll(/\bimport\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"][^'"]+['"]/g)) {
    if (m[1]) namespaces.add(m[1]);
  }
  return { aliases: [...aliases], namespaces: [...namespaces] };
}

async function readHeaderText(absPath: string, size: number): Promise<string | null> {
  const base = path.basename(absPath).toLowerCase();
  const ext = path.extname(base);
  const limit =
    ext === ".vue" || ext === ".svelte" || ext === ".astro"
      ? SFC_HEADER_READ_BYTES
      : base.startsWith("index.")
        ? BARREL_HEADER_READ_BYTES
        : HEADER_READ_BYTES;
  const bytesToRead = Math.min(size, limit);
  if (bytesToRead <= 0) return "";
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(absPath, "r");
    const buf = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await fh.read(buf, 0, bytesToRead, 0);
    const slice = bytesRead < bytesToRead ? buf.subarray(0, bytesRead) : buf;
    if (isLikelyBinary(slice)) return null;
    return slice.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function getCachedFileImportHeader(
  absPath: string,
): Promise<CachedImportHeader | null> {
  const key = normKey(absPath);
  const st = await fs.stat(absPath).catch(() => null);
  if (!st || !st.isFile()) return null;

  const ino = typeof st.ino === "number" ? st.ino : 0;
  const dev = typeof st.dev === "number" ? st.dev : 0;
  const existing = importHeaderCache.get(key);
  if (
    existing &&
    existing.mtimeMs === st.mtimeMs &&
    existing.ctimeMs === st.ctimeMs &&
    existing.size === st.size &&
    (existing.ino === 0 || existing.ino === ino) &&
    (existing.dev === 0 || existing.dev === dev)
  ) {
    importHeaderCache.delete(key);
    importHeaderCache.set(key, existing);
    return existing;
  }

  const text = await readHeaderText(absPath, st.size);
  if (text === null) return null;
  const ext = path.extname(absPath).toLowerCase();
  const refs = extractModuleImportRefs(text, ext);
  const isBarrel =
    refs.some((r) => r.isReExport) &&
    (path.basename(absPath).toLowerCase().startsWith("index.") ||
      refs.filter((r) => r.isReExport).length >= 2);

  const entry: CachedImportHeader = {
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    ino,
    dev,
    refs,
    isBarrel,
  };
  if (importHeaderCache.has(key)) {
    importHeaderCache.delete(key);
  } else if (importHeaderCache.size >= IMPORT_HEADER_CACHE_MAX) {
    const oldest = importHeaderCache.keys().next().value;
    if (oldest !== undefined) importHeaderCache.delete(oldest);
  }
  importHeaderCache.set(key, entry);
  return entry;
}

export interface BuildImportGraphOptions {
  maxFiles?: number;
  timeoutMs?: number;
  dirCache?: Map<string, Promise<WalkDirEntry[] | null>>;
}

/**
 * Builds (or returns cached) in-memory directed import graph (`importer -> imported`)
 * using header-only reads (first 4 KB per file) + WorkspaceModuleResolver.
 */
export async function getOrBuildWorkspaceImportGraph(
  cwd: string,
  searchRoot: string,
  options: BuildImportGraphOptions = {},
): Promise<WorkspaceImportGraph> {
  const resolvedCwd = path.resolve(cwd);
  const resolvedRoot = path.resolve(searchRoot);
  const cacheKey = `${normKey(resolvedCwd)}\0${normKey(resolvedRoot)}`;
  const cached = importGraphCache.get(cacheKey);
  if (cached) {
    const ttl = cached.timedOut ? TIMED_OUT_GRAPH_CACHE_TTL_MS : IMPORT_GRAPH_CACHE_TTL_MS;
    if (Date.now() - cached.createdAtMs <= ttl) {
      return cached;
    }
    importGraphCache.delete(cacheKey);
  }

  const startGen = moduleGraphGeneration;
  const inFlight = inFlightImportGraphs.get(cacheKey);
  if (inFlight && inFlight.gen === startGen) {
    return inFlight.promise;
  }

  const buildPromise = (async (): Promise<WorkspaceImportGraph> => {
    const timeoutMs = Math.max(25, options.timeoutMs ?? 5_500);
    const deadline = Date.now() + timeoutMs;
    const maxFiles = Math.min(options.maxFiles ?? 25_000, 30_000);

    const [resolver, walked, realSearchRoot] = await Promise.all([
      getWorkspaceModuleResolver(resolvedCwd),
      walkFiles(resolvedRoot, {
        maxFiles,
        maxDirs: 20_000,
        timeoutMs: Math.min(timeoutMs, Math.max(25, Math.floor(timeoutMs * 0.45))),
        dirCache: options.dirCache,
        respectGitignore: true,
        ignoreBoundaryRoot: resolvedCwd,
      }),
      fs.realpath(resolvedRoot).catch(() => resolvedRoot),
    ]);

    const rootRelPrefix = toPosixPath(path.relative(resolvedCwd, resolvedRoot));
    const codeFiles: string[] = [];
    const knownPosixFiles = new Set<string>();
    for (const relInRoot of walked.files) {
      const relPosix =
        rootRelPrefix && rootRelPrefix !== "."
          ? `${rootRelPrefix}/${relInRoot}`
          : relInRoot;
      knownPosixFiles.add(relPosix);
      const ext = path.extname(relPosix).toLowerCase();
      if (GRAPH_CODE_EXTS.has(ext)) {
        codeFiles.push(relPosix);
      }
    }

    const coversFullWorkspace =
      normKey(resolvedRoot) === normKey(resolvedCwd) &&
      !walked.truncated &&
      !walked.timedOut &&
      !walked.dirsTruncated;

    const outEdges = new Map<string, string[]>();
    const inEdges = new Map<string, string[]>();
    const barrels = new Set<string>();
    let timedOut = Boolean(walked.timedOut);

    let nextIdx = 0;
    const concurrency = Math.min(16, Math.max(1, codeFiles.length));
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (nextIdx < codeFiles.length) {
          if (Date.now() >= deadline) {
            timedOut = true;
            return;
          }
          const relFile = codeFiles[nextIdx++]!;
          const absFile = path.resolve(resolvedCwd, relFile);
          const header = await getCachedFileImportHeader(absFile);
          if (!header) continue;
          if (header.isBarrel) barrels.add(relFile);
          if (header.refs.length === 0) continue;

          const fromDir = path.dirname(absFile);
          const fromExt = path.extname(relFile).toLowerCase();
          const targets = new Set<string>();
          for (const ref of header.refs) {
            const targetAbs = await resolveModuleSpecifier(
              ref.spec,
              fromDir,
              resolver,
              knownPosixFiles,
              coversFullWorkspace,
              fromExt,
            );
            if (!targetAbs) continue;
            const targetRel = toPosixPath(path.relative(resolvedCwd, targetAbs));
            if (targetRel && targetRel !== relFile) {
              targets.add(targetRel);
            }
          }
          if (targets.size > 0) {
            const targetList = [...targets];
            outEdges.set(relFile, targetList);
            for (const tgt of targetList) {
              let incoming = inEdges.get(tgt);
              if (!incoming) {
                incoming = [];
                inEdges.set(tgt, incoming);
              }
              incoming.push(relFile);
            }
          }
        }
      }),
    );

    const graph: WorkspaceImportGraph = {
      cwd: resolvedCwd,
      realCwd: resolver.realCwd,
      searchRoot: resolvedRoot,
      realSearchRoot,
      createdAtMs: Date.now(),
      files: codeFiles,
      outEdges,
      inEdges,
      barrels,
      truncated: walked.truncated,
      timedOut,
    };

    // Cache both clean graphs (10s TTL) and timed-out graphs (30s negative cache so >25k-file repos
    // do not repeat 5.5s timeouts on consecutive calls) unless invalidated mid-build.
    if (startGen === moduleGraphGeneration) {
      if (importGraphCache.size >= IMPORT_GRAPH_CACHE_MAX) {
        const oldest = importGraphCache.keys().next().value;
        if (oldest !== undefined) importGraphCache.delete(oldest);
      }
      importGraphCache.set(cacheKey, graph);
    }
    return graph;
  })();

  inFlightImportGraphs.set(cacheKey, { gen: startGen, promise: buildPromise });
  try {
    return await buildPromise;
  } finally {
    const cur = inFlightImportGraphs.get(cacheKey);
    if (cur && cur.promise === buildPromise) {
      inFlightImportGraphs.delete(cacheKey);
    }
  }
}

/**
 * Runs 20-iteration bidirectional Personalized PageRank over the import graph:
 * 75% weight along forward import edges (`u -> v`, surfacing core contracts/utilities)
 * + 25% weight along reverse edges (`v -> u`, surfacing orchestrators/consumers of seeds).
 */
export function computeImportPageRank(
  graph: WorkspaceImportGraph,
  options: {
    seeds?: ReadonlySet<string>;
    iterations?: number;
    damping?: number;
    excludeTests?: boolean;
    isTestFile?: (rel: string) => boolean;
  } = {},
): Map<string, number> {
  const damping = options.damping ?? 0.85;
  const iterations = options.iterations ?? 20;
  const forwardWeight = 0.75;
  const reverseWeight = 0.25;
  const isTest = options.excludeTests && options.isTestFile ? options.isTestFile : null;

  const nodeSet = new Set<string>();
  for (const f of graph.files) {
    if (isTest && isTest(f)) continue;
    nodeSet.add(f);
  }
  for (const targets of graph.outEdges.values()) {
    for (const t of targets) {
      if (isTest && isTest(t)) continue;
      nodeSet.add(t);
    }
  }
  const nodes = [...nodeSet];
  const n = nodes.length;
  const scores = new Map<string, number>();
  if (n === 0) return scores;

  const nodeIndex = new Map<string, number>();
  for (let i = 0; i < n; i++) nodeIndex.set(nodes[i]!, i);

  const outIdx: number[][] = new Array(n);
  const inIdx: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const raw = graph.outEdges.get(nodes[i]!);
    if (!raw || raw.length === 0) {
      outIdx[i] = [];
      continue;
    }
    const list: number[] = [];
    for (const tgt of raw) {
      const j = nodeIndex.get(tgt);
      if (j !== undefined && j !== i) {
        list.push(j);
        inIdx[j]!.push(i);
      }
    }
    outIdx[i] = list;
  }

  const personal = new Float64Array(n);
  const validSeeds: number[] = [];
  if (options.seeds && options.seeds.size > 0) {
    for (const s of options.seeds) {
      const idx = nodeIndex.get(s);
      if (idx !== undefined) validSeeds.push(idx);
    }
  }
  if (validSeeds.length > 0) {
    const seedWeight = 0.8 / validSeeds.length;
    const baseWeight = 0.2 / n;
    for (let i = 0; i < n; i++) personal[i] = baseWeight;
    for (const idx of validSeeds) personal[idx]! += seedWeight;
  } else {
    const u = 1 / n;
    for (let i = 0; i < n; i++) personal[i] = u;
  }

  let rank = new Float64Array(n);
  let next = new Float64Array(n);
  for (let i = 0; i < n; i++) rank[i] = personal[i]!;

  for (let iter = 0; iter < iterations; iter++) {
    next.fill(0);
    let danglingSum = 0;
    for (let i = 0; i < n; i++) {
      const outs = outIdx[i]!;
      const ins = inIdx[i]!;
      if (outs.length === 0 && ins.length === 0) {
        danglingSum += rank[i]!;
        continue;
      }
      const r = damping * rank[i]!;
      if (outs.length > 0 && ins.length > 0) {
        const fShare = (r * forwardWeight) / outs.length;
        for (let k = 0; k < outs.length; k++) next[outs[k]!]! += fShare;
        const bShare = (r * reverseWeight) / ins.length;
        for (let k = 0; k < ins.length; k++) next[ins[k]!]! += bShare;
      } else if (outs.length > 0) {
        const share = r / outs.length;
        for (let k = 0; k < outs.length; k++) next[outs[k]!]! += share;
      } else {
        const share = r / ins.length;
        for (let k = 0; k < ins.length; k++) next[ins[k]!]! += share;
      }
    }
    const teleportBase = 1 - damping + damping * danglingSum;
    for (let i = 0; i < n; i++) {
      next[i]! += teleportBase * personal[i]!;
    }
    const tmp = rank;
    rank = next;
    next = tmp;
  }

  for (let i = 0; i < n; i++) {
    scores.set(nodes[i]!, rank[i]!);
  }
  return scores;
}
