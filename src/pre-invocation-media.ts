import crypto from "node:crypto";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyUploadedMediaFile,
  compressUploadedMediaInPlace,
  isMediaCompressEnabled,
  resolveMediaCachePaths,
  type MediaCompressOptions,
  type MediaCompressResult,
} from "./utils/media-compress.js";

export interface PreInvocationPayload {
  hookEventName?: string;
  hook_event_name?: string;
  conversationId?: string;
  conversation_id?: string;
  sessionId?: string;
  session_id?: string;
  artifactDirectoryPath?: string;
  artifact_directory_path?: string;
  transcriptPath?: string;
  transcript_path?: string;
  invocationNum?: number;
  invocation_num?: number;
  lastUserInput?: string;
  last_user_input?: string;
  prompt?: string;
  userPrompt?: string;
  user_prompt?: string;
  message?: string;
  command?: string;
  slashCommand?: string;
  slash_command?: string;
  input?: string;
}

export interface EvaluateMediaHookOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nowMs?: number;
  freshWindowMs?: number;
  maxFilesPerTurn?: number;
  totalBudgetMs?: number;
  stateTtlMs?: number;
  compressOptions?: MediaCompressOptions;
}

export interface MediaHookEvaluation {
  response: Record<string, never>;
  skippedReason?: string;
  uploadDir?: string;
  checked: number;
  compressed: number;
  results: MediaCompressResult[];
}

interface MediaFileStateEntry {
  size: number;
  mtimeMs: number;
}

interface MediaConversationState {
  version: 1;
  updatedAtMs: number;
  lastDirMtimeMs: number;
  files: Record<string, MediaFileStateEntry>;
}

export const DEFAULT_FRESH_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const MAX_FILES_PER_TURN = 4;
export const DEFAULT_TOTAL_BUDGET_MS = 22_000; // well inside 30s hook timeout
export const DEFAULT_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const MAX_STDIN_BYTES = 256 * 1024;
const STATE_MAX_BYTES = 128 * 1024;
const STATE_PRUNE_MAX_ENTRIES = 200;
const SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;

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

function getHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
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
    return os.homedir()?.trim() || "";
  } catch {
    return "";
  }
}

export function isCompactInvocation(payload: PreInvocationPayload): boolean {
  const cmdFields = [payload.command, payload.slashCommand, payload.slash_command];
  for (const raw of cmdFields) {
    if (typeof raw !== "string") continue;
    const norm = raw.trim().toLowerCase();
    if (norm === "compact" || COMPACT_CMD_RE.test(norm)) {
      return true;
    }
  }
  const textFields = [
    payload.lastUserInput,
    payload.last_user_input,
    payload.prompt,
    payload.userPrompt,
    payload.user_prompt,
    payload.message,
    payload.input,
  ];
  for (const raw of textFields) {
    if (typeof raw !== "string") continue;
    if (COMPACT_CMD_RE.test(raw.trim())) {
      return true;
    }
  }
  return false;
}

function extractConvDirFromTranscriptPath(transcriptPath: string): {
  convDir: string;
  convId: string;
} | null {
  const trimmed = transcriptPath.trim();
  if (!trimmed) return null;
  const resolved = path.resolve(trimmed);
  let cur = path.dirname(resolved);
  for (let depth = 0; depth < 6; depth++) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    if (path.basename(parent).toLowerCase() === "brain") {
      const convId = path.basename(cur);
      if (convId && convId !== "." && convId !== "..") {
        return { convDir: cur, convId };
      }
    }
    cur = parent;
  }
  return null;
}

export function resolveUploadTarget(
  payload: PreInvocationPayload,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { uploadDir: string; convId: string } | null {
  const explicitConvId = (
    payload.conversationId ??
    payload.conversation_id ??
    payload.sessionId ??
    payload.session_id ??
    ""
  ).trim();

  // 1. artifactDirectoryPath (directly <appDataDir>/brain/<conversationId>)
  const rawArtifactDir = (
    payload.artifactDirectoryPath ??
    payload.artifact_directory_path ??
    ""
  ).trim();
  if (rawArtifactDir) {
    const resolvedArtifact = path.resolve(rawArtifactDir);
    const derivedConvId = explicitConvId || path.basename(resolvedArtifact);
    if (derivedConvId) {
      return {
        uploadDir: path.join(resolvedArtifact, ".user_uploaded"),
        convId: derivedConvId,
      };
    }
  }

  // 2. transcriptPath (<appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl)
  const rawTranscript = (payload.transcriptPath ?? payload.transcript_path ?? "").trim();
  if (rawTranscript) {
    const fromTranscript = extractConvDirFromTranscriptPath(rawTranscript);
    if (fromTranscript) {
      return {
        uploadDir: path.join(fromTranscript.convDir, ".user_uploaded"),
        convId: explicitConvId || fromTranscript.convId,
      };
    }
  }

  // 3. Fallback: appDataDir + brain + conversationId
  if (!explicitConvId || !SAFE_CONV_ID_RE.test(explicitConvId) || explicitConvId === "." || explicitConvId === "..") {
    return null;
  }

  const envAppData =
    getEnvValue(env, "ANTIGRAVITY_EXECUTABLE_DATA_DIR", platform)?.trim() ||
    getEnvValue(env, "AGY_FAST_APP_DATA_DIR", platform)?.trim() ||
    getEnvValue(env, "ANTIGRAVITY_APP_DATA_DIR", platform)?.trim();

  let appDataDir = "";
  if (envAppData) {
    appDataDir = path.resolve(envAppData);
  } else {
    const home = getHomeDir(env, platform);
    if (!home) return null;
    appDataDir = path.join(path.resolve(home), ".gemini", "antigravity");
  }

  return {
    uploadDir: path.join(appDataDir, "brain", explicitConvId, ".user_uploaded"),
    convId: explicitConvId,
  };
}

function sanitizeStateFileId(convId: string): string {
  if (SAFE_CONV_ID_RE.test(convId) && convId !== "." && convId !== "..") {
    return convId;
  }
  return crypto.createHash("sha256").update(convId).digest("hex").slice(0, 24);
}

function isOwnedByCurrentUser(st: fsSync.Stats, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}

function ensureSafeStateDir(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const paths = resolveMediaCachePaths(env, platform);
  if (!paths) return null;

  for (const dir of paths.strictDirs) {
    try {
      const st = fsSync.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st, platform)) {
        return null;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") return null;
    }
  }

  try {
    fsSync.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    const st = fsSync.lstatSync(paths.stateDir);
    if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st, platform)) {
      return null;
    }
    if (platform !== "win32") {
      fsSync.chmodSync(paths.stateDir, 0o700);
    }
    return fsSync.realpathSync(paths.stateDir);
  } catch {
    return null;
  }
}

function readConversationState(
  statePath: string,
  platform: NodeJS.Platform,
): MediaConversationState | null {
  try {
    const st = fsSync.lstatSync(statePath);
    if (
      st.isSymbolicLink() ||
      !st.isFile() ||
      !isOwnedByCurrentUser(st, platform) ||
      st.size > STATE_MAX_BYTES
    ) {
      return null;
    }
    const raw = fsSync.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== 1 || typeof obj.lastDirMtimeMs !== "number") {
      return null;
    }
    const files: Record<string, MediaFileStateEntry> = {};
    if (obj.files && typeof obj.files === "object" && !Array.isArray(obj.files)) {
      for (const [k, v] of Object.entries(obj.files as Record<string, unknown>)) {
        if (
          v &&
          typeof v === "object" &&
          !Array.isArray(v) &&
          typeof (v as Record<string, unknown>).size === "number" &&
          typeof (v as Record<string, unknown>).mtimeMs === "number"
        ) {
          files[k] = {
            size: (v as Record<string, unknown>).size as number,
            mtimeMs: (v as Record<string, unknown>).mtimeMs as number,
          };
        }
      }
    }
    return {
      version: 1,
      updatedAtMs: typeof obj.updatedAtMs === "number" ? obj.updatedAtMs : 0,
      lastDirMtimeMs: obj.lastDirMtimeMs,
      files,
    };
  } catch {
    return null;
  }
}

function writeConversationState(
  stateDir: string,
  stateFileName: string,
  state: MediaConversationState,
  nowMs: number,
  stateTtlMs: number,
  platform: NodeJS.Platform,
): void {
  try {
    const statePath = path.join(stateDir, stateFileName);
    const tmpPath = path.join(
      stateDir,
      `.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`,
    );
    fsSync.writeFileSync(tmpPath, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
    try {
      fsSync.renameSync(tmpPath, statePath);
    } catch {
      try {
        fsSync.copyFileSync(tmpPath, statePath);
      } finally {
        try {
          fsSync.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
    }
    if (platform !== "win32") {
      try {
        fsSync.chmodSync(statePath, 0o600);
      } catch {
        // ignore
      }
    }
    pruneStaleStateFiles(stateDir, stateFileName, nowMs, stateTtlMs);
  } catch {
    // Fail-open: state persistence errors never break the hook
  }
}

function pruneStaleStateFiles(
  stateDir: string,
  keepFileName: string,
  nowMs: number,
  ttlMs: number,
): void {
  try {
    const names = fsSync.readdirSync(stateDir);
    const cutoffMs = nowMs - ttlMs;
    let scanned = 0;
    for (const name of names) {
      if (scanned >= STATE_PRUNE_MAX_ENTRIES) break;
      if (!name.endsWith(".json") || name.startsWith(".") || name === keepFileName) continue;
      scanned++;
      const fullPath = path.join(stateDir, name);
      try {
        const st = fsSync.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.mtimeMs < cutoffMs) {
          fsSync.unlinkSync(fullPath);
        }
      } catch {
        // ignore per-file race
      }
    }
  } catch {
    // ignore
  }
}

function mtimesEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < 1;
}

/**
 * Pure hook evaluator (exported for unit tests). Always yields `response: {}` so
 * chat context and Prompt Cache stay completely untouched.
 */
export async function evaluateMediaCompressHook(
  payload: PreInvocationPayload,
  options: EvaluateMediaHookOptions = {},
): Promise<MediaHookEvaluation> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nowMs = options.nowMs ?? Date.now();
  const freshWindowMs = options.freshWindowMs ?? DEFAULT_FRESH_WINDOW_MS;
  const maxFilesPerTurn = Math.max(1, Math.trunc(options.maxFilesPerTurn ?? MAX_FILES_PER_TURN));
  const totalBudgetMs = Math.max(1000, Math.trunc(options.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS));
  const stateTtlMs = options.stateTtlMs ?? DEFAULT_STATE_TTL_MS;

  // 1. Skip /compact commands and mid-turn tool-loop continuations immediately (0 disk I/O)
  if (isCompactInvocation(payload)) {
    return { response: {}, skippedReason: "compact-command", checked: 0, compressed: 0, results: [] };
  }
  const invocationNum =
    typeof payload.invocationNum === "number" && Number.isFinite(payload.invocationNum)
      ? payload.invocationNum
      : typeof payload.invocation_num === "number" && Number.isFinite(payload.invocation_num)
        ? payload.invocation_num
        : 0;
  if (invocationNum > 0) {
    return { response: {}, skippedReason: "followup-invocation", checked: 0, compressed: 0, results: [] };
  }

  // 2. Kill-switch / config check
  if (!isMediaCompressEnabled(env, platform)) {
    return { response: {}, skippedReason: "disabled", checked: 0, compressed: 0, results: [] };
  }

  // 3. Resolve .user_uploaded directory
  const target = resolveUploadTarget(payload, env, platform);
  if (!target) {
    return { response: {}, skippedReason: "no-upload-dir", checked: 0, compressed: 0, results: [] };
  }

  const { uploadDir, convId } = target;

  // 4. <1ms fast-path: stat uploadDir once; exit immediately if missing or stale (>15 min)
  let dirStat: fsSync.Stats;
  try {
    dirStat = fsSync.lstatSync(uploadDir);
  } catch {
    return {
      response: {},
      skippedReason: "upload-dir-missing",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: [],
    };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return {
      response: {},
      skippedReason: "upload-dir-invalid",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: [],
    };
  }
  if (nowMs - dirStat.mtimeMs > freshWindowMs) {
    return {
      response: {},
      skippedReason: "upload-dir-stale",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: [],
    };
  }

  // 5. Per-conversation idempotency state check
  const stateFileName = `${sanitizeStateFileId(convId)}.json`;
  const statePaths = resolveMediaCachePaths(env, platform);
  const existingStatePath = statePaths ? path.join(statePaths.stateDir, stateFileName) : null;
  const prevState = existingStatePath
    ? readConversationState(existingStatePath, platform)
    : null;

  if (prevState && prevState.lastDirMtimeMs > 0 && mtimesEqual(prevState.lastDirMtimeMs, dirStat.mtimeMs)) {
    return {
      response: {},
      skippedReason: "dir-unchanged",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: [],
    };
  }

  // 6. List uploadDir and select fresh, unprocessed media files
  let names: string[];
  try {
    names = fsSync.readdirSync(uploadDir);
  } catch {
    return {
      response: {},
      skippedReason: "readdir-failed",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: [],
    };
  }

  if (names.length === 0 && !prevState) {
    return {
      response: {},
      skippedReason: "upload-dir-empty",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: [],
    };
  }

  const prevFiles: Record<string, MediaFileStateEntry> = prevState?.files ?? {};
  const nextFiles: Record<string, MediaFileStateEntry> = {};
  const candidates: Array<{ name: string; fullPath: string; size: number; mtimeMs: number }> = [];

  for (const name of names) {
    if (!name || name.startsWith(".")) continue;
    if (!classifyUploadedMediaFile(name)) continue;

    const fullPath = path.join(uploadDir, name);
    let st: fsSync.Stats;
    try {
      st = fsSync.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;

    // Never touch older attachments (>15 min) so Prompt Cache stays 100% intact
    if (nowMs - st.mtimeMs > freshWindowMs) {
      if (prevFiles[name]) {
        nextFiles[name] = prevFiles[name]!;
      }
      continue;
    }

    const prev = prevFiles[name];
    if (prev && prev.size === st.size && mtimesEqual(prev.mtimeMs, st.mtimeMs)) {
      nextFiles[name] = prev;
      continue;
    }

    candidates.push({ name, fullPath, size: st.size, mtimeMs: st.mtimeMs });
  }

  // Sort newest-first so most recently pasted attachments are prioritized
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const startedAt = Date.now();
  const deadlineMs = startedAt + totalBudgetMs;
  const results: MediaCompressResult[] = [];
  let compressed = 0;
  let truncatedByCapOrBudget = false;

  for (let i = 0; i < candidates.length; i++) {
    if (i >= maxFilesPerTurn) {
      truncatedByCapOrBudget = true;
      break;
    }
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs < 1500) {
      truncatedByCapOrBudget = true;
      break;
    }

    const cand = candidates[i]!;
    const perFileTimeout = Math.min(remainingMs - 500, options.compressOptions?.timeoutMs ?? 18_000);
    const res = await compressUploadedMediaInPlace(cand.fullPath, {
      ...options.compressOptions,
      env,
      platform,
      timeoutMs: Math.max(1000, perFileTimeout),
    });
    results.push(res);
    if (res.status === "compressed") {
      compressed++;
    }

    // Record post-op (size, mtimeMs) so subsequent turns skip this file idempotently
    try {
      const postSt = fsSync.lstatSync(cand.fullPath);
      if (postSt.isFile()) {
        nextFiles[cand.name] = { size: postSt.size, mtimeMs: postSt.mtimeMs };
      }
    } catch {
      nextFiles[cand.name] = { size: cand.size, mtimeMs: cand.mtimeMs };
    }
  }

  // Persist idempotency state (re-stat uploadDir AFTER any in-place replacements!)
  const safeStateDir = ensureSafeStateDir(env, platform);
  if (safeStateDir) {
    let postDirMtimeMs = dirStat.mtimeMs;
    try {
      postDirMtimeMs = fsSync.lstatSync(uploadDir).mtimeMs;
    } catch {
      // keep initial mtimeMs
    }
    writeConversationState(
      safeStateDir,
      stateFileName,
      {
        version: 1,
        updatedAtMs: nowMs,
        // If we hit cap or budget, set 0 so the next turn picks up remaining fresh files
        lastDirMtimeMs: truncatedByCapOrBudget ? 0 : postDirMtimeMs,
        files: nextFiles,
      },
      nowMs,
      stateTtlMs,
      platform,
    );
  }

  return {
    response: {},
    uploadDir,
    checked: results.length,
    compressed,
    results,
  };
}

async function readStdin(timeoutMs = 1500): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const endsWithCloseBrace = (buf: Buffer): boolean => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i]!;
        if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
        return b === 0x7d;
      }
      return false;
    };

    const hasCompleteJsonObject = (): boolean => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text) as unknown;
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        return false;
      }
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const remaining = MAX_STDIN_BYTES - totalBytes;
      if (remaining <= 0) {
        finish();
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        finish();
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
        if (endsWithCloseBrace(buf) && hasCompleteJsonObject()) {
          finish();
        }
      }
    };

    const onEnd = () => finish();
    const onError = () => finish();
    const ignoreLateError = () => {};

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onEnd);
      process.stdin.off("error", onError);
      process.stdin.on("error", ignoreLateError);
      process.stdin.pause();
      if (typeof (process.stdin as { unref?: () => void }).unref === "function") {
        (process.stdin as { unref: () => void }).unref();
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref();

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onEnd);
    process.stdin.on("error", onError);
  });
}

function writeAndExit(payload: string): void {
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  const failsafe = setTimeout(done, 150);
  failsafe.unref();
  process.stdout.on("error", done);
  try {
    process.stdout.write(payload, done);
  } catch {
    done();
  }
}

async function main(): Promise<void> {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit("{}\n");
      return;
    }
    let payload: PreInvocationPayload;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        writeAndExit("{}\n");
        return;
      }
      payload = parsed as PreInvocationPayload;
    } catch {
      writeAndExit("{}\n");
      return;
    }

    await evaluateMediaCompressHook(payload);
    writeAndExit("{}\n");
  } catch {
    // Always fail open silently so turns are never blocked
    writeAndExit("{}\n");
  }
}

function shouldRunAsHookEntrypoint(): boolean {
  const selfPath = fileURLToPath(import.meta.url);
  const selfBase = path.basename(selfPath).toLowerCase();
  if (selfBase !== "pre-invocation-media.mjs" && selfBase !== "pre-invocation-media.ts") {
    return false;
  }
  if (!process.argv[1]) {
    // Loaded via hooks.json `node -e "... import(pathToFileURL(s).href) ..."`
    return true;
  }
  try {
    if (path.resolve(process.argv[1]) === path.resolve(selfPath)) return true;
    return fsSync.realpathSync(process.argv[1]) === fsSync.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (shouldRunAsHookEntrypoint()) {
  void main();
}
