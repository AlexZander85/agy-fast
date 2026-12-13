import { promises as fs, type Stats } from "node:fs";
import path from "node:path";
import type { SymbolEntry } from "../tools/outliners/types.js";
import { clearDeltaCache } from "./delta-cache.js";
import { walkFiles, type TextFileEncoding } from "./fs-utils.js";
import { invalidateModuleGraphCaches } from "./module-graph.js";
import { isTsAstDisabled } from "./ts-ast-loader.js";

export const OUTLINE_CACHE_MAX_ENTRIES = 256;
export const FILE_INDEX_CACHE_MAX_WORKSPACES = 4;
export const FILE_INDEX_CACHE_TTL_MS = 5_000;
export const FILE_INDEX_MAX_FILES = 15_000;
export const FILE_INDEX_MAX_DIRS = 2_000;

export interface CachedOutlineEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  dev: number;
  lineCount: number;
  encoding: TextFileEncoding;
  symbols: SymbolEntry[];
  tsAstDisabled?: boolean;
}

export interface CachedFileIndex {
  rootDir: string;
  realRootDir?: string;
  includeHidden: boolean;
  respectGitignore?: boolean;
  files: string[];
  truncated: boolean;
  timedOut: boolean;
  dirsTruncated: boolean;
  createdAtMs: number;
}

const outlineCache = new Map<string, CachedOutlineEntry>();
const fileIndexCache = new Map<string, CachedFileIndex>();
const inFlightFileIndex = new Map<string, Promise<CachedFileIndex>>();
const workspaceEpochs = new Map<string, number>();
const MAX_TRACKED_EPOCHS = 64;
let fileIndexGeneration = 0;

function normalizeCachePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeInvalidationPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

export function getWorkspaceFileIndexGeneration(): number {
  return fileIndexGeneration;
}

/**
 * Returns the current monotonic invalidation epoch for `cwd` (0 initially).
 */
export function getWorkspaceEpoch(cwd: string): number {
  const key = normalizeInvalidationPath(cwd);
  return workspaceEpochs.get(key) ?? 0;
}

function evictFileIndexCacheForRoot(normRootTarget: string): void {
  for (const [key, entry] of fileIndexCache.entries()) {
    const normRoot = normalizeInvalidationPath(entry.rootDir);
    const normRealRoot = entry.realRootDir
      ? normalizeInvalidationPath(entry.realRootDir)
      : null;
    if (
      isPathUnderRoot(normRootTarget, normRoot) ||
      isPathUnderRoot(normRoot, normRootTarget) ||
      (normRealRoot !== null &&
        (isPathUnderRoot(normRootTarget, normRealRoot) ||
          isPathUnderRoot(normRealRoot, normRootTarget)))
    ) {
      fileIndexCache.delete(key);
    }
  }
}

/**
 * Monotonically advances the invalidation epoch for `cwd` (and any tracked
 * ancestor/descendant roots) and drops cached file indexes for that root so
 * concurrent in-flight scans started under an older epoch cannot write back
 * stale snapshots.
 */
export function bumpWorkspaceEpoch(cwd: string): number {
  const normCwd = normalizeInvalidationPath(cwd);
  const next = (workspaceEpochs.get(normCwd) ?? 0) + 1;
  if (!workspaceEpochs.has(normCwd) && workspaceEpochs.size >= MAX_TRACKED_EPOCHS) {
    const oldest = workspaceEpochs.keys().next().value;
    if (oldest !== undefined) {
      workspaceEpochs.delete(oldest);
    }
  }
  workspaceEpochs.delete(normCwd);
  workspaceEpochs.set(normCwd, next);

  for (const [trackedRoot, trackedEpoch] of [...workspaceEpochs.entries()]) {
    if (trackedRoot === normCwd) continue;
    if (
      isPathUnderRoot(normCwd, trackedRoot) ||
      isPathUnderRoot(trackedRoot, normCwd)
    ) {
      workspaceEpochs.set(trackedRoot, trackedEpoch + 1);
    }
  }
  evictFileIndexCacheForRoot(normCwd);
  return next;
}

function fileIndexKey(
  rootDir: string,
  includeHidden: boolean,
  respectGitignore = false,
): string {
  return `${normalizeCachePath(rootDir)}\0${includeHidden ? "1" : "0"}\0${respectGitignore ? "1" : "0"}`;
}

function statMatchesOutline(stat: Stats, entry: CachedOutlineEntry): boolean {
  if (
    stat.mtimeMs !== entry.mtimeMs ||
    stat.ctimeMs !== entry.ctimeMs ||
    stat.size !== entry.size
  ) {
    return false;
  }
  if (entry.ino !== 0 && stat.ino !== entry.ino) return false;
  if (entry.dev !== 0 && stat.dev !== entry.dev) return false;
  if ((entry.tsAstDisabled ?? false) !== isTsAstDisabled()) return false;
  return true;
}

/**
 * Looks up a cached symbol outline validated strictly against the file's live
 * `fs.Stats` fingerprint (`mtimeMs`, `ctimeMs`, `size`, `ino`, `dev`).
 */
export function getCachedOutline(
  absPath: string,
  stat: Stats,
): CachedOutlineEntry | null {
  const key = normalizeCachePath(absPath);
  const entry = outlineCache.get(key);
  if (!entry) return null;
  if (!statMatchesOutline(stat, entry)) {
    outlineCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  outlineCache.delete(key);
  outlineCache.set(key, entry);
  return entry;
}

/**
 * Stores a lightweight outline (symbol entries + line count + encoding; never full text)
 * in the bounded LRU cache.
 */
export function setCachedOutline(
  absPath: string,
  stat: Stats,
  data: {
    lineCount: number;
    encoding: TextFileEncoding;
    symbols: SymbolEntry[];
  },
): void {
  const key = normalizeCachePath(absPath);
  if (outlineCache.has(key)) {
    outlineCache.delete(key);
  } else if (outlineCache.size >= OUTLINE_CACHE_MAX_ENTRIES) {
    const oldestKey = outlineCache.keys().next().value;
    if (oldestKey !== undefined) {
      outlineCache.delete(oldestKey);
    }
  }
  outlineCache.set(key, {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: typeof stat.ino === "number" ? stat.ino : 0,
    dev: typeof stat.dev === "number" ? stat.dev : 0,
    lineCount: data.lineCount,
    encoding: data.encoding,
    symbols: data.symbols,
    tsAstDisabled: isTsAstDisabled(),
  });
}

export function invalidateCachedOutline(absPath: string): void {
  const key = normalizeCachePath(absPath);
  outlineCache.delete(key);
  if (process.platform === "darwin") {
    const lower = key.toLowerCase();
    for (const cachedKey of outlineCache.keys()) {
      if (cachedKey.toLowerCase() === lower) {
        outlineCache.delete(cachedKey);
      }
    }
  }
}

function isPathUnderRoot(normTarget: string, normRoot: string): boolean {
  return (
    normTarget === normRoot ||
    normTarget.startsWith(normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`)
  );
}

/**
 * Invalidates any cached workspace file index whose root contains `absPath`
 * (or matches it). Increments `fileIndexGeneration` to prevent in-flight scans
 * started prior to this write from committing stale snapshots.
 */
export function invalidateWorkspaceFileIndexForPath(absPath: string): void {
  fileIndexGeneration++;
  const normTarget = normalizeInvalidationPath(absPath);
  for (const [trackedRoot, trackedEpoch] of [...workspaceEpochs.entries()]) {
    if (isPathUnderRoot(normTarget, trackedRoot)) {
      workspaceEpochs.set(trackedRoot, trackedEpoch + 1);
    }
  }
  for (const [key, entry] of fileIndexCache.entries()) {
    const normRoot = normalizeInvalidationPath(entry.rootDir);
    const normRealRoot = entry.realRootDir
      ? normalizeInvalidationPath(entry.realRootDir)
      : null;
    if (
      isPathUnderRoot(normTarget, normRoot) ||
      (normRealRoot !== null && isPathUnderRoot(normTarget, normRealRoot))
    ) {
      fileIndexCache.delete(key);
    }
  }
}

function isIgnoreConfigBasename(filePath: string): boolean {
  const base = path.basename(filePath);
  return base === ".gitignore" || base === ".ignore" || base === ".rgignore";
}

/** Convenience hook invoked by `apply_edits` after committing files to disk. */
export function invalidateCachesAfterWrite(
  writtenAbsPaths: readonly string[],
  createdAny: boolean,
): void {
  for (const p of writtenAbsPaths) {
    invalidateCachedOutline(p);
    const ignoreChanged = isIgnoreConfigBasename(p);
    invalidateModuleGraphCaches(p, createdAny || ignoreChanged);
    if (createdAny || ignoreChanged) {
      invalidateWorkspaceFileIndexForPath(p);
    }
  }
}

export function getCachedWorkspaceFileIndex(
  rootDir: string,
  includeHidden = false,
  nowMs = Date.now(),
  ttlMs = FILE_INDEX_CACHE_TTL_MS,
  respectGitignore = false,
): CachedFileIndex | null {
  const key = fileIndexKey(rootDir, includeHidden, respectGitignore);
  const entry = fileIndexCache.get(key);
  if (!entry) return null;
  if (nowMs - entry.createdAtMs > ttlMs) {
    fileIndexCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  fileIndexCache.delete(key);
  fileIndexCache.set(key, entry);
  return entry;
}

export function storeWorkspaceFileIndex(
  entry: CachedFileIndex,
  expectedGeneration?: number,
  expectedEpoch?: number,
): boolean {
  // Never poison the shared cache with a truncated, timed-out, or superseded scan
  if (entry.truncated || entry.timedOut || entry.dirsTruncated) return false;
  if (expectedGeneration !== undefined && expectedGeneration !== fileIndexGeneration) {
    return false;
  }
  if (
    expectedEpoch !== undefined &&
    expectedEpoch !== getWorkspaceEpoch(entry.rootDir)
  ) {
    return false;
  }
  const key = fileIndexKey(
    entry.rootDir,
    entry.includeHidden,
    entry.respectGitignore ?? false,
  );
  if (fileIndexCache.has(key)) {
    fileIndexCache.delete(key);
  } else if (fileIndexCache.size >= FILE_INDEX_CACHE_MAX_WORKSPACES) {
    const oldestKey = fileIndexCache.keys().next().value;
    if (oldestKey !== undefined) {
      fileIndexCache.delete(oldestKey);
    }
  }
  fileIndexCache.set(key, entry);
  return true;
}

export interface WorkspaceFileIndexOptions {
  includeHidden?: boolean;
  respectGitignore?: boolean;
  maxFiles?: number;
  maxDirs?: number;
  timeoutMs?: number;
  ttlMs?: number;
}

/**
 * Returns a cached workspace relative file list (POSIX) within TTL, or runs a
 * bounded walk and caches clean completions for fast subsequent lookups.
 */
export async function getOrBuildWorkspaceFileIndex(
  rootDir: string,
  options: WorkspaceFileIndexOptions = {},
): Promise<CachedFileIndex> {
  const resolvedRoot = path.resolve(rootDir);
  const includeHidden = options.includeHidden ?? false;
  const respectGitignore = options.respectGitignore ?? false;
  const ttlMs = options.ttlMs ?? FILE_INDEX_CACHE_TTL_MS;
  const cached = getCachedWorkspaceFileIndex(
    resolvedRoot,
    includeHidden,
    Date.now(),
    ttlMs,
    respectGitignore,
  );
  if (cached) return cached;

  const maxFiles = Math.min(options.maxFiles ?? FILE_INDEX_MAX_FILES, FILE_INDEX_MAX_FILES);
  const maxDirs = Math.min(options.maxDirs ?? FILE_INDEX_MAX_DIRS, FILE_INDEX_MAX_DIRS);
  const timeoutMs = options.timeoutMs ?? 80;

  const startGen = fileIndexGeneration;
  const startEpoch = getWorkspaceEpoch(resolvedRoot);
  const baseKey = fileIndexKey(resolvedRoot, includeHidden, respectGitignore);
  const inFlightKey = `${baseKey}\0${maxFiles}\0${maxDirs}\0${startEpoch}`;
  const existing = inFlightFileIndex.get(inFlightKey);
  if (existing) return existing;

  const promise = (async (): Promise<CachedFileIndex> => {
    try {
      const [st, realRootDir] = await Promise.all([
        fs.stat(resolvedRoot),
        fs.realpath(resolvedRoot).catch(() => resolvedRoot),
      ]);
      if (!st.isDirectory()) {
        return {
          rootDir: resolvedRoot,
          realRootDir,
          includeHidden,
          files: [],
          truncated: false,
          timedOut: false,
          dirsTruncated: false,
          createdAtMs: Date.now(),
        };
      }
      const walked = await walkFiles(resolvedRoot, {
        maxFiles,
        maxDirs,
        includeHidden,
        respectGitignore,
        timeoutMs,
      });
      const index: CachedFileIndex = {
        rootDir: resolvedRoot,
        realRootDir,
        includeHidden,
        respectGitignore,
        files: walked.files,
        truncated: walked.truncated,
        timedOut: Boolean(walked.timedOut),
        dirsTruncated: Boolean(walked.dirsTruncated),
        createdAtMs: Date.now(),
      };
      storeWorkspaceFileIndex(index, startGen, startEpoch);
      return index;
    } catch {
      return {
        rootDir: resolvedRoot,
        includeHidden,
        files: [],
        truncated: false,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now(),
      };
    }
  })();

  inFlightFileIndex.set(inFlightKey, promise);
  try {
    return await promise;
  } finally {
    if (inFlightFileIndex.get(inFlightKey) === promise) {
      inFlightFileIndex.delete(inFlightKey);
    }
  }
}

export function clearWorkspaceCaches(): void {
  fileIndexGeneration++;
  outlineCache.clear();
  fileIndexCache.clear();
  inFlightFileIndex.clear();
  invalidateModuleGraphCaches();
  workspaceEpochs.clear();
  clearDeltaCache();
}

export function getWorkspaceCacheStats(): { outlines: number; fileIndexes: number } {
  return {
    outlines: outlineCache.size,
    fileIndexes: fileIndexCache.size,
  };
}
