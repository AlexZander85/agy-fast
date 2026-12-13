import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { truncateWithByteNotice } from "./utils/output-filter.js";
import {
  buildSessionDigest,
  DEFAULT_HANDOFF_MAX_BYTES,
  extractCandidateSessionUuids,
  hasLocalTranscriptSync,
  isSessionHandoffEnabled,
  resolveDefaultAppDataDir,
  resolveHandoffCacheDir,
} from "./utils/session-handoff.js";
import { formatSpillByteSize, writeSpillFile } from "./utils/spill.js";

export const HANDOFF_INLINE_THRESHOLD_BYTES = 3_500;
export const HANDOFF_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STDIN_BYTES = 256 * 1024;
const MAX_STATE_HASHES_PER_CONV = 64;
const SAFE_STATE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export interface PreInvocationPayload {
  conversationId?: string;
  conversation_id?: string;
  lastUserInput?: string;
  last_user_input?: string;
  transcriptPath?: string;
  transcript_path?: string;
  artifactDirectoryPath?: string;
  artifact_directory_path?: string;
  invocationNum?: number;
  invocation_num?: number;
  initialNumSteps?: number;
  initial_num_steps?: number;
  cwd?: string;
  workspacePaths?: string[];
  hookEventName?: string;
  hook_event_name?: string;
}

export interface PreInvocationHookResponse {
  injectSteps?: Array<{
    systemMessage: {
      systemMessage: string;
    };
  }>;
}

export interface EvaluateSessionHandoffOptions {
  appDataDir?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nowMs?: number;
  maxBytes?: number;
  inlineThresholdBytes?: number;
}

interface HandoffStateRecord {
  updatedAtMs: number;
  hashes: string[];
}

function getStringField(
  payload: PreInvocationPayload,
  camel: keyof PreInvocationPayload,
  snake: keyof PreInvocationPayload,
): string {
  const a = payload[camel];
  if (typeof a === "string" && a.length > 0) return a;
  const b = payload[snake];
  if (typeof b === "string" && b.length > 0) return b;
  return "";
}

function getNumberField(
  payload: PreInvocationPayload,
  camel: keyof PreInvocationPayload,
  snake: keyof PreInvocationPayload,
): number | undefined {
  const a = payload[camel];
  if (typeof a === "number" && Number.isFinite(a)) return a;
  const b = payload[snake];
  if (typeof b === "number" && Number.isFinite(b)) return b;
  return undefined;
}

function resolveHandoffStateDir(
  opts: EvaluateSessionHandoffOptions,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  if (opts.stateDir?.trim()) {
    return path.resolve(opts.stateDir.trim());
  }
  const cacheDir = resolveHandoffCacheDir(env, platform);
  if (!cacheDir) return null;
  return path.join(cacheDir, "handoff-state");
}

function isOwnedByCurrentUser(st: fs.Stats, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}

function ensureSafeStateDir(stateDir: string, platform: NodeJS.Platform): boolean {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(stateDir);
    if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st, platform)) {
      return false;
    }
    if (platform !== "win32") {
      try {
        fs.chmodSync(stateDir, 0o700);
      } catch {
        // best-effort
      }
    }
    return true;
  } catch {
    return false;
  }
}

function getStateFileName(convId: string): string {
  const trimmed = convId.trim();
  if (trimmed && SAFE_STATE_ID_RE.test(trimmed) && !trimmed.includes("..")) {
    return `${trimmed}.json`;
  }
  const fallbackKey = trimmed || "default";
  const hash = crypto.createHash("sha256").update(fallbackKey).digest("hex").slice(0, 16);
  return `conv-${hash}.json`;
}

function pruneExpiredStateFiles(stateDir: string, nowMs: number): void {
  try {
    const cutoff = nowMs - HANDOFF_STATE_TTL_MS;
    const entries = fs.readdirSync(stateDir);
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const fullPath = path.join(stateDir, name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.mtimeMs < cutoff) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // ignore individual cleanup errors
      }
    }
  } catch {
    // fail-open
  }
}

function readStateRecord(
  stateFile: string,
  platform: NodeJS.Platform,
  nowMs: number,
): HandoffStateRecord {
  try {
    const st = fs.lstatSync(stateFile);
    if (
      st.isSymbolicLink() ||
      !st.isFile() ||
      !isOwnedByCurrentUser(st, platform) ||
      st.size > 64 * 1024
    ) {
      return { updatedAtMs: nowMs, hashes: [] };
    }
    if (nowMs - st.mtimeMs > HANDOFF_STATE_TTL_MS) {
      return { updatedAtMs: nowMs, hashes: [] };
    }
    const raw = fs.readFileSync(stateFile, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { updatedAtMs: nowMs, hashes: [] };
    }
    const rec = parsed as Record<string, unknown>;
    const updatedAtMs =
      typeof rec.updatedAtMs === "number" && Number.isFinite(rec.updatedAtMs)
        ? rec.updatedAtMs
        : st.mtimeMs;
    if (nowMs - updatedAtMs > HANDOFF_STATE_TTL_MS) {
      return { updatedAtMs: nowMs, hashes: [] };
    }
    const hashes = Array.isArray(rec.hashes)
      ? rec.hashes.filter((h): h is string => typeof h === "string" && h.length > 0)
      : [];
    return { updatedAtMs, hashes };
  } catch {
    return { updatedAtMs: nowMs, hashes: [] };
  }
}

function writeStateRecord(
  stateDir: string,
  stateFile: string,
  record: HandoffStateRecord,
  platform: NodeJS.Platform,
  nowMs: number,
): void {
  try {
    if (!ensureSafeStateDir(stateDir, platform)) return;
    const trimmedHashes = record.hashes.slice(-MAX_STATE_HASHES_PER_CONV);
    const body = JSON.stringify({ updatedAtMs: nowMs, hashes: trimmedHashes });
    const tmpPath = `${stateFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmpPath, body, { encoding: "utf8", mode: 0o600 });
    try {
      fs.renameSync(tmpPath, stateFile);
    } catch {
      try {
        fs.copyFileSync(tmpPath, stateFile);
      } finally {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
    }
    pruneExpiredStateFiles(stateDir, nowMs);
  } catch {
    // fail-open
  }
}

function computeDedupeHash(lastUserInput: string, matchedIds: string[]): string {
  return crypto
    .createHash("sha256")
    .update(`${lastUserInput}\0${matchedIds.join(",")}`)
    .digest("hex")
    .slice(0, 24);
}

/**
 * Pure PreInvocation evaluation logic (also exported for deterministic unit tests).
 *
 * Fast-path order guarantees < 1 ms and ZERO disk I/O for the 99.8% of turns
 * that do not reference a session UUID.
 */
export async function evaluateSessionHandoffHook(
  payload: PreInvocationPayload | null | undefined,
  opts: EvaluateSessionHandoffOptions = {},
): Promise<PreInvocationHookResponse> {
  if (!payload || typeof payload !== "object") {
    return {};
  }

  // 1. Skip follow-up tool-loop model invocations within the same turn (0 disk I/O)
  const invocationNum = getNumberField(payload, "invocationNum", "invocation_num");
  if (invocationNum !== undefined && invocationNum > 0) {
    return {};
  }

  // 2. Check user input and skip /compact immediately (0 disk I/O)
  const lastUserInput = getStringField(payload, "lastUserInput", "last_user_input");
  if (!lastUserInput || /^\s*\/compact(?:\s|$)/i.test(lastUserInput)) {
    return {};
  }

  // 3. < 1 ms fast-path: extract candidate UUIDs BEFORE touching the filesystem
  const convId = getStringField(payload, "conversationId", "conversation_id");
  const candidateUuids = extractCandidateSessionUuids(lastUserInput, convId);
  if (candidateUuids.length === 0) {
    return {};
  }

  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const nowMs =
    opts.nowMs !== undefined && Number.isFinite(opts.nowMs)
      ? Math.max(0, Math.trunc(opts.nowMs))
      : Date.now();

  // 4. Honor kill-switch (AGY_FAST_SESSION_HANDOFF=0 or config.json sessionHandoff: false)
  if (!isSessionHandoffEnabled(env, platform)) {
    return {};
  }

  // 5. Verify referenced UUIDs actually exist locally under <appDataDir>/brain/<id>
  const appDataDir = resolveDefaultAppDataDir({
    appDataDir: opts.appDataDir,
    transcriptPath: getStringField(payload, "transcriptPath", "transcript_path") || undefined,
    artifactDirectoryPath:
      getStringField(payload, "artifactDirectoryPath", "artifact_directory_path") || undefined,
    env,
    platform,
  });
  if (!appDataDir) {
    return {};
  }

  const matchedIds = candidateUuids.filter((id) => hasLocalTranscriptSync(appDataDir, id));
  if (matchedIds.length === 0) {
    return {};
  }

  // 6. Deduplicate per (conversationId, hash(lastUserInput + matchedIds))
  const dedupeHash = computeDedupeHash(lastUserInput, matchedIds);
  const stateDir = resolveHandoffStateDir(opts, env, platform);
  const stateFile = stateDir ? path.join(stateDir, getStateFileName(convId)) : null;
  let existingState: HandoffStateRecord = { updatedAtMs: nowMs, hashes: [] };
  if (stateFile) {
    existingState = readStateRecord(stateFile, platform, nowMs);
    if (existingState.hashes.includes(dedupeHash)) {
      return {};
    }
  }

  // 7. Build bounded digest(s) <= maxBytes (default 8500 B)
  const maxBytes =
    typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 256
      ? Math.trunc(opts.maxBytes)
      : DEFAULT_HANDOFF_MAX_BYTES;
  const inlineThresholdBytes =
    typeof opts.inlineThresholdBytes === "number" &&
    Number.isFinite(opts.inlineThresholdBytes) &&
    opts.inlineThresholdBytes >= 256
      ? Math.trunc(opts.inlineThresholdBytes)
      : HANDOFF_INLINE_THRESHOLD_BYTES;

  const sep = "\n\n---\n\n";
  const perSessionBudget =
    matchedIds.length === 1
      ? maxBytes
      : Math.max(
          512,
          Math.floor((maxBytes - Buffer.byteLength(sep, "utf8") * (matchedIds.length - 1)) / matchedIds.length),
        );

  const builtDigests: string[] = [];
  const builtShortIds: string[] = [];
  for (const targetId of matchedIds) {
    const res = await buildSessionDigest({
      appDataDir,
      target: targetId,
      mode: "compact",
      maxBytes: perSessionBudget,
      currentConvId: convId,
      env,
      platform,
    });
    if (res.ok && res.digest) {
      builtDigests.push(res.digest);
      builtShortIds.push(res.shortId ?? targetId.slice(0, 8));
    }
  }

  if (builtDigests.length === 0) {
    return {};
  }

  let combinedDigest = builtDigests.join(sep);
  if (Buffer.byteLength(combinedDigest, "utf8") > maxBytes) {
    combinedDigest = truncateWithByteNotice(combinedDigest, maxBytes);
  }

  // Record dedupe hash so repeated invocations never re-inject and break Prompt Cache
  if (stateDir && stateFile) {
    writeStateRecord(
      stateDir,
      stateFile,
      {
        updatedAtMs: nowMs,
        hashes: [...existingState.hashes, dedupeHash],
      },
      platform,
      nowMs,
    );
  }

  const digestBytes = Buffer.byteLength(combinedDigest, "utf8");
  let messageText: string;

  if (digestBytes <= inlineThresholdBytes) {
    messageText = combinedDigest;
  } else {
    const spill = writeSpillFile({
      tool: "handoff",
      rawContent: combinedDigest,
      env,
      platform,
      nowMs,
    });
    if (spill) {
      const estTokens = Math.max(1, Math.round(digestBytes / 4));
      const idsLabel = builtShortIds.join(", ");
      messageText = `[agy-fast handoff] Pre-cleaned digest for session ${idsLabel} (${formatSpillByteSize(digestBytes)}, ~${estTokens} tok) saved to: ${spill.filePath} — inspect with read_file("${spill.filePath}") instead of raw transcript.jsonl.`;
    } else {
      // Spill disabled or unavailable -> fall back to inline truncated digest
      messageText = truncateWithByteNotice(combinedDigest, inlineThresholdBytes);
    }
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: messageText,
        },
      },
    ],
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

export async function runPreInvocationHandoffCli(): Promise<void> {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit("{}\n");
      return;
    }
    let payload: PreInvocationPayload;
    try {
      payload = JSON.parse(raw) as PreInvocationPayload;
    } catch {
      writeAndExit("{}\n");
      return;
    }
    const response = await evaluateSessionHandoffHook(payload);
    writeAndExit(`${JSON.stringify(response)}\n`);
  } catch {
    // Always fail open so model invocation is never blocked
    writeAndExit("{}\n");
  }
}

const isDirectEntrypoint = (() => {
  try {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const base = path.basename(selfPath);
    if (base === "pre-invocation-handoff.mjs") return true;
    if (
      base === "pre-invocation-handoff.ts" &&
      process.argv[1] &&
      path.resolve(process.argv[1]) === selfPath
    ) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
})();

if (isDirectEntrypoint) {
  void runPreInvocationHandoffCli();
}
