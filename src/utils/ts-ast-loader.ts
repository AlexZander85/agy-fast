import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type * as ts from "typescript";

export type TypeScriptModule = typeof ts;

export const TS_AST_LOADER_CACHE_MAX_ENTRIES = 32;
const MAX_ANCESTOR_LEVELS = 8;

const loaderCache = new Map<string, TypeScriptModule | null>();

export function isTsAstDisabled(): boolean {
  return process.env.AGY_FAST_TS_AST === "0";
}

function normalizeDirKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function setCachedModule(key: string, mod: TypeScriptModule | null): void {
  if (loaderCache.has(key)) {
    loaderCache.delete(key);
  } else if (loaderCache.size >= TS_AST_LOADER_CACHE_MAX_ENTRIES) {
    const oldestKey = loaderCache.keys().next().value;
    if (oldestKey !== undefined) {
      loaderCache.delete(oldestKey);
    }
  }
  loaderCache.set(key, mod);
}

function resolveRealFile(candidatePath: string): string | null {
  try {
    if (!fs.existsSync(candidatePath)) return null;
    const st = fs.statSync(candidatePath);
    if (!st.isFile()) return null;
    const realPath = fs.realpathSync(candidatePath);
    const realStat = fs.statSync(realPath);
    if (!realStat.isFile()) return null;
    return realPath;
  } catch {
    return null;
  }
}

function isValidTypeScriptModule(mod: unknown): mod is TypeScriptModule {
  if (!mod || typeof mod !== "object") return false;
  const rec = mod as Record<string, unknown>;
  return (
    typeof rec.createSourceFile === "function" &&
    typeof rec.SyntaxKind === "object" &&
    rec.SyntaxKind !== null &&
    typeof rec.ScriptTarget === "object" &&
    rec.ScriptTarget !== null &&
    typeof rec.ScriptKind === "object" &&
    rec.ScriptKind !== null
  );
}

function tryLoadTypeScriptFromFile(realPath: string): TypeScriptModule | null {
  try {
    const req = createRequire(realPath);
    const loaded: unknown = req(realPath);
    return isValidTypeScriptModule(loaded) ? loaded : null;
  } catch {
    return null;
  }
}

function tryLoadTypeScriptInDir(dir: string): TypeScriptModule | null {
  const directCandidate = path.join(dir, "node_modules", "typescript", "lib", "typescript.js");
  const directReal = resolveRealFile(directCandidate);
  if (directReal) {
    const mod = tryLoadTypeScriptFromFile(directReal);
    if (mod) return mod;
  }

  const pnpmDir = path.join(dir, "node_modules", ".pnpm");
  try {
    if (!fs.existsSync(pnpmDir)) return null;
    const entries = fs
      .readdirSync(pnpmDir)
      .filter((entry) => entry.startsWith("typescript@"))
      .sort()
      .reverse();
    for (const entry of entries) {
      const pnpmCandidate = path.join(
        pnpmDir,
        entry,
        "node_modules",
        "typescript",
        "lib",
        "typescript.js",
      );
      const pnpmReal = resolveRealFile(pnpmCandidate);
      if (!pnpmReal) continue;
      const mod = tryLoadTypeScriptFromFile(pnpmReal);
      if (mod) return mod;
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Dynamically loads the target workspace's installed `typescript` compiler (if present)
 * with zero runtime dependencies. Searches `node_modules/typescript/lib/typescript.js`
 * and pnpm `.pnpm/typescript@*` layouts up ancestor directories (bounded to 8 levels).
 *
 * Returns `null` silently if disabled via `AGY_FAST_TS_AST=0`, absent, or unloadable.
 */
export function loadWorkspaceTypeScript(workspaceRoot: string): TypeScriptModule | null {
  if (isTsAstDisabled()) return null;
  if (!workspaceRoot || typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
    return null;
  }

  let startDir = path.resolve(workspaceRoot);
  try {
    if (fs.existsSync(startDir) && fs.statSync(startDir).isFile()) {
      startDir = path.dirname(startDir);
    }
  } catch {
    // Keep resolved path; ancestor walk will still probe safely.
  }

  const cacheKey = normalizeDirKey(startDir);
  if (loaderCache.has(cacheKey)) {
    const cached = loaderCache.get(cacheKey) ?? null;
    // Refresh LRU recency
    loaderCache.delete(cacheKey);
    loaderCache.set(cacheKey, cached);
    return cached;
  }

  let currentDir = startDir;
  for (let level = 0; level <= MAX_ANCESTOR_LEVELS; level++) {
    const loaded = tryLoadTypeScriptInDir(currentDir);
    if (loaded) {
      setCachedModule(cacheKey, loaded);
      return loaded;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }

  setCachedModule(cacheKey, null);
  return null;
}

/** Clears the cached workspace TypeScript compiler lookups (for tests). */
export function resetTsAstLoaderCache(): void {
  loaderCache.clear();
}
