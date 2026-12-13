import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toPosixPath } from "./fs-utils.js";
import { sliceSafeChars } from "./output-filter.js";
import { extractCheckIdentity } from "./post-compact-anchor.js";

export const LEDGER_VERSION = 1;
export const LEDGER_MAX_CHANGED = 24;
export const LEDGER_MAX_VERIFIED = 16;
export const LEDGER_MAX_UNVERIFIED = 16;
export const LEDGER_MAX_SEALED = 6;
export const LEDGER_DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const LEDGER_MAX_SUMMARY_CHARS = 480;
export const LEDGER_MAX_FILE_BYTES = 128 * 1024;
const LEDGER_MAX_CMD_CHARS = 96;

const DISABLED_VALUES = new Set(["0", "off", "false", "no"]);

export interface SealedLedgerEntry {
  summary: string;
  changedCount: number;
  verifiedCount: number;
  sealedAtMs: number;
}

export interface WorkspaceStateLedger {
  version: 1;
  cwd: string;
  updatedAtMs: number;
  changed: string[];
  verified: string[];
  unverified: string[];
  sealed: SealedLedgerEntry[];
}

export interface LedgerEventInput {
  cwd: string;
  changed?: readonly string[];
  verified?: readonly string[];
  unverified?: readonly string[];
  clearUnverifiedOnPass?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nowMs?: number;
}

export interface LedgerReadOptions {
  maxAgeMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nowMs?: number;
}

function getEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

export function isLedgerEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const raw = getEnvValue(env, "AGY_FAST_LEDGER", platform)?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}

function hasUnsafeControlChars(p: string): boolean {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}

function getPrivateHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "win32") {
    const userProfile = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const drive = getEnvValue(env, "HOMEDRIVE", platform);
    const homePath = getEnvValue(env, "HOMEPATH", platform);
    const driveHome = drive && homePath ? `${drive}${homePath}`.trim() : "";
    if (driveHome) return driveHome;
    const home = getEnvValue(env, "HOME", platform)?.trim();
    if (home) return home;
  } else {
    const home = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (home) return home;
  }
  try {
    const fallback = os.homedir()?.trim();
    return fallback || null;
  } catch {
    return null;
  }
}

interface ResolvedLedgerPaths {
  cacheDir: string;
  ledgersDir: string;
  strictDirs: string[];
}

function resolveLedgerDirs(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedLedgerPaths | null {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir = path.resolve(customCache);
    const ledgersDir = path.join(cacheDir, "ledgers");
    return { cacheDir, ledgersDir, strictDirs: [cacheDir, ledgersDir] };
  }

  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base = path.resolve(geminiHome);
    const cacheParent = path.join(base, "cache");
    const cacheDir = path.join(cacheParent, "agy-fast");
    const ledgersDir = path.join(cacheDir, "ledgers");
    return {
      cacheDir,
      ledgersDir,
      strictDirs: [base, cacheParent, cacheDir, ledgersDir],
    };
  }

  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, "agy-fast");
  const ledgersDir = path.join(cacheDir, "ledgers");
  return {
    cacheDir,
    ledgersDir,
    strictDirs: [cacheParent, cacheDir, ledgersDir],
  };
}

function buildWorkspaceSlugAndHash(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): { resolvedCwd: string; fileName: string } {
  const resolvedCwd = path.resolve(cwd);
  const hashInput = platform === "win32" ? resolvedCwd.toLowerCase() : resolvedCwd;
  const sha1_6 = crypto
    .createHash("sha1")
    .update(hashInput, "utf8")
    .digest("hex")
    .slice(0, 6);
  const baseName = path.basename(resolvedCwd);
  const sanitized = baseName
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const slug = sanitized || "workspace";
  return { resolvedCwd, fileName: `${slug}_${sha1_6}.json` };
}

export function resolveLedgerPath(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const dirs = resolveLedgerDirs(env, platform);
  if (!dirs) return null;
  const { fileName } = buildWorkspaceSlugAndHash(cwd, platform);
  return path.join(dirs.ledgersDir, fileName);
}

function isOwnedByCurrentUser(st: fs.Stats, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}

function verifyRealDir(
  dirPath: string,
  platform: NodeJS.Platform,
  checkOwner: boolean,
): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (checkOwner && !isOwnedByCurrentUser(st, platform)) return false;
    return true;
  } catch {
    return false;
  }
}

function ensureSafeLedgersDir(
  paths: ResolvedLedgerPaths,
  platform: NodeJS.Platform,
): string | null {
  const { cacheDir, ledgersDir, strictDirs } = paths;
  const strictSet = new Set(strictDirs);

  for (const dir of strictDirs) {
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      if (!isOwnedByCurrentUser(st, platform)) return null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") return null;
    }
  }

  const missing: string[] = [];
  let cur = ledgersDir;
  while (true) {
    try {
      const st = fs.lstatSync(cur);
      if (strictSet.has(cur)) {
        if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st, platform)) {
          return null;
        }
      } else {
        const resolvedStat = fs.statSync(cur);
        if (!resolvedStat.isDirectory()) return null;
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") return null;
      missing.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }

  for (let i = missing.length - 1; i >= 0; i--) {
    const dir = missing[i]!;
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") return null;
    }
    if (!verifyRealDir(dir, platform, true)) return null;
    if (platform !== "win32") {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        return null;
      }
    }
  }

  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform, true)) return null;
  }
  if (platform !== "win32") {
    try {
      fs.chmodSync(ledgersDir, 0o700);
    } catch {
      return null;
    }
  }

  try {
    const realCache = fs.realpathSync(cacheDir);
    const realLedgers = fs.realpathSync(ledgersDir);
    if (path.dirname(realLedgers) !== realCache || path.basename(realLedgers) !== "ledgers") {
      return null;
    }
    if (!verifyRealDir(realLedgers, platform, true)) return null;
    return realLedgers;
  } catch {
    return null;
  }
}

function readLedgerFileSync(
  filePath: string,
  strictDirs: readonly string[],
  platform: NodeJS.Platform,
): WorkspaceStateLedger | null {
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform, true)) return null;
  }

  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (
    st.isSymbolicLink() ||
    !st.isFile() ||
    !isOwnedByCurrentUser(st, platform) ||
    st.size > LEDGER_MAX_FILE_BYTES
  ) {
    return null;
  }

  let fd: number | undefined;
  try {
    const noFollow =
      platform !== "win32" && typeof fs.constants.O_NOFOLLOW === "number"
        ? fs.constants.O_NOFOLLOW
        : 0;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    const fdStat = fs.fstatSync(fd);
    if (
      !fdStat.isFile() ||
      !isOwnedByCurrentUser(fdStat, platform) ||
      fdStat.size > LEDGER_MAX_FILE_BYTES
    ) {
      return null;
    }
    const raw = fs.readFileSync(fd, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as unknown;
    return validateLedgerObject(parsed);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function validateLedgerObject(raw: unknown): WorkspaceStateLedger | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== LEDGER_VERSION) return null;
  if (typeof obj.cwd !== "string" || !obj.cwd) return null;
  if (typeof obj.updatedAtMs !== "number" || !Number.isFinite(obj.updatedAtMs)) {
    return null;
  }

  const stringList = (val: unknown, max: number): string[] => {
    if (!Array.isArray(val)) return [];
    return val
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .slice(-max);
  };

  const sealedRaw = Array.isArray(obj.sealed) ? obj.sealed : [];
  const sealed: SealedLedgerEntry[] = [];
  for (const item of sealedRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.summary === "string" &&
      rec.summary.trim() &&
      typeof rec.changedCount === "number" &&
      typeof rec.verifiedCount === "number" &&
      typeof rec.sealedAtMs === "number" &&
      Number.isFinite(rec.sealedAtMs)
    ) {
      sealed.push({
        summary: rec.summary.trim(),
        changedCount: Math.max(0, Math.trunc(rec.changedCount)),
        verifiedCount: Math.max(0, Math.trunc(rec.verifiedCount)),
        sealedAtMs: Math.trunc(rec.sealedAtMs),
      });
    }
  }

  return {
    version: LEDGER_VERSION,
    cwd: obj.cwd,
    updatedAtMs: Math.trunc(obj.updatedAtMs),
    changed: stringList(obj.changed, LEDGER_MAX_CHANGED),
    verified: stringList(obj.verified, LEDGER_MAX_VERIFIED),
    unverified: stringList(obj.unverified, LEDGER_MAX_UNVERIFIED),
    sealed: sealed.slice(-LEDGER_MAX_SEALED),
  };
}

function writeLedgerAtomicSync(
  realLedgersDir: string,
  fileName: string,
  ledger: WorkspaceStateLedger,
  platform: NodeJS.Platform,
): boolean {
  const targetPath = path.join(realLedgersDir, fileName);
  try {
    const existing = fs.lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
  }

  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(realLedgersDir, `.ledger-${process.pid}-${rand}.tmp`);
  const payload = `${JSON.stringify(ledger, null, 2)}\n`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    if (platform !== "win32") {
      fs.fchmodSync(fd, 0o600);
    }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, targetPath);
    return true;
  } catch {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup error
    }
    return false;
  }
}

function normalizeLedgerPath(cwd: string, p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return "";
  if (path.isAbsolute(trimmed)) {
    const rel = path.relative(cwd, trimmed);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return toPosixPath(rel).replace(/^\.\//, "");
    }
  }
  return toPosixPath(trimmed).replace(/^\.\//, "");
}

function mergeUniqueTail(
  existing: readonly string[],
  incoming: readonly string[],
  maxItems: number,
): string[] {
  const result = [...existing];
  for (const item of incoming) {
    if (!item) continue;
    const idx = result.indexOf(item);
    if (idx !== -1) {
      result.splice(idx, 1);
    }
    result.push(item);
  }
  return result.length > maxItems ? result.slice(-maxItems) : result;
}

function extractVerifiedKey(entry: string): string {
  const arrowIdx = entry.lastIndexOf(" -> ");
  const cmd = arrowIdx > 0 ? entry.slice(0, arrowIdx).trim() : entry.trim();
  return extractCheckIdentity(cmd) || cmd;
}

function upsertVerifiedEntries(
  existing: readonly string[],
  incoming: readonly string[],
  maxItems: number,
): string[] {
  const result = [...existing];
  for (const raw of incoming) {
    const entry = raw.trim();
    if (!entry) continue;
    const key = extractVerifiedKey(entry);
    const idx = result.findIndex((item) => extractVerifiedKey(item) === key);
    if (idx !== -1) {
      result.splice(idx, 1);
    }
    result.push(entry);
  }
  return result.length > maxItems ? result.slice(-maxItems) : result;
}

export function formatLedgerCheckOutcome(
  command: string,
  result: {
    error?: string;
    timedOut?: boolean;
    exitCode: number | null;
    signal?: string | null;
  },
): string {
  const flat = command.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const cmd =
    flat.length <= LEDGER_MAX_CMD_CHARS
      ? flat
      : `${sliceSafeChars(flat, LEDGER_MAX_CMD_CHARS - 3)}...`;
  if (!result.error && !result.timedOut && result.exitCode === 0) {
    return `${cmd} -> PASS`;
  }
  if (result.timedOut) {
    return `${cmd} -> FAIL(timeout)`;
  }
  if (result.error) {
    return `${cmd} -> FAIL(error)`;
  }
  if (result.exitCode !== null) {
    return `${cmd} -> FAIL(exit ${result.exitCode})`;
  }
  if (result.signal) {
    return `${cmd} -> FAIL(signal ${result.signal})`;
  }
  return `${cmd} -> FAIL(exit 1)`;
}

export function readWorkspaceLedger(
  cwd: string,
  options: LedgerReadOptions = {},
): WorkspaceStateLedger | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (!isLedgerEnabled(env, platform)) return null;

  const dirs = resolveLedgerDirs(env, platform);
  if (!dirs) return null;
  const { fileName } = buildWorkspaceSlugAndHash(cwd, platform);
  const filePath = path.join(dirs.ledgersDir, fileName);
  return readLedgerFileSync(filePath, dirs.strictDirs, platform);
}

/**
 * Passively records changed files and/or check outcomes into the per-workspace
 * state ledger. Completely fail-open: never throws or blocks tool execution.
 */
export function autoRecordLedgerEvent(
  input: LedgerEventInput,
): WorkspaceStateLedger | null {
  try {
    const env = input.env ?? process.env;
    const platform = input.platform ?? process.platform;
    if (!isLedgerEnabled(env, platform)) return null;

    const dirs = resolveLedgerDirs(env, platform);
    if (!dirs) return null;
    const realLedgersDir = ensureSafeLedgersDir(dirs, platform);
    if (!realLedgersDir) return null;

    const { resolvedCwd, fileName } = buildWorkspaceSlugAndHash(input.cwd, platform);
    const nowMs =
      input.nowMs !== undefined && Number.isFinite(input.nowMs)
        ? Math.max(0, Math.trunc(input.nowMs))
        : Date.now();

    const filePath = path.join(realLedgersDir, fileName);
    const existing = readLedgerFileSync(filePath, dirs.strictDirs, platform);
    const isFreshExisting =
      existing !== null && nowMs - existing.updatedAtMs <= LEDGER_DEFAULT_MAX_AGE_MS;

    const base: WorkspaceStateLedger = existing
      ? {
          version: LEDGER_VERSION,
          cwd: resolvedCwd,
          updatedAtMs: nowMs,
          changed: isFreshExisting ? [...existing.changed] : [],
          verified: isFreshExisting ? [...existing.verified] : [],
          unverified: isFreshExisting ? [...existing.unverified] : [],
          sealed: [...existing.sealed].slice(-LEDGER_MAX_SEALED),
        }
      : {
          version: LEDGER_VERSION,
          cwd: resolvedCwd,
          updatedAtMs: nowMs,
          changed: [],
          verified: [],
          unverified: [],
          sealed: [],
        };

    const normChanged = (input.changed ?? [])
      .map((p) => normalizeLedgerPath(resolvedCwd, p))
      .filter(Boolean);
    const normUnverified = (input.unverified ?? [])
      .map((p) => normalizeLedgerPath(resolvedCwd, p))
      .filter(Boolean);
    const normVerified = (input.verified ?? [])
      .map((v) => v.trim())
      .filter(Boolean);

    if (normChanged.length > 0) {
      base.changed = mergeUniqueTail(base.changed, normChanged, LEDGER_MAX_CHANGED);
    }
    if (normVerified.length > 0) {
      base.verified = upsertVerifiedEntries(
        base.verified,
        normVerified,
        LEDGER_MAX_VERIFIED,
      );
    }
    if (input.clearUnverifiedOnPass) {
      const hasUnresolvedFail = base.verified.some((v) => / -> FAIL\b/.test(v));
      if (!hasUnresolvedFail) {
        base.unverified = [];
      }
    }
    if (normUnverified.length > 0) {
      base.unverified = mergeUniqueTail(
        base.unverified,
        normUnverified,
        LEDGER_MAX_UNVERIFIED,
      );
    }

    if (!writeLedgerAtomicSync(realLedgersDir, fileName, base, platform)) {
      return null;
    }
    return base;
  } catch {
    return null;
  }
}

function formatCompactListLine(
  prefix: string,
  items: readonly string[],
  maxLineChars: number,
  fromEnd = false,
): string {
  const ordered = fromEnd ? [...items].reverse() : [...items];
  const chosen: string[] = [];
  let used = prefix.length;

  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i]!;
    const sep = chosen.length > 0 ? ", " : "";
    const remaining = ordered.length - (i + 1);
    const moreSuffix = remaining > 0 ? ` (+${remaining} more)` : "";
    if (used + sep.length + item.length + moreSuffix.length <= maxLineChars) {
      chosen.push(item);
      used += sep.length + item.length;
    } else if (chosen.length === 0) {
      const avail = Math.max(12, maxLineChars - prefix.length - moreSuffix.length - 3);
      chosen.push(`${sliceSafeChars(item, avail)}...`);
      break;
    } else {
      break;
    }
  }

  const omitted = ordered.length - chosen.length;
  const suffix = omitted > 0 ? ` (+${omitted} more)` : "";
  return `${prefix}${chosen.join(", ")}${suffix}`;
}

/**
 * Fast (<2ms) sync summary reader for `SessionStart` (`compact` / `resume`).
 * Returns `null` if disabled, missing, empty, or older than `maxAgeMs` (default 24h).
 */
export function readFreshLedgerSummary(
  cwd: string,
  options: LedgerReadOptions = {},
): string | null {
  try {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    if (!isLedgerEnabled(env, platform)) return null;

    const ledger = readWorkspaceLedger(cwd, { env, platform });
    if (!ledger) return null;

    const nowMs =
      options.nowMs !== undefined && Number.isFinite(options.nowMs)
        ? Math.max(0, Math.trunc(options.nowMs))
        : Date.now();
    const maxAgeMs =
      options.maxAgeMs !== undefined && Number.isFinite(options.maxAgeMs)
        ? Math.max(0, Math.trunc(options.maxAgeMs))
        : LEDGER_DEFAULT_MAX_AGE_MS;

    if (nowMs - ledger.updatedAtMs > maxAgeMs) {
      return null;
    }

    if (
      ledger.changed.length === 0 &&
      ledger.verified.length === 0 &&
      ledger.sealed.length === 0
    ) {
      return null;
    }

    const lines: string[] = ["Ledger (recent):"];
    if (ledger.changed.length > 0) {
      lines.push(
        formatCompactListLine(
          `  Changed (${ledger.changed.length}): `,
          ledger.changed,
          170,
          false,
        ),
      );
    }
    if (ledger.verified.length > 0) {
      lines.push(
        formatCompactListLine(
          `  Verified (${ledger.verified.length}): `,
          ledger.verified,
          170,
          true,
        ),
      );
    }
    if (ledger.sealed.length > 0) {
      const latest = ledger.sealed[ledger.sealed.length - 1]!;
      const sealedLine = formatCompactListLine(
        `  Sealed (${ledger.sealed.length}): `,
        [latest.summary],
        110,
        false,
      );
      const candidate = [...lines, sealedLine].join("\n");
      if (candidate.length <= LEDGER_MAX_SUMMARY_CHARS) {
        lines.push(sealedLine);
      }
    }

    const text = lines.join("\n");
    if (text.length <= LEDGER_MAX_SUMMARY_CHARS) {
      return text;
    }
    return `${sliceSafeChars(text, LEDGER_MAX_SUMMARY_CHARS - 3)}...`;
  } catch {
    return null;
  }
}

export function sealLedgerTask(
  cwd: string,
  summary: string,
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    nowMs?: number;
  } = {},
): WorkspaceStateLedger | null {
  try {
    const cleanSummary = summary.replace(/[\r\n]+/g, " ").trim().slice(0, 160);
    if (!cleanSummary) return null;

    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    if (!isLedgerEnabled(env, platform)) return null;

    const dirs = resolveLedgerDirs(env, platform);
    if (!dirs) return null;
    const realLedgersDir = ensureSafeLedgersDir(dirs, platform);
    if (!realLedgersDir) return null;

    const { resolvedCwd, fileName } = buildWorkspaceSlugAndHash(cwd, platform);
    const nowMs =
      options.nowMs !== undefined && Number.isFinite(options.nowMs)
        ? Math.max(0, Math.trunc(options.nowMs))
        : Date.now();
    const filePath = path.join(realLedgersDir, fileName);
    const existing = readLedgerFileSync(filePath, dirs.strictDirs, platform);

    const sealedEntry: SealedLedgerEntry = {
      summary: cleanSummary,
      changedCount: existing?.changed.length ?? 0,
      verifiedCount: existing?.verified.length ?? 0,
      sealedAtMs: nowMs,
    };
    const nextSealed = [...(existing?.sealed ?? []), sealedEntry].slice(
      -LEDGER_MAX_SEALED,
    );

    const nextLedger: WorkspaceStateLedger = {
      version: LEDGER_VERSION,
      cwd: resolvedCwd,
      updatedAtMs: nowMs,
      changed: [],
      verified: [],
      unverified: [],
      sealed: nextSealed,
    };

    if (!writeLedgerAtomicSync(realLedgersDir, fileName, nextLedger, platform)) {
      return null;
    }
    return nextLedger;
  } catch {
    return null;
  }
}

export function clearLedger(
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): boolean {
  try {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const dirs = resolveLedgerDirs(env, platform);
    if (!dirs) return false;
    for (const dir of dirs.strictDirs) {
      try {
        const st = fs.lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
        if (!isOwnedByCurrentUser(st, platform)) return false;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return true;
        return false;
      }
    }
    const { fileName } = buildWorkspaceSlugAndHash(cwd, platform);
    const filePath = path.join(dirs.ledgersDir, fileName);
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return false;
      fs.unlinkSync(filePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return true;
      return false;
    }
  } catch {
    return false;
  }
}
