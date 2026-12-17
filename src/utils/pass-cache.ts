import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PASS_CACHE_TTL_MS = 10 * 60_000;
const MAX_PASS_CACHE_ENTRIES = 64;
const MAX_TRACKED_EDITED_WORKSPACES = 32;
const MAX_DIRTY_FILES_FOR_FINGERPRINT = 120;
const GIT_FINGERPRINT_TIMEOUT_MS = 1_500;
const DISABLED_VALUES = new Set(["0", "false", "off", "no"]);

const UNCACHEABLE_REDIR_OR_PIPE_RE = /[<>|]/;
const MUTATING_FLAG_RE =
  /(?:^|\s)(?:--fix(?:-[a-z-]+)?|--write|--watch(?:all)?|--update(?:-?snapshots?)?|-u|--force|--no-cache|--clear-?cache|--clean)(?=$|\s|=)/i;

interface CachedPassEntry {
  cwdKey: string;
  fingerprint: string;
  passedAtMs: number;
  summary: string;
}

const passCache = new Map<string, CachedPassEntry>();
const unverifiedEditedWorkspaces = new Set<string>();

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

export function isPassCacheEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = getEnvValue(env, "AGY_FAST_PASS_CACHE")?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}

function canonicalCwdKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeCommandKey(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

/**
 * Only caches strictly deterministic, read-only standard check commands
 * (reusing `isStandardTestLintCommand`) with no redirections, pipes, or mutating flags.
 */
export function isCacheableCheckCommand(command: string, isStandard: boolean): boolean {
  if (!isStandard) return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (UNCACHEABLE_REDIR_OR_PIPE_RE.test(trimmed)) return false;
  if (MUTATING_FLAG_RE.test(trimmed)) return false;
  return true;
}

function parsePorcelainV2Paths(stdout: string): { headOid: string; dirtyPaths: string[]; overflow: boolean } {
  let headOid = "";
  const dirtyPaths: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith("# branch.oid ")) {
      headOid = rawLine.slice("# branch.oid ".length).trim();
      continue;
    }
    if (rawLine.startsWith("#")) continue;

    let relPath = "";
    if (rawLine.startsWith("? ") || rawLine.startsWith("! ")) {
      relPath = rawLine.slice(2);
    } else if (rawLine.startsWith("1 ")) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = rawLine.split(" ");
      if (parts.length >= 9) relPath = parts.slice(8).join(" ");
    } else if (rawLine.startsWith("2 ")) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\t<origPath>
      const parts = rawLine.split(" ");
      if (parts.length >= 10) {
        relPath = parts.slice(9).join(" ").split("\t")[0] ?? "";
      }
    } else if (rawLine.startsWith("u ")) {
      const parts = rawLine.split(" ");
      if (parts.length >= 11) relPath = parts.slice(10).join(" ");
    }

    if (relPath) {
      dirtyPaths.push(relPath);
      if (dirtyPaths.length > MAX_DIRTY_FILES_FOR_FINGERPRINT) {
        return { headOid, dirtyPaths, overflow: true };
      }
    }
  }
  return { headOid, dirtyPaths, overflow: false };
}

/**
 * Computes a fast, fail-open workspace fingerprint from `git status --porcelain=v2 --branch -uall`
 * plus `(size, mtimeMs)` of every dirty/untracked file. Returns `null` outside git repos or on timeout.
 */
export async function computeWorkspaceFingerprint(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (!cwd || !isPassCacheEnabled(env)) return null;
  try {
    const resolvedCwd = path.resolve(cwd);
    const { stdout } = await execFileAsync(
      "git",
      ["-c", "core.quotepath=false", "status", "--porcelain=v2", "--branch", "-uall"],
      {
        cwd: resolvedCwd,
        timeout: GIT_FINGERPRINT_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      },
    );
    const { headOid, dirtyPaths, overflow } = parsePorcelainV2Paths(stdout);
    if (overflow) return null;

    const hash = crypto.createHash("sha256");
    hash.update(`head:${headOid}\n`);
    hash.update(stdout);
    hash.update("\n--stats--\n");

    if (dirtyPaths.length > 0) {
      const sorted = [...dirtyPaths].sort();
      const stats = await Promise.all(
        sorted.map(async (rel) => {
          try {
            const st = await fs.lstat(path.join(resolvedCwd, rel));
            return `${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`;
          } catch {
            return `${rel}:missing`;
          }
        }),
      );
      hash.update(stats.join("\n"));
    }
    return hash.digest("hex").slice(0, 20);
  } catch {
    return null;
  }
}

export function lookupCachedPass(
  cwd: string,
  command: string,
  fingerprint: string,
  nowMs: number = Date.now(),
): { ageSec: number; summary: string } | null {
  if (!cwd || !command || !fingerprint) return null;
  const cwdKey = canonicalCwdKey(cwd);
  const cacheKey = `${cwdKey}\0${normalizeCommandKey(command)}`;
  const entry = passCache.get(cacheKey);
  if (!entry) return null;
  const ageMs = nowMs - entry.passedAtMs;
  if (entry.fingerprint !== fingerprint || ageMs < 0 || ageMs > PASS_CACHE_TTL_MS) {
    passCache.delete(cacheKey);
    return null;
  }
  // Refresh LRU order
  passCache.delete(cacheKey);
  passCache.set(cacheKey, entry);
  return { ageSec: Math.max(0, Math.round(ageMs / 1000)), summary: entry.summary };
}

export function recordCachedPass(
  cwd: string,
  command: string,
  fingerprint: string,
  summary: string,
  nowMs: number = Date.now(),
): void {
  if (!cwd || !command || !fingerprint) return;
  const cwdKey = canonicalCwdKey(cwd);
  const cacheKey = `${cwdKey}\0${normalizeCommandKey(command)}`;
  if (passCache.has(cacheKey)) {
    passCache.delete(cacheKey);
  } else if (passCache.size >= MAX_PASS_CACHE_ENTRIES) {
    const oldest = passCache.keys().next().value;
    if (oldest !== undefined) passCache.delete(oldest);
  }
  passCache.set(cacheKey, {
    cwdKey,
    fingerprint,
    passedAtMs: nowMs,
    summary: summary.slice(0, 140),
  });
}

export function invalidatePassCache(cwd: string): void {
  if (!cwd) return;
  const cwdKey = canonicalCwdKey(cwd);
  for (const [k, v] of passCache.entries()) {
    if (v.cwdKey === cwdKey || v.cwdKey.startsWith(`${cwdKey}${path.sep}`) || cwdKey.startsWith(`${v.cwdKey}${path.sep}`)) {
      passCache.delete(k);
    }
  }
}

export function markWorkspaceEdited(cwd: string): void {
  if (!cwd) return;
  const cwdKey = canonicalCwdKey(cwd);
  if (!unverifiedEditedWorkspaces.has(cwdKey) && unverifiedEditedWorkspaces.size >= MAX_TRACKED_EDITED_WORKSPACES) {
    const oldest = unverifiedEditedWorkspaces.values().next().value;
    if (oldest !== undefined) unverifiedEditedWorkspaces.delete(oldest);
  }
  unverifiedEditedWorkspaces.add(cwdKey);
}

export function hasUnverifiedWorkspaceEdits(cwd: string): boolean {
  if (!cwd) return false;
  return unverifiedEditedWorkspaces.has(canonicalCwdKey(cwd));
}

export function clearUnverifiedWorkspaceEdits(cwd: string): void {
  if (!cwd) return;
  unverifiedEditedWorkspaces.delete(canonicalCwdKey(cwd));
}

export function resetPassCacheForTests(): void {
  passCache.clear();
  unverifiedEditedWorkspaces.clear();
}
