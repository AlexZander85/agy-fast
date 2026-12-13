import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const IDLE_GUARD_CONFIG_MAX_BYTES = 64 * 1024;
export const MAX_UNDELIVERED_FILES = 16;
export const MAX_UNDELIVERED_FILE_BYTES = 32 * 1024;
export const MAX_TRANSCRIPT_TAIL_BYTES = 16 * 1024;

/**
 * Matches Antigravity's spurious idle-wakeup notice injected while background
 * tasks or subagents are still running (bounded quantifiers prevent ReDoS).
 */
export const IDLE_WAKEUP_NOTICE_RE =
  /\[Notice\]\s+The conversation has been idle for\s+\d+\s*(?:[smh](?:\s*\d+\s*[sm])?|secs?|seconds?|mins?|minutes?|hrs?|hours?)\b[\s\S]{0,240}?(?:background tasks?|subagents?)[\s\S]{0,120}?still running/i;

const DISABLED_VALUES = new Set(["0", "off", "false", "no"]);
const ENABLED_VALUES = new Set(["1", "on", "true", "yes"]);

const SYSTEM_SENDERS = new Set([
  "system",
  "host",
  "antigravity",
  "idle",
  "idle-monitor",
  "idle_monitor",
  "idle-notice",
  "notice",
]);

const SYSTEM_STEP_TYPES = new Set([
  "SYSTEM_MESSAGE",
  "SYSTEM_NOTICE",
  "NOTICE",
  "SYSTEM",
]);

const REAL_MESSAGE_ROLES = new Set(["user", "human", "subagent", "agent", "assistant"]);
const REAL_MESSAGE_TYPES = new Set([
  "USER_INPUT",
  "USER_MESSAGE",
  "SUBAGENT_MESSAGE",
  "TASK_COMPLETED",
  "TOOL_RESULT",
  "PLANNER_RESPONSE",
]);

const TEXT_PAYLOAD_KEYS = [
  "content",
  "text",
  "message",
  "body",
  "prompt",
  "systemMessage",
  "system_message",
  "systemNotice",
  "system_notice",
  "triggerMessage",
  "trigger_message",
  "notice",
  "userInput",
  "user_input",
  "payload",
] as const;

export interface PreInvocationPayload {
  hookEventName?: unknown;
  hook_event_name?: unknown;
  lastUserInput?: unknown;
  last_user_input?: unknown;
  prompt?: unknown;
  userPrompt?: unknown;
  user_prompt?: unknown;
  invocationNum?: unknown;
  invocation_num?: unknown;
  initialNumSteps?: unknown;
  initial_num_steps?: unknown;
  systemNotice?: unknown;
  system_notice?: unknown;
  triggerMessage?: unknown;
  trigger_message?: unknown;
  transcriptPath?: unknown;
  transcript_path?: unknown;
  artifactDirectoryPath?: unknown;
  artifact_directory_path?: unknown;
  brainDir?: unknown;
  brain_dir?: unknown;
  cwd?: unknown;
}

export interface EvaluateIdleWakeupOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  convBrainDir?: string;
  transcriptPath?: string;
}

export interface IdleWakeupGuardResult {
  terminationBehavior?: "terminate";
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

function hasUnsafeControlChars(p: string): boolean {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}

function parseBoolConfigValue(val: unknown): boolean | null {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (!normalized) return null;
    if (DISABLED_VALUES.has(normalized)) return false;
    if (ENABLED_VALUES.has(normalized)) return true;
  }
  return null;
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

interface CacheConfigPaths {
  cacheDir: string;
  strictDirs: string[];
}

function resolveDefaultCachePaths(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): CacheConfigPaths | null {
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, "agy-fast");
  return { cacheDir, strictDirs: [cacheParent, cacheDir] };
}

function resolveCachePaths(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): CacheConfigPaths | null {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir = path.resolve(customCache);
    return { cacheDir, strictDirs: [cacheDir] };
  }

  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base = path.resolve(geminiHome);
    const cacheParent = path.join(base, "cache");
    const cacheDir = path.join(cacheParent, "agy-fast");
    return { cacheDir, strictDirs: [base, cacheParent, cacheDir] };
  }

  return resolveDefaultCachePaths(env, platform);
}

function isOwnedByCurrentUser(st: fs.Stats, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}

function verifyRealDir(dirPath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return isOwnedByCurrentUser(st, platform);
  } catch {
    return false;
  }
}

function readBoundedFileSync(
  filePath: string,
  maxBytes: number,
  platform: NodeJS.Platform = process.platform,
  requireOwner = false,
): string | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  if (requireOwner && !isOwnedByCurrentUser(st, platform)) return null;
  if (st.size > maxBytes) return null;

  let fd: number | undefined;
  try {
    const noFollow =
      platform !== "win32" && typeof fs.constants.O_NOFOLLOW === "number"
        ? fs.constants.O_NOFOLLOW
        : 0;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size > maxBytes) return null;
    if (requireOwner && !isOwnedByCurrentUser(fdStat, platform)) return null;

    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(4096);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8").replace(/^\uFEFF/, "");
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

function readSafeIdleGuardFlagFromCacheDir(
  cacheDir: string,
  strictDirs: string[],
  platform: NodeJS.Platform,
): boolean | null {
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform)) return null;
  }

  let realCacheDir: string;
  try {
    realCacheDir = fs.realpathSync(cacheDir);
  } catch {
    return null;
  }
  if (!verifyRealDir(realCacheDir, platform)) return null;

  const raw = readBoundedFileSync(
    path.join(realCacheDir, "config.json"),
    IDLE_GUARD_CONFIG_MAX_BYTES,
    platform,
    true,
  );
  if (raw === null) return null;

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parseBoolConfigValue((parsed as Record<string, unknown>).idleWakeupGuard);
  } catch {
    return null;
  }
}

function readIdleGuardConfigEnabled(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): boolean {
  const paths = resolveCachePaths(env, platform);
  if (!paths) return true;

  const primary = readSafeIdleGuardFlagFromCacheDir(
    paths.cacheDir,
    paths.strictDirs,
    platform,
  );
  if (primary !== null) return primary;

  const hasCustomCache = Boolean(getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim());
  const hasGeminiHome = Boolean(getEnvValue(env, "GEMINI_HOME", platform)?.trim());
  if (!hasCustomCache && hasGeminiHome) {
    const fallbackPaths = resolveDefaultCachePaths(env, platform);
    if (fallbackPaths) {
      const caseInsensitive = platform === "win32" || platform === "darwin";
      const canonicalKey = caseInsensitive
        ? fallbackPaths.cacheDir.toLowerCase()
        : fallbackPaths.cacheDir;
      const primaryKey = caseInsensitive
        ? paths.cacheDir.toLowerCase()
        : paths.cacheDir;
      if (canonicalKey !== primaryKey) {
        const fallback = readSafeIdleGuardFlagFromCacheDir(
          fallbackPaths.cacheDir,
          fallbackPaths.strictDirs,
          platform,
        );
        if (fallback !== null) return fallback;
      }
    }
  }

  return true;
}

/**
 * Returns whether the PreInvocation idle-wakeup guard is enabled (default: true).
 * Disabled when AGY_FAST_IDLE_GUARD is 0/off/false/no or config.json sets
 * `"idleWakeupGuard": false`.
 */
export function isIdleWakeupGuardEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const raw = getEnvValue(env, "AGY_FAST_IDLE_GUARD", platform)?.trim().toLowerCase();
  if (raw) return !DISABLED_VALUES.has(raw);
  return readIdleGuardConfigEnabled(env, platform);
}

function getStringField(
  obj: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function collectTextPayloads(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || value === null || value === undefined) return out;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectTextPayloads(item, depth + 1, out);
    }
    return out;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    for (const key of TEXT_PAYLOAD_KEYS) {
      if (key in rec) {
        collectTextPayloads(rec[key], depth + 1, out);
      }
    }
  }
  return out;
}

function hasNonSystemSenderOrRole(obj: Record<string, unknown>): boolean {
  const role = getStringField(obj, "role")?.toLowerCase();
  if (role && REAL_MESSAGE_ROLES.has(role)) return true;

  const msgType = getStringField(obj, "type", "kind")?.toUpperCase();
  if (msgType && REAL_MESSAGE_TYPES.has(msgType)) return true;

  const sender = getStringField(obj, "sender", "senderId", "sender_id", "from")?.toLowerCase();
  if (sender && !SYSTEM_SENDERS.has(sender)) return true;

  return false;
}

function classifyUndeliveredValue(value: unknown, depth = 0): "idle-notice" | "real-message" {
  if (depth > 4 || value === null || value === undefined) return "real-message";

  if (typeof value === "string") {
    return IDLE_WAKEUP_NOTICE_RE.test(value) ? "idle-notice" : "real-message";
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return "real-message";
    for (const item of value) {
      if (classifyUndeliveredValue(item, depth + 1) !== "idle-notice") {
        return "real-message";
      }
    }
    return "idle-notice";
  }

  if (typeof value !== "object") return "real-message";

  const obj = value as Record<string, unknown>;
  if (hasNonSystemSenderOrRole(obj)) return "real-message";

  // Check nested messages array if present
  if (Array.isArray(obj.messages)) {
    return classifyUndeliveredValue(obj.messages, depth + 1);
  }

  const texts = collectTextPayloads(obj);
  if (texts.length === 0) return "real-message";

  // Every text payload inside the undelivered file must be an idle notice
  for (const text of texts) {
    if (!IDLE_WAKEUP_NOTICE_RE.test(text)) {
      return "real-message";
    }
  }
  return "idle-notice";
}

interface UndeliveredScanResult {
  hasIdleNotice: boolean;
  hasRealMessage: boolean;
}

const UNDELIVERED_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function scanUndeliveredMessages(convBrainDir: string): UndeliveredScanResult {
  if (!convBrainDir || hasUnsafeControlChars(convBrainDir)) {
    return { hasIdleNotice: false, hasRealMessage: false };
  }

  const messagesDir = path.join(convBrainDir, ".system_generated", "messages");
  const undeliveredDir = path.join(messagesDir, "undelivered");

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(undeliveredDir, { withFileTypes: true });
  } catch {
    return { hasIdleNotice: false, hasRealMessage: false };
  }

  const pendingEntries = entries.filter((e) => !e.name.startsWith("."));
  if (pendingEntries.length === 0) {
    return { hasIdleNotice: false, hasRealMessage: false };
  }

  // Fail-open when queue exceeds inspection cap: uninspected files could hold real messages
  if (pendingEntries.length > MAX_UNDELIVERED_FILES) {
    return { hasIdleNotice: false, hasRealMessage: true };
  }

  let hasIdleNotice = false;
  for (const entry of pendingEntries) {
    const markerPath = path.join(undeliveredDir, entry.name);
    let payloadPath: string;

    if (entry.name.toLowerCase().endsWith(".json")) {
      // Legacy / synthetic layout: JSON stored directly inside undelivered/
      payloadPath = markerPath;
    } else if (UNDELIVERED_UUID_RE.test(entry.name)) {
      // Real Antigravity layout: 0-byte marker file `undelivered/<uuid>` pointing to `messages/<uuid>.json`
      let markerStat: fs.Stats;
      try {
        markerStat = fs.lstatSync(markerPath);
      } catch {
        return { hasIdleNotice: false, hasRealMessage: true };
      }
      if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
        return { hasIdleNotice: false, hasRealMessage: true };
      }
      payloadPath = path.join(messagesDir, `${entry.name}.json`);
    } else {
      // Unknown file in undelivered/: treat as potentially real payload (fail-open)
      return { hasIdleNotice: false, hasRealMessage: true };
    }

    const raw = readBoundedFileSync(payloadPath, MAX_UNDELIVERED_FILE_BYTES);
    if (raw === null) {
      // Unreadable, missing companion JSON, symlink, or > 32 KB file: fail-open
      return { hasIdleNotice: false, hasRealMessage: true };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { hasIdleNotice: false, hasRealMessage: true };
    }
    if (classifyUndeliveredValue(parsed) === "idle-notice") {
      hasIdleNotice = true;
    } else {
      return { hasIdleNotice: false, hasRealMessage: true };
    }
  }

  return { hasIdleNotice, hasRealMessage: false };
}

/**
 * Synchronously inspects `<convBrainDir>/.system_generated/messages/undelivered/*.json`
 * (capped to `<= 32 KB` per file, max 16 files). Returns `true` ONLY when at least one
 * undelivered file is a confirmed idle-wakeup notice AND zero real user/subagent
 * messages are pending alongside it. Always fail-open (`false`) on any uncertainty.
 */
export function inspectUndeliveredIdleNotice(convBrainDir: string): boolean {
  try {
    const res = scanUndeliveredMessages(convBrainDir);
    return res.hasIdleNotice && !res.hasRealMessage;
  } catch {
    return false;
  }
}

function isSystemIdleNoticeStep(step: unknown): boolean {
  if (!step || typeof step !== "object" || Array.isArray(step)) return false;
  const obj = step as Record<string, unknown>;

  if (hasNonSystemSenderOrRole(obj)) return false;

  const rawType = getStringField(obj, "type")?.toUpperCase();
  if (rawType) {
    if (!SYSTEM_STEP_TYPES.has(rawType)) return false;
  } else {
    // Without an explicit type, require an explicit system message/notice field
    const hasSystemField =
      "systemMessage" in obj ||
      "system_message" in obj ||
      "systemNotice" in obj ||
      "system_notice" in obj;
    if (!hasSystemField || "userInput" in obj || "user_input" in obj) {
      return false;
    }
  }

  const texts = collectTextPayloads(obj);
  return texts.length > 0 && texts.some((t) => IDLE_WAKEUP_NOTICE_RE.test(t));
}

function extractStepIndex(step: unknown): number | null {
  if (!step || typeof step !== "object" || Array.isArray(step)) return null;
  const obj = step as Record<string, unknown>;
  for (const cand of [obj.step_index, obj.stepIndex]) {
    if (typeof cand === "number" && Number.isInteger(cand) && cand >= 0) {
      return cand;
    }
  }
  return null;
}

function getFiniteIntField(
  obj: Record<string, unknown>,
  ...keys: string[]
): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return Math.trunc(val);
    }
  }
  return null;
}

/**
 * Reads only the last `<= 16 KB` tail of `transcript.jsonl` synchronously and
 * returns `true` iff the last non-empty JSONL step is a system idle-wakeup notice
 * matching `IDLE_WAKEUP_NOTICE_RE` with no subsequent `USER_INPUT` or flush gap.
 */
export function inspectTranscriptTailForIdleWakeup(
  transcriptPath: string,
  initialNumSteps?: number | null,
): boolean {
  if (!transcriptPath || hasUnsafeControlChars(transcriptPath)) return false;

  let fd: number | undefined;
  try {
    fd = fs.openSync(transcriptPath, fs.constants.O_RDONLY);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return false;

    const startPos = Math.max(0, st.size - MAX_TRANSCRIPT_TAIL_BYTES);
    const readLen = st.size - startPos;
    const buf = Buffer.allocUnsafe(readLen);

    let totalRead = 0;
    while (totalRead < readLen) {
      const n = fs.readSync(fd, buf, totalRead, readLen - totalRead, startPos + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead === 0) return false;

    const tailText = buf.subarray(0, totalRead).toString("utf8");
    const lines = tailText.split(/\r?\n/);
    // When reading from mid-file, line 0 may be truncated and must be skipped
    const minIndex = startPos > 0 ? 1 : 0;

    for (let i = lines.length - 1; i >= minIndex; i--) {
      const line = lines[i]!.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return false;
      }
      // Flush-gap safety guard: if Antigravity already has newer steps in memory that
      // haven't flushed to transcript.jsonl yet, fail open so real traffic is never killed.
      if (
        typeof initialNumSteps === "number" &&
        Number.isFinite(initialNumSteps) &&
        initialNumSteps >= 0
      ) {
        const lastStepIndex = extractStepIndex(parsed);
        if (lastStepIndex === null || initialNumSteps > lastStepIndex + 1) {
          return false;
        }
      }
      return isSystemIdleNoticeStep(parsed);
    }
    return false;
  } catch {
    return false;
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

function resolveConversationPaths(
  payload: Record<string, unknown>,
  opts?: EvaluateIdleWakeupOptions,
): { convBrainDir?: string; transcriptPath?: string } {
  let transcriptPath =
    opts?.transcriptPath?.trim() ||
    getStringField(payload, "transcriptPath", "transcript_path");
  let convBrainDir =
    opts?.convBrainDir?.trim() ||
    getStringField(
      payload,
      "brainDir",
      "brain_dir",
      "artifactDirectoryPath",
      "artifact_directory_path",
    );

  if (!convBrainDir && transcriptPath && !hasUnsafeControlChars(transcriptPath)) {
    const parent = path.dirname(transcriptPath);
    const grandParent = path.dirname(parent);
    if (
      path.basename(parent) === "logs" &&
      path.basename(grandParent) === ".system_generated"
    ) {
      convBrainDir = path.dirname(grandParent);
    } else {
      convBrainDir = parent;
    }
  }

  if (!transcriptPath && convBrainDir && !hasUnsafeControlChars(convBrainDir)) {
    const nestedTranscript = path.join(
      convBrainDir,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const flatTranscript = path.join(convBrainDir, "transcript.jsonl");
    try {
      if (fs.existsSync(nestedTranscript)) {
        transcriptPath = nestedTranscript;
      } else if (fs.existsSync(flatTranscript)) {
        transcriptPath = flatTranscript;
      }
    } catch {
      // fail-open
    }
  }

  return { convBrainDir, transcriptPath };
}

/**
 * Evaluates a `PreInvocation` hook payload and returns `{ terminationBehavior: "terminate" }`
 * only when a spurious idle-wakeup is confirmed with zero genuine user/subagent input pending.
 * Always fails open (`{}`) on disabled config, non-PreInvocation events, genuine human prompts,
 * slash commands, concurrent real pending messages, or any I/O error.
 */
export function evaluateIdleWakeupGuard(
  payload: PreInvocationPayload | Record<string, unknown> | null | undefined,
  opts?: EvaluateIdleWakeupOptions,
): IdleWakeupGuardResult {
  try {
    const env = opts?.env ?? process.env;
    const platform = opts?.platform ?? process.platform;
    if (!isIdleWakeupGuardEnabled(env, platform)) {
      return {};
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return {};
    }
    const rec = payload as Record<string, unknown>;

    const hookEventName = getStringField(rec, "hookEventName", "hook_event_name");
    if (hookEventName && hookEventName !== "PreInvocation") {
      return {};
    }

    // Never terminate mid-turn tool-loop continuations
    const invocationNum = getFiniteIntField(rec, "invocationNum", "invocation_num");
    if (invocationNum !== null && invocationNum > 0) {
      return {};
    }

    const lastUserInput = getStringField(
      rec,
      "lastUserInput",
      "last_user_input",
      "prompt",
      "userPrompt",
      "user_prompt",
    );
    if (lastUserInput) {
      // Never block /compact or any slash command
      if (lastUserInput.startsWith("/")) {
        return {};
      }
      // Critical safety guard: never block genuine human input even if transcript tail has an idle notice
      if (!IDLE_WAKEUP_NOTICE_RE.test(lastUserInput)) {
        return {};
      }
    }

    const { convBrainDir, transcriptPath } = resolveConversationPaths(rec, opts);
    const undelivered = convBrainDir
      ? scanUndeliveredMessages(convBrainDir)
      : { hasIdleNotice: false, hasRealMessage: false };

    // Critical safety guard: if any real human/subagent message is pending in undelivered/, never terminate
    if (undelivered.hasRealMessage) {
      return {};
    }

    if (lastUserInput && IDLE_WAKEUP_NOTICE_RE.test(lastUserInput)) {
      return { terminationBehavior: "terminate" };
    }

    const systemNotice = getStringField(rec, "systemNotice", "system_notice");
    if (systemNotice && IDLE_WAKEUP_NOTICE_RE.test(systemNotice)) {
      return { terminationBehavior: "terminate" };
    }

    const triggerMessage = getStringField(rec, "triggerMessage", "trigger_message");
    if (triggerMessage && IDLE_WAKEUP_NOTICE_RE.test(triggerMessage)) {
      return { terminationBehavior: "terminate" };
    }

    // Empty/absent lastUserInput: confirm via undelivered/ or flush-consistent transcript tail
    const initialNumSteps = getFiniteIntField(rec, "initialNumSteps", "initial_num_steps");
    if (!lastUserInput) {
      if (undelivered.hasIdleNotice) {
        return { terminationBehavior: "terminate" };
      }
      if (transcriptPath && inspectTranscriptTailForIdleWakeup(transcriptPath, initialNumSteps)) {
        return { terminationBehavior: "terminate" };
      }
    }

    return {};
  } catch {
    return {};
  }
}
