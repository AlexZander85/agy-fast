// agy-fast PreInvocation Idle-Wakeup Guard Hook (bundled zero-dependency ESM)


// src/utils/idle-wakeup-guard.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var IDLE_GUARD_CONFIG_MAX_BYTES = 64 * 1024;
var MAX_UNDELIVERED_FILES = 16;
var MAX_UNDELIVERED_FILE_BYTES = 32 * 1024;
var MAX_TRANSCRIPT_TAIL_BYTES = 16 * 1024;
var IDLE_WAKEUP_NOTICE_RE = /\[Notice\]\s+The conversation has been idle for\s+\d+\s*(?:[smh](?:\s*\d+\s*[sm])?|secs?|seconds?|mins?|minutes?|hrs?|hours?)\b[\s\S]{0,240}?(?:background tasks?|subagents?)[\s\S]{0,120}?still running/i;
var DISABLED_VALUES = /* @__PURE__ */ new Set(["0", "off", "false", "no"]);
var ENABLED_VALUES = /* @__PURE__ */ new Set(["1", "on", "true", "yes"]);
var SYSTEM_SENDERS = /* @__PURE__ */ new Set([
  "system",
  "host",
  "antigravity",
  "idle",
  "idle-monitor",
  "idle_monitor",
  "idle-notice",
  "notice"
]);
var SYSTEM_STEP_TYPES = /* @__PURE__ */ new Set([
  "SYSTEM_MESSAGE",
  "SYSTEM_NOTICE",
  "NOTICE",
  "SYSTEM"
]);
var REAL_MESSAGE_ROLES = /* @__PURE__ */ new Set(["user", "human", "subagent", "agent", "assistant"]);
var REAL_MESSAGE_TYPES = /* @__PURE__ */ new Set([
  "USER_INPUT",
  "USER_MESSAGE",
  "SUBAGENT_MESSAGE",
  "TASK_COMPLETED",
  "TOOL_RESULT",
  "PLANNER_RESPONSE"
]);
var TEXT_PAYLOAD_KEYS = [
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
  "payload"
];
function getEnvValue(env, key, platform = process.platform) {
  const direct = env[key];
  if (direct !== void 0) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return void 0;
}
function hasUnsafeControlChars(p) {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}
function parseBoolConfigValue(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (!normalized) return null;
    if (DISABLED_VALUES.has(normalized)) return false;
    if (ENABLED_VALUES.has(normalized)) return true;
  }
  return null;
}
function getPrivateHomeDir(env = process.env, platform = process.platform) {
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
function resolveDefaultCachePaths(env, platform) {
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, "agy-fast");
  return { cacheDir, strictDirs: [cacheParent, cacheDir] };
}
function resolveCachePaths(env, platform) {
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
function isOwnedByCurrentUser(st, platform) {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}
function verifyRealDir(dirPath, platform) {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return isOwnedByCurrentUser(st, platform);
  } catch {
    return false;
  }
}
function readBoundedFileSync(filePath, maxBytes, platform = process.platform, requireOwner = false) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  if (requireOwner && !isOwnedByCurrentUser(st, platform)) return null;
  if (st.size > maxBytes) return null;
  let fd;
  try {
    const noFollow = platform !== "win32" && typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size > maxBytes) return null;
    if (requireOwner && !isOwnedByCurrentUser(fdStat, platform)) return null;
    const chunks = [];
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
    if (fd !== void 0) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
  }
}
function readSafeIdleGuardFlagFromCacheDir(cacheDir, strictDirs, platform) {
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform)) return null;
  }
  let realCacheDir;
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
    true
  );
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parseBoolConfigValue(parsed.idleWakeupGuard);
  } catch {
    return null;
  }
}
function readIdleGuardConfigEnabled(env, platform) {
  const paths = resolveCachePaths(env, platform);
  if (!paths) return true;
  const primary = readSafeIdleGuardFlagFromCacheDir(
    paths.cacheDir,
    paths.strictDirs,
    platform
  );
  if (primary !== null) return primary;
  const hasCustomCache = Boolean(getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim());
  const hasGeminiHome = Boolean(getEnvValue(env, "GEMINI_HOME", platform)?.trim());
  if (!hasCustomCache && hasGeminiHome) {
    const fallbackPaths = resolveDefaultCachePaths(env, platform);
    if (fallbackPaths) {
      const caseInsensitive = platform === "win32" || platform === "darwin";
      const canonicalKey = caseInsensitive ? fallbackPaths.cacheDir.toLowerCase() : fallbackPaths.cacheDir;
      const primaryKey = caseInsensitive ? paths.cacheDir.toLowerCase() : paths.cacheDir;
      if (canonicalKey !== primaryKey) {
        const fallback = readSafeIdleGuardFlagFromCacheDir(
          fallbackPaths.cacheDir,
          fallbackPaths.strictDirs,
          platform
        );
        if (fallback !== null) return fallback;
      }
    }
  }
  return true;
}
function isIdleWakeupGuardEnabled(env = process.env, platform = process.platform) {
  const raw = getEnvValue(env, "AGY_FAST_IDLE_GUARD", platform)?.trim().toLowerCase();
  if (raw) return !DISABLED_VALUES.has(raw);
  return readIdleGuardConfigEnabled(env, platform);
}
function getStringField(obj, ...keys) {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return void 0;
}
function collectTextPayloads(value, depth = 0, out = []) {
  if (depth > 4 || value === null || value === void 0) return out;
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
    const rec = value;
    for (const key of TEXT_PAYLOAD_KEYS) {
      if (key in rec) {
        collectTextPayloads(rec[key], depth + 1, out);
      }
    }
  }
  return out;
}
function hasNonSystemSenderOrRole(obj) {
  const role = getStringField(obj, "role")?.toLowerCase();
  if (role && REAL_MESSAGE_ROLES.has(role)) return true;
  const msgType = getStringField(obj, "type", "kind")?.toUpperCase();
  if (msgType && REAL_MESSAGE_TYPES.has(msgType)) return true;
  const sender = getStringField(obj, "sender", "senderId", "sender_id", "from")?.toLowerCase();
  if (sender && !SYSTEM_SENDERS.has(sender)) return true;
  return false;
}
function classifyUndeliveredValue(value, depth = 0) {
  if (depth > 4 || value === null || value === void 0) return "real-message";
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
  const obj = value;
  if (hasNonSystemSenderOrRole(obj)) return "real-message";
  if (Array.isArray(obj.messages)) {
    return classifyUndeliveredValue(obj.messages, depth + 1);
  }
  const texts = collectTextPayloads(obj);
  if (texts.length === 0) return "real-message";
  for (const text of texts) {
    if (!IDLE_WAKEUP_NOTICE_RE.test(text)) {
      return "real-message";
    }
  }
  return "idle-notice";
}
function scanUndeliveredMessages(convBrainDir) {
  if (!convBrainDir || hasUnsafeControlChars(convBrainDir)) {
    return { hasIdleNotice: false, hasRealMessage: false };
  }
  const undeliveredDir = path.join(
    convBrainDir,
    ".system_generated",
    "messages",
    "undelivered"
  );
  let entries;
  try {
    entries = fs.readdirSync(undeliveredDir, { withFileTypes: true });
  } catch {
    return { hasIdleNotice: false, hasRealMessage: false };
  }
  const jsonFiles = entries.filter((e) => e.name.toLowerCase().endsWith(".json")).map((e) => e.name);
  if (jsonFiles.length === 0) {
    return { hasIdleNotice: false, hasRealMessage: false };
  }
  if (jsonFiles.length > MAX_UNDELIVERED_FILES) {
    return { hasIdleNotice: false, hasRealMessage: true };
  }
  let hasIdleNotice = false;
  for (const name of jsonFiles) {
    const fullPath = path.join(undeliveredDir, name);
    const raw = readBoundedFileSync(fullPath, MAX_UNDELIVERED_FILE_BYTES);
    if (raw === null) {
      return { hasIdleNotice: false, hasRealMessage: true };
    }
    let parsed;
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
function isSystemIdleNoticeStep(step) {
  if (!step || typeof step !== "object" || Array.isArray(step)) return false;
  const obj = step;
  if (hasNonSystemSenderOrRole(obj)) return false;
  const rawType = getStringField(obj, "type")?.toUpperCase();
  if (rawType) {
    if (!SYSTEM_STEP_TYPES.has(rawType)) return false;
  } else {
    const hasSystemField = "systemMessage" in obj || "system_message" in obj || "systemNotice" in obj || "system_notice" in obj;
    if (!hasSystemField || "userInput" in obj || "user_input" in obj) {
      return false;
    }
  }
  const texts = collectTextPayloads(obj);
  return texts.length > 0 && texts.some((t) => IDLE_WAKEUP_NOTICE_RE.test(t));
}
function inspectTranscriptTailForIdleWakeup(transcriptPath) {
  if (!transcriptPath || hasUnsafeControlChars(transcriptPath)) return false;
  let fd;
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
    const minIndex = startPos > 0 ? 1 : 0;
    for (let i = lines.length - 1; i >= minIndex; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        return false;
      }
      return isSystemIdleNoticeStep(parsed);
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== void 0) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
  }
}
function resolveConversationPaths(payload, opts) {
  let transcriptPath = opts?.transcriptPath?.trim() || getStringField(payload, "transcriptPath", "transcript_path");
  let convBrainDir = opts?.convBrainDir?.trim() || getStringField(
    payload,
    "brainDir",
    "brain_dir",
    "artifactDirectoryPath",
    "artifact_directory_path"
  );
  if (!convBrainDir && transcriptPath && !hasUnsafeControlChars(transcriptPath)) {
    const parent = path.dirname(transcriptPath);
    const grandParent = path.dirname(parent);
    if (path.basename(parent) === "logs" && path.basename(grandParent) === ".system_generated") {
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
      "transcript.jsonl"
    );
    const flatTranscript = path.join(convBrainDir, "transcript.jsonl");
    try {
      if (fs.existsSync(nestedTranscript)) {
        transcriptPath = nestedTranscript;
      } else if (fs.existsSync(flatTranscript)) {
        transcriptPath = flatTranscript;
      }
    } catch {
    }
  }
  return { convBrainDir, transcriptPath };
}
function evaluateIdleWakeupGuard(payload, opts) {
  try {
    const env = opts?.env ?? process.env;
    const platform = opts?.platform ?? process.platform;
    if (!isIdleWakeupGuardEnabled(env, platform)) {
      return {};
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return {};
    }
    const rec = payload;
    const hookEventName = getStringField(rec, "hookEventName", "hook_event_name");
    if (hookEventName && hookEventName !== "PreInvocation") {
      return {};
    }
    const lastUserInput = getStringField(rec, "lastUserInput", "last_user_input");
    if (lastUserInput) {
      if (lastUserInput.startsWith("/")) {
        return {};
      }
      if (!IDLE_WAKEUP_NOTICE_RE.test(lastUserInput)) {
        return {};
      }
    }
    const { convBrainDir, transcriptPath } = resolveConversationPaths(rec, opts);
    const undelivered = convBrainDir ? scanUndeliveredMessages(convBrainDir) : { hasIdleNotice: false, hasRealMessage: false };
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
    if (!lastUserInput) {
      if (undelivered.hasIdleNotice) {
        return { terminationBehavior: "terminate" };
      }
      if (transcriptPath && inspectTranscriptTailForIdleWakeup(transcriptPath)) {
        return { terminationBehavior: "terminate" };
      }
    }
    return {};
  } catch {
    return {};
  }
}

// src/pre-invocation-idle-guard.ts
var MAX_STDIN_BYTES = 256 * 1024;
async function readStdin(timeoutMs = 1e3) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const endsWithCloseBrace = (buf) => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i];
        if (b === 32 || b === 9 || b === 10 || b === 13) continue;
        return b === 125;
      }
      return false;
    };
    const hasCompleteJsonObject = () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text);
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        return false;
      }
    };
    const onData = (chunk) => {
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
    const ignoreLateError = () => {
    };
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
      if (typeof process.stdin.unref === "function") {
        process.stdin.unref();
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
function writeAndExit(payload) {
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
async function main() {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit("{}\n");
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      writeAndExit("{}\n");
      return;
    }
    const decision = evaluateIdleWakeupGuard(payload, {
      env: process.env,
      platform: process.platform
    });
    writeAndExit(`${JSON.stringify(decision)}
`);
  } catch {
    writeAndExit("{}\n");
  }
}
void main();
