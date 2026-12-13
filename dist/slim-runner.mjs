#!/usr/bin/env node
// agy-fast Bounded Command Output Slimming Runner (bundled zero-dependency ESM)


// src/slim-runner.ts
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs3 from "node:fs";
import path2 from "node:path";
import { fileURLToPath } from "node:url";

// src/utils/command-slim.ts
import fs2 from "node:fs";

// src/utils/output-filter.ts
var ANSI_REGEX = (
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g
);
function stripAnsi(text) {
  return text.replace(ANSI_REGEX, "");
}
var LINE_ERASE_CSI_RE = /\x1B\[(?:2K|0?K)/;
var LEADING_CLEAR_TO_EOL_RE = /^(?:\x1B\[(?:[0-9;]*m|[01]?G|\?[0-9;]*[hl]))*(?:\x1B\[0?K)+/;
function normalizeTerminalOutput(raw) {
  const rawLines = raw.replace(/\r\n/g, "\n").split("\n");
  const normalizedLines = [];
  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      normalizedLines.push("");
      continue;
    }
    const hadLineErase = LINE_ERASE_CSI_RE.test(rawLine);
    let working = rawLine;
    const lastFullErase = working.lastIndexOf("\x1B[2K");
    if (lastFullErase !== -1) {
      working = working.slice(lastFullErase + 4);
    }
    if (!working.includes("\r") && !hadLineErase) {
      normalizedLines.push(stripAnsi(working));
      continue;
    }
    let currentFrame = "";
    const crFrames = working.split("\r");
    for (let idx = 0; idx < crFrames.length; idx++) {
      let seg = crFrames[idx];
      if (idx > 0 && LEADING_CLEAR_TO_EOL_RE.test(seg)) {
        seg = seg.replace(LEADING_CLEAR_TO_EOL_RE, "");
        currentFrame = stripAnsi(seg);
        continue;
      }
      const cleanSeg = stripAnsi(seg);
      if (cleanSeg.length > 0) {
        currentFrame = cleanSeg;
      }
    }
    if (hadLineErase && currentFrame.length === 0) {
      continue;
    }
    normalizedLines.push(currentFrame);
  }
  return normalizedLines.join("\n").trimEnd();
}
function sliceUtf8Bytes(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let bytes = 0;
  let endIndex = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const unitLen = cp > 65535 ? 2 : 1;
    const chBytes = cp <= 127 ? 1 : cp <= 2047 ? 2 : cp <= 65535 ? 3 : 4;
    if (bytes + chBytes > limit) break;
    bytes += chBytes;
    i += unitLen;
    endIndex = i;
  }
  return text.slice(0, endIndex);
}
function sliceUtf8BytesTail(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let bytes = 0;
  let startIndex = text.length;
  for (let i = text.length; i > 0; ) {
    let unitLen = 1;
    let cp;
    const code = text.charCodeAt(i - 1);
    if (i >= 2 && code >= 56320 && code <= 57343 && text.charCodeAt(i - 2) >= 55296 && text.charCodeAt(i - 2) <= 56319) {
      unitLen = 2;
      cp = text.codePointAt(i - 2);
    } else {
      cp = code;
    }
    const chBytes = cp <= 127 ? 1 : cp <= 2047 ? 2 : cp <= 65535 ? 3 : 4;
    if (bytes + chBytes > limit) break;
    bytes += chBytes;
    i -= unitLen;
    startIndex = i;
  }
  return text.slice(startIndex);
}
function truncateHeadTailWithByteNotice(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= limit) return text;
  if (limit < 120) {
    return truncateWithByteNotice(text, limit);
  }
  const maxMarkerBytes = Buffer.byteLength(
    `
... [truncated: folded ${totalBytes} middle bytes; total ${totalBytes} bytes] ...
`,
    "utf8"
  );
  const contentBytes = limit - maxMarkerBytes;
  if (contentBytes < 40) {
    return truncateWithByteNotice(text, limit);
  }
  const headBudget = Math.max(16, Math.floor(contentBytes * 0.38));
  const tailBudget = Math.max(24, contentBytes - headBudget);
  let head = sliceUtf8Bytes(text, headBudget);
  const lastNewline = head.lastIndexOf("\n");
  if (lastNewline > 0 && Buffer.byteLength(head.slice(0, lastNewline), "utf8") > headBudget * 0.5) {
    head = head.slice(0, lastNewline);
  }
  let tail = sliceUtf8BytesTail(text, tailBudget);
  const firstNewline = tail.indexOf("\n");
  if (firstNewline !== -1 && Buffer.byteLength(tail.slice(firstNewline + 1), "utf8") > tailBudget * 0.5) {
    tail = tail.slice(firstNewline + 1);
  }
  const headBytes = Buffer.byteLength(head, "utf8");
  const tailBytes = Buffer.byteLength(tail, "utf8");
  const omittedBytes = Math.max(1, totalBytes - headBytes - tailBytes);
  const marker = `
... [truncated: folded ${omittedBytes} middle bytes; total ${totalBytes} bytes] ...
`;
  const result = `${head}${marker}${tail}`;
  return Buffer.byteLength(result, "utf8") <= limit ? result : truncateWithByteNotice(result, limit);
}
function truncateWithByteNotice(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= limit) return text;
  if (limit < 56) {
    if (limit <= 3) return sliceUtf8Bytes(text, limit);
    return `${sliceUtf8Bytes(text, limit - 3)}...`;
  }
  const maxNoticeBytes = Buffer.byteLength(
    `
... [truncated: showed ${totalBytes} of ${totalBytes} bytes]`,
    "utf8"
  );
  const cutoffBytes = Math.max(0, limit - maxNoticeBytes);
  if (cutoffBytes < 8) {
    return `${sliceUtf8Bytes(text, limit - 3)}...`;
  }
  let slice = sliceUtf8Bytes(text, cutoffBytes);
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > 0 && Buffer.byteLength(slice.slice(0, lastNewline), "utf8") > cutoffBytes * 0.6) {
    slice = slice.slice(0, lastNewline);
  }
  const shownBytes = Buffer.byteLength(slice, "utf8");
  const result = `${slice}
... [truncated: showed ${shownBytes} of ${totalBytes} bytes]`;
  return Buffer.byteLength(result, "utf8") <= limit ? result : sliceUtf8Bytes(result, limit);
}
function sliceSafeChars(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  let end = limit;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 55296 && lastCode <= 56319) {
    end -= 1;
  }
  return text.slice(0, end);
}

// src/utils/spill.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var SPILL_MAX_FILE_BYTES = 2 * 1024 * 1024;
var SPILL_MAX_FILES = 20;
var SPILL_TTL_MS = 24 * 60 * 60 * 1e3;
var SPILL_CONFIG_MAX_BYTES = 64 * 1024;
var SPILL_FILENAME_RE = /^spill-\d+-[a-z0-9_-]+-[0-9a-f]+\.txt$/;
var DISABLED_VALUES = /* @__PURE__ */ new Set(["0", "off", "false", "no"]);
var ENABLED_VALUES = /* @__PURE__ */ new Set(["1", "on", "true", "yes"]);
function parseSpillConfigValue(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (!normalized) return null;
    if (DISABLED_VALUES.has(normalized)) return false;
    if (ENABLED_VALUES.has(normalized)) return true;
  }
  return null;
}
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
function isSpillEnabled(env = process.env, platform = process.platform) {
  const raw = getEnvValue(env, "AGY_FAST_SPILL", platform)?.trim().toLowerCase();
  if (raw) return !DISABLED_VALUES.has(raw);
  return readSpillConfigEnabled(env, platform);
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
function hasUnsafeControlChars(p) {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}
function resolveDefaultCacheSubdirPaths(subDirName, env = process.env, platform = process.platform) {
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, "agy-fast");
  const subDir = path.join(cacheDir, subDirName);
  return { cacheDir, subDir, subDirName, strictDirs: [cacheParent, cacheDir, subDir] };
}
function resolveCacheSubdirPaths(subDirName, env = process.env, platform = process.platform) {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir = path.resolve(customCache);
    const subDir = path.join(cacheDir, subDirName);
    return { cacheDir, subDir, subDirName, strictDirs: [cacheDir, subDir] };
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base = path.resolve(geminiHome);
    const cacheParent = path.join(base, "cache");
    const cacheDir = path.join(cacheParent, "agy-fast");
    const subDir = path.join(cacheDir, subDirName);
    return { cacheDir, subDir, subDirName, strictDirs: [base, cacheParent, cacheDir, subDir] };
  }
  return resolveDefaultCacheSubdirPaths(subDirName, env, platform);
}
function formatSpillByteSize(bytes) {
  const safe = Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0;
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}
function isOwnedByCurrentUser(st, platform) {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}
function verifyRealDir(dirPath, platform, checkOwner) {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (checkOwner && !isOwnedByCurrentUser(st, platform)) return false;
    return true;
  } catch {
    return false;
  }
}
function readSafeConfigFlagFromCacheDir(cacheDir, strictDirs, configKey, platform) {
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform, true)) return null;
  }
  let realCacheDir;
  try {
    realCacheDir = fs.realpathSync(cacheDir);
  } catch {
    return null;
  }
  if (!verifyRealDir(realCacheDir, platform, true)) return null;
  const configPath = path.join(realCacheDir, "config.json");
  let st;
  try {
    st = fs.lstatSync(configPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st, platform)) {
    return null;
  }
  if (st.size > SPILL_CONFIG_MAX_BYTES) return null;
  let fd;
  try {
    const noFollow = platform !== "win32" && typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(configPath, fs.constants.O_RDONLY | noFollow);
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile() || !isOwnedByCurrentUser(fdStat, platform) || fdStat.size > SPILL_CONFIG_MAX_BYTES) {
      return null;
    }
    const chunks = [];
    const scratch = Buffer.allocUnsafe(4096);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > SPILL_CONFIG_MAX_BYTES) return null;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    const raw = Buffer.concat(chunks, total).toString("utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parseSpillConfigValue(parsed[configKey]);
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
function readCacheConfigFlag(configKey, env = process.env, platform = process.platform) {
  const paths = resolveCacheSubdirPaths("spills", env, platform);
  if (!paths) return null;
  const primaryFlag = readSafeConfigFlagFromCacheDir(
    paths.cacheDir,
    paths.strictDirs.slice(0, -1),
    configKey,
    platform
  );
  if (primaryFlag !== null) return primaryFlag;
  const hasCustomCache = Boolean(getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim());
  const hasGeminiHome = Boolean(getEnvValue(env, "GEMINI_HOME", platform)?.trim());
  if (!hasCustomCache && hasGeminiHome) {
    const canonicalPaths = resolveDefaultCacheSubdirPaths("spills", env, platform);
    if (canonicalPaths) {
      const caseInsensitive = platform === "win32" || platform === "darwin";
      const canonicalKey = caseInsensitive ? canonicalPaths.cacheDir.toLowerCase() : canonicalPaths.cacheDir;
      const primaryKey = caseInsensitive ? paths.cacheDir.toLowerCase() : paths.cacheDir;
      if (canonicalKey !== primaryKey) {
        const fallbackFlag = readSafeConfigFlagFromCacheDir(
          canonicalPaths.cacheDir,
          canonicalPaths.strictDirs.slice(0, -1),
          configKey,
          platform
        );
        if (fallbackFlag !== null) return fallbackFlag;
      }
    }
  }
  return null;
}
function readSpillConfigEnabled(env, platform) {
  const flag = readCacheConfigFlag("spill", env, platform);
  return flag !== null ? flag : true;
}
function ensureSafeCacheSubdirPaths(paths, platform) {
  const { cacheDir, subDir, subDirName, strictDirs } = paths;
  const strictSet = new Set(strictDirs);
  for (const dir of strictDirs) {
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      if (!isOwnedByCurrentUser(st, platform)) return null;
    } catch (err) {
      const code = err?.code;
      if (code !== "ENOENT") return null;
    }
  }
  const missing = [];
  let cur = subDir;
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
      const code = err?.code;
      if (code !== "ENOENT") return null;
      missing.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    const dir = missing[i];
    try {
      fs.mkdirSync(dir, { mode: 448 });
    } catch (err) {
      const code = err?.code;
      if (code !== "EEXIST") return null;
    }
    if (!verifyRealDir(dir, platform, true)) return null;
    if (platform !== "win32") {
      try {
        fs.chmodSync(dir, 448);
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
      fs.chmodSync(subDir, 448);
    } catch {
      return null;
    }
  }
  try {
    const realCache = fs.realpathSync(cacheDir);
    const realSubDir = fs.realpathSync(subDir);
    if (path.dirname(realSubDir) !== realCache || path.basename(realSubDir) !== subDirName) {
      return null;
    }
    if (!verifyRealDir(realSubDir, platform, true)) return null;
    return realSubDir;
  } catch {
    return null;
  }
}
function ensureSafeCacheSubdir(subDirName, env = process.env, platform = process.platform) {
  const paths = resolveCacheSubdirPaths(subDirName, env, platform);
  if (!paths) return null;
  return ensureSafeCacheSubdirPaths(paths, platform);
}
function rotateSpillFiles(spillDir, keepFileName, nowMs = Date.now(), maxFiles = SPILL_MAX_FILES, ttlMs = SPILL_TTL_MS) {
  try {
    const names = fs.readdirSync(spillDir);
    const cutoffMs = nowMs - ttlMs;
    const survivors = [];
    for (const name of names) {
      if (!SPILL_FILENAME_RE.test(name)) continue;
      const fullPath = path.join(spillDir, name);
      let st;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (name !== keepFileName && st.mtimeMs < cutoffMs) {
        try {
          fs.unlinkSync(fullPath);
        } catch {
        }
        continue;
      }
      survivors.push({ name, fullPath, mtimeMs: st.mtimeMs });
    }
    const limit = Math.max(1, Math.trunc(maxFiles));
    if (survivors.length <= limit) return;
    survivors.sort((a, b) => {
      if (a.name === keepFileName && b.name !== keepFileName) return -1;
      if (b.name === keepFileName && a.name !== keepFileName) return 1;
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return b.name > a.name ? 1 : b.name < a.name ? -1 : 0;
    });
    for (let i = limit; i < survivors.length; i++) {
      const target = survivors[i];
      if (target.name === keepFileName) continue;
      try {
        fs.unlinkSync(target.fullPath);
      } catch {
      }
    }
  } catch {
  }
}

// src/utils/command-slim.ts
var DEFAULT_SLIM_THRESHOLD_BYTES = 8500;
var DEFAULT_SLIM_MAX_OUTPUT_BYTES = 7600;
var DEFAULT_MAX_LINE_CHARS = 4e3;
var DEFAULT_MAX_LOG_BYTES = 16 * 1024 * 1024;
var DEFAULT_HEAD_CAP_BYTES = 1024 * 1024;
var DEFAULT_TAIL_CAP_BYTES = 1024 * 1024;
function truncateLongLine(line, maxChars = DEFAULT_MAX_LINE_CHARS) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : DEFAULT_MAX_LINE_CHARS;
  if (line.length <= limit) return line;
  const suffix = `... [line truncated from ${line.length} chars]`;
  if (limit <= suffix.length) {
    return sliceSafeChars(line, limit);
  }
  return `${sliceSafeChars(line, limit - suffix.length)}${suffix}`;
}
function stripTrailingIncompleteUtf8(buf) {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  const minIdx = Math.max(0, buf.length - 4);
  while (i >= minIdx && (buf[i] & 192) === 128) {
    i--;
  }
  if (i < minIdx) return buf;
  const lead = buf[i];
  if ((lead & 128) === 0) return buf;
  let expectedLen = 0;
  if ((lead & 224) === 192) expectedLen = 2;
  else if ((lead & 240) === 224) expectedLen = 3;
  else if ((lead & 248) === 240) expectedLen = 4;
  else return buf;
  return buf.length - i < expectedLen ? buf.subarray(0, i) : buf;
}
function stripLeadingUtf8Continuations(buf) {
  let i = 0;
  const maxSkip = Math.min(buf.length, 4);
  while (i < maxSkip && (buf[i] & 192) === 128) {
    i++;
  }
  return i > 0 ? buf.subarray(i) : buf;
}
function createBoundedStreamCollector(options = {}) {
  const logFilePath = options.logFilePath;
  const maxLogBytes = options.maxLogBytes !== void 0 && Number.isFinite(options.maxLogBytes) && options.maxLogBytes > 0 ? Math.trunc(options.maxLogBytes) : DEFAULT_MAX_LOG_BYTES;
  const headCapBytes = options.headCapBytes !== void 0 && Number.isFinite(options.headCapBytes) && options.headCapBytes >= 0 ? Math.trunc(options.headCapBytes) : DEFAULT_HEAD_CAP_BYTES;
  const tailCapBytes = options.tailCapBytes !== void 0 && Number.isFinite(options.tailCapBytes) && options.tailCapBytes >= 0 ? Math.trunc(options.tailCapBytes) : DEFAULT_TAIL_CAP_BYTES;
  let totalBytes = 0;
  let diskWrittenBytes = 0;
  let logCapHit = false;
  let diskError = false;
  let fd = null;
  let finished = false;
  let cachedResult = null;
  const headChunks = [];
  let headBytes = 0;
  let tailChunks = [];
  let tailBytes = 0;
  let overflowedMemory = false;
  const closeDisk = () => {
    if (fd !== null) {
      try {
        fs2.closeSync(fd);
      } catch {
      }
      fd = null;
    }
  };
  const ensureDiskOpen = () => {
    if (!logFilePath || diskError) return false;
    if (fd !== null) return true;
    try {
      try {
        const st = fs2.lstatSync(logFilePath);
        if (st.isSymbolicLink()) {
          diskError = true;
          return false;
        }
      } catch (err) {
        const code = err?.code;
        if (code !== "ENOENT") {
          diskError = true;
          return false;
        }
      }
      const noFollow = process.platform !== "win32" && typeof fs2.constants.O_NOFOLLOW === "number" ? fs2.constants.O_NOFOLLOW : 0;
      fd = fs2.openSync(
        logFilePath,
        fs2.constants.O_CREAT | fs2.constants.O_WRONLY | fs2.constants.O_TRUNC | noFollow,
        384
      );
      if (process.platform !== "win32") {
        try {
          fs2.fchmodSync(fd, 384);
        } catch {
        }
      }
      return true;
    } catch {
      diskError = true;
      closeDisk();
      return false;
    }
  };
  const writeBufferToFd = (buf) => {
    if (fd === null) return false;
    try {
      let offset = 0;
      while (offset < buf.length) {
        const written = fs2.writeSync(fd, buf, offset, buf.length - offset);
        if (written <= 0) break;
        offset += written;
      }
      diskWrittenBytes += offset;
      return offset === buf.length;
    } catch {
      diskError = true;
      closeDisk();
      return false;
    }
  };
  const pushTail = (slice) => {
    if (slice.length === 0) return;
    if (tailCapBytes <= 0) {
      overflowedMemory = true;
      return;
    }
    if (slice.length >= tailCapBytes) {
      if (tailBytes > 0 || slice.length > tailCapBytes) {
        overflowedMemory = true;
      }
      tailChunks = [Buffer.from(slice.subarray(slice.length - tailCapBytes))];
      tailBytes = tailCapBytes;
      return;
    }
    tailChunks.push(Buffer.from(slice));
    tailBytes += slice.length;
    while (tailBytes > tailCapBytes && tailChunks.length > 0) {
      overflowedMemory = true;
      const excess = tailBytes - tailCapBytes;
      const first = tailChunks[0];
      if (first.length <= excess) {
        tailChunks.shift();
        tailBytes -= first.length;
      } else {
        tailChunks[0] = first.subarray(excess);
        tailBytes -= excess;
      }
    }
  };
  return {
    push(chunk) {
      if (finished) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (buf.length === 0) return;
      totalBytes += buf.length;
      if (logFilePath && !logCapHit && !diskError) {
        const remaining = maxLogBytes - diskWrittenBytes;
        if (remaining <= 0) {
          logCapHit = true;
          closeDisk();
        } else if (ensureDiskOpen()) {
          if (buf.length <= remaining) {
            writeBufferToFd(buf);
          } else {
            writeBufferToFd(buf.subarray(0, remaining));
            logCapHit = true;
            closeDisk();
          }
        }
      }
      if (headBytes < headCapBytes) {
        const take = Math.min(buf.length, headCapBytes - headBytes);
        headChunks.push(Buffer.from(buf.subarray(0, take)));
        headBytes += take;
        if (take < buf.length) {
          pushTail(buf.subarray(take));
        }
      } else {
        pushTail(buf);
      }
    },
    finish() {
      if (finished && cachedResult) return cachedResult;
      finished = true;
      closeDisk();
      let text;
      if (!overflowedMemory) {
        text = Buffer.concat([...headChunks, ...tailChunks], headBytes + tailBytes).toString("utf8");
      } else {
        const headBuf = stripTrailingIncompleteUtf8(Buffer.concat(headChunks, headBytes));
        const tailBuf = stripLeadingUtf8Continuations(Buffer.concat(tailChunks, tailBytes));
        const omittedBytes = Math.max(1, totalBytes - headBytes - tailBytes);
        const headText = headBuf.toString("utf8");
        const tailText = tailBuf.toString("utf8");
        const gap = `
... [${formatSpillByteSize(omittedBytes)} middle output streamed to log] ...
`;
        text = `${headText}${gap}${tailText}`;
      }
      cachedResult = {
        text,
        totalBytes,
        diskWrittenBytes,
        logCapHit,
        logFilePath: !diskError && diskWrittenBytes > 0 ? logFilePath : void 0,
        overflowedMemory
      };
      return cachedResult;
    }
  };
}
var BENIGN_ZERO_COUNT_RE = /\b(?:0|no)\s+(?:errors?|warnings?|fail(?:ed|ures?|ing)?)(?:\(s\))?(?=$|[\s,;.)\]|])|\b(?:errors?|warnings?|failures?|failed|failing)\s*(?:(?::|=)\s*0(?=$|[\s,;.)\]|])|\(\s*0\s*\))/gi;
var HIGH_SIGNAL_LINE_RE = /(?:\berr!|\b(?:errors?|fail(?:ed|ing|ure|ures)?|warns?|warnings?|exceptions?|tracebacks?|panics?|fatals?|assertions?|syntaxerror|typeerror|referenceerror|ts\d{4}|e\d{4}|cannot find|not found|timed out|timeout|oom|out of memory|sigkill|sigsegv|sigabrt|denied|refused)\b|^\s*(?:not ok\b|[✖✕✘✗×]\s+\S|E\s{2,}\S)|caused by:|compilation error|<<<\s*(?:failure|error))/i;
function isHighSignalLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return false;
  const cleaned = trimmed.replace(BENIGN_ZERO_COUNT_RE, " ");
  return HIGH_SIGNAL_LINE_RE.test(cleaned);
}
function formatCapLabel(maxLogBytes) {
  if (maxLogBytes >= 1024 * 1024 && maxLogBytes % (1024 * 1024) === 0) {
    return `${maxLogBytes / (1024 * 1024)}MB`;
  }
  return formatSpillByteSize(maxLogBytes).replace(/\s+/g, "");
}
function buildSlimFooter(params) {
  const savedPct = params.origBytes > 0 ? Math.max(0, Math.min(99, Math.round((1 - params.slimBytes / params.origBytes) * 100))) : 0;
  const logPart = params.logFilePath ? ` | full log: ${params.logFilePath}` : "";
  const capPart = params.logCapHit ? ` | ssd-cap ${formatCapLabel(params.maxLogBytes)} reached` : "";
  return `[agy-fast slim: ${formatSpillByteSize(params.origBytes)} -> ${formatSpillByteSize(params.slimBytes)} (saved ${savedPct}%, exit=${params.exitCode})${logPart}${capPart}]`;
}
function compressCommandOutput(rawText, options) {
  const thresholdBytes = options.thresholdBytes !== void 0 && Number.isFinite(options.thresholdBytes) && options.thresholdBytes > 0 ? Math.trunc(options.thresholdBytes) : DEFAULT_SLIM_THRESHOLD_BYTES;
  const maxOutputBytes = options.maxOutputBytes !== void 0 && Number.isFinite(options.maxOutputBytes) && options.maxOutputBytes > 256 ? Math.trunc(options.maxOutputBytes) : DEFAULT_SLIM_MAX_OUTPUT_BYTES;
  const maxLogBytes = options.maxLogBytes !== void 0 && Number.isFinite(options.maxLogBytes) && options.maxLogBytes > 0 ? Math.trunc(options.maxLogBytes) : DEFAULT_MAX_LOG_BYTES;
  const maxLineChars = options.maxLineChars !== void 0 && Number.isFinite(options.maxLineChars) && options.maxLineChars > 64 ? Math.trunc(options.maxLineChars) : DEFAULT_MAX_LINE_CHARS;
  const rawBytes = Buffer.byteLength(rawText, "utf8");
  const origBytes = options.origTotalBytes !== void 0 && Number.isFinite(options.origTotalBytes) && options.origTotalBytes > rawBytes ? Math.trunc(options.origTotalBytes) : rawBytes;
  if (origBytes <= thresholdBytes && !options.logCapHit) {
    return {
      text: rawText,
      slimmed: false,
      origBytes,
      slimBytes: rawBytes
    };
  }
  const normalized = normalizeTerminalOutput(rawText);
  const rawLines = normalized.split("\n");
  const lines = [];
  let prevBlank = false;
  for (const rawLine of rawLines) {
    const capped = truncateLongLine(rawLine, maxLineChars);
    const isBlank = capped.trim().length === 0;
    if (isBlank && prevBlank) continue;
    lines.push(capped);
    prevBlank = isBlank;
  }
  const worstFooter = buildSlimFooter({
    origBytes,
    slimBytes: maxOutputBytes,
    exitCode: options.exitCode,
    logFilePath: options.logFilePath,
    logCapHit: options.logCapHit,
    maxLogBytes
  });
  const footerReserve = Buffer.byteLength(worstFooter, "utf8") + 4;
  const bodyBudget = Math.max(256, maxOutputBytes - footerReserve);
  const body = selectHeadSignalTail(lines, bodyBudget);
  let assembledBody = body;
  const provisionalFooter = buildSlimFooter({
    origBytes,
    slimBytes: Buffer.byteLength(assembledBody, "utf8") + footerReserve,
    exitCode: options.exitCode,
    logFilePath: options.logFilePath,
    logCapHit: options.logCapHit,
    maxLogBytes
  });
  let finalText = assembledBody ? `${assembledBody}
${provisionalFooter}` : provisionalFooter;
  let finalBytes = Buffer.byteLength(finalText, "utf8");
  let exactFooter = buildSlimFooter({
    origBytes,
    slimBytes: finalBytes,
    exitCode: options.exitCode,
    logFilePath: options.logFilePath,
    logCapHit: options.logCapHit,
    maxLogBytes
  });
  finalText = assembledBody ? `${assembledBody}
${exactFooter}` : exactFooter;
  finalBytes = Buffer.byteLength(finalText, "utf8");
  if (finalBytes > maxOutputBytes) {
    const exactFooterBytes = Buffer.byteLength(exactFooter, "utf8");
    const tightBodyBudget = Math.max(0, maxOutputBytes - exactFooterBytes - 1);
    assembledBody = tightBodyBudget > 0 ? truncateHeadTailWithByteNotice(assembledBody, tightBodyBudget) : "";
    finalText = assembledBody ? `${assembledBody}
${exactFooter}` : sliceUtf8Bytes(exactFooter, maxOutputBytes);
    finalBytes = Buffer.byteLength(finalText, "utf8");
    if (finalBytes > maxOutputBytes) {
      finalText = sliceUtf8Bytes(finalText, maxOutputBytes);
      finalBytes = Buffer.byteLength(finalText, "utf8");
    }
  }
  return {
    text: finalText,
    slimmed: true,
    origBytes,
    slimBytes: finalBytes
  };
}
function selectHeadSignalTail(lines, bodyBudget) {
  if (lines.length === 0) return "";
  const fullJoined = lines.join("\n");
  if (Buffer.byteLength(fullJoined, "utf8") <= bodyBudget) {
    return fullJoined;
  }
  if (lines.length === 1) {
    return truncateHeadTailWithByteNotice(lines[0], bodyBudget);
  }
  const headTargetBytes = Math.max(160, Math.floor(bodyBudget * 0.24));
  const tailTargetBytes = Math.max(240, Math.floor(bodyBudget * 0.42));
  const MAX_HEAD_LINES = 18;
  const MAX_TAIL_LINES = 30;
  const MAX_SIGNAL_LINES = 24;
  const headIndices = [];
  let headBytes = 0;
  for (let i = 0; i < lines.length && headIndices.length < MAX_HEAD_LINES; i++) {
    const lineBytes = Buffer.byteLength(lines[i], "utf8") + (headIndices.length > 0 ? 1 : 0);
    if (headIndices.length > 0 && headBytes + lineBytes > headTargetBytes) break;
    if (headIndices.length === 0 && lineBytes > headTargetBytes) {
      headIndices.push(i);
      headBytes = headTargetBytes;
      break;
    }
    headIndices.push(i);
    headBytes += lineBytes;
  }
  const headEnd = headIndices.length > 0 ? headIndices[headIndices.length - 1] : -1;
  const tailIndicesRev = [];
  let tailBytes = 0;
  const initialTailBudget = Math.max(tailTargetBytes, bodyBudget - headBytes - 120);
  const reserveForSignal = Math.floor(bodyBudget * 0.34);
  const candidateTailMinIdx = Math.max(headEnd + 1, lines.length - MAX_TAIL_LINES);
  const middleSignalIndices = [];
  const seenSignals = /* @__PURE__ */ new Set();
  for (let i = headEnd + 1; i < candidateTailMinIdx; i++) {
    const line = lines[i];
    if (!isHighSignalLine(line)) continue;
    const key = line.trim();
    if (seenSignals.has(key)) continue;
    seenSignals.add(key);
    middleSignalIndices.push(i);
    if (middleSignalIndices.length >= MAX_SIGNAL_LINES) break;
  }
  const effectiveTailBudget = middleSignalIndices.length > 0 ? Math.max(tailTargetBytes, bodyBudget - headBytes - reserveForSignal - 80) : initialTailBudget;
  for (let i = lines.length - 1; i > headEnd && tailIndicesRev.length < MAX_TAIL_LINES; i--) {
    const lineBytes = Buffer.byteLength(lines[i], "utf8") + (tailIndicesRev.length > 0 ? 1 : 0);
    if (tailIndicesRev.length > 0 && tailBytes + lineBytes > effectiveTailBudget) break;
    if (tailIndicesRev.length === 0 && lineBytes > effectiveTailBudget) {
      tailIndicesRev.push(i);
      tailBytes = effectiveTailBudget;
      break;
    }
    tailIndicesRev.push(i);
    tailBytes += lineBytes;
  }
  const tailIndices = tailIndicesRev.reverse();
  const tailStart = tailIndices.length > 0 ? tailIndices[0] : lines.length;
  const chosenSignals = [];
  let signalBudget = Math.max(0, bodyBudget - headBytes - tailBytes - 96);
  let signalBytes = 0;
  if (signalBudget > 40) {
    const seen = /* @__PURE__ */ new Set();
    for (let i = headEnd + 1; i < tailStart && chosenSignals.length < MAX_SIGNAL_LINES; i++) {
      const line = lines[i];
      if (!isHighSignalLine(line)) continue;
      const key = line.trim();
      if (seen.has(key)) continue;
      const lineBytes = Buffer.byteLength(line, "utf8") + (chosenSignals.length > 0 ? 1 : 0);
      if (signalBytes + lineBytes > signalBudget) continue;
      seen.add(key);
      chosenSignals.push(i);
      signalBytes += lineBytes;
    }
  }
  const selected = [...headIndices, ...chosenSignals, ...tailIndices];
  selected.sort((a, b) => a - b);
  const out = [];
  let prev = -1;
  for (const idx of selected) {
    if (idx === prev) continue;
    if (prev !== -1 && idx > prev + 1) {
      out.push(`... [${idx - prev - 1} lines omitted] ...`);
    }
    let text = lines[idx];
    if (idx === 0 && Buffer.byteLength(text, "utf8") > headTargetBytes) {
      text = truncateHeadTailWithByteNotice(text, headTargetBytes);
    } else if (idx === lines.length - 1 && Buffer.byteLength(text, "utf8") > effectiveTailBudget) {
      text = truncateHeadTailWithByteNotice(text, effectiveTailBudget);
    }
    out.push(text);
    prev = idx;
  }
  const joined = out.join("\n");
  return Buffer.byteLength(joined, "utf8") <= bodyBudget ? joined : truncateHeadTailWithByteNotice(joined, bodyBudget);
}

// src/slim-runner.ts
function parseSpecArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--spec" && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (arg.startsWith("--spec=")) {
      return arg.slice("--spec=".length);
    }
  }
  return null;
}
function buildWindowsPowerShellWrapperScript(commandLine) {
  return [
    "$global:LASTEXITCODE = 0",
    "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    commandLine,
    "$__agy_ok = $?",
    "$__agy_ec = $LASTEXITCODE",
    "if (-not $__agy_ok) {",
    "  if ($null -ne $__agy_ec -and $__agy_ec -ne 0) { exit $__agy_ec }",
    "  exit 1",
    "}",
    "exit 0"
  ].join("\n");
}
function encodePowerShellCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}
function allocateSpillTarget(env = process.env, platform = process.platform) {
  if (!isSpillEnabled(env, platform)) return null;
  const spillDir = ensureSafeCacheSubdir("spills", env, platform);
  if (!spillDir) return null;
  const nowMs = Date.now();
  const randHex = crypto.randomBytes(6).toString("hex");
  const fileName = `spill-${nowMs}-run_command-${randHex}.txt`;
  return {
    spillDir,
    fileName,
    filePath: path2.join(spillDir, fileName)
  };
}
function spawnShellCommand(commandLine, cwd, env, platform, preferWindowsFallback = false) {
  if (platform === "win32") {
    const bin = preferWindowsFallback ? "powershell.exe" : "pwsh";
    const encoded = encodePowerShellCommand(buildWindowsPowerShellWrapperScript(commandLine));
    return spawn(
      bin,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }
    );
  }
  return spawn("/bin/sh", ["-c", commandLine], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
}
function runCommandWithCollector(commandLine, collector, cwd = process.cwd(), env = process.env, platform = process.platform) {
  return new Promise((resolve) => {
    let activeChild = null;
    let settled = false;
    const forwardSignal = (sig) => {
      if (activeChild && !activeChild.killed) {
        try {
          activeChild.kill(sig);
        } catch {
        }
      }
    };
    const onSigInt = () => forwardSignal("SIGINT");
    const onSigTerm = () => forwardSignal("SIGTERM");
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
    const done = (exitCode) => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      resolve({ exitCode });
    };
    const launch = (useWindowsFallback) => {
      const child = spawnShellCommand(commandLine, cwd, env, platform, useWindowsFallback);
      activeChild = child;
      let sawFallback = false;
      child.stdout?.on("data", (chunk) => {
        collector.push(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        collector.push(chunk);
      });
      child.on("error", (err) => {
        if (platform === "win32" && !useWindowsFallback && err.code === "ENOENT") {
          sawFallback = true;
          launch(true);
          return;
        }
        collector.push(`agy-fast slim-runner failed to start shell: ${err.message}
`);
        done(1);
      });
      child.on("close", (code, signal) => {
        if (sawFallback) return;
        const exitCode = code !== null ? code : signal ? 128 : 1;
        done(exitCode);
      });
    };
    launch(false);
  });
}
function flushStdoutAndExit(output, exitCode) {
  let exited = false;
  const finish = () => {
    if (exited) return;
    exited = true;
    process.exit(exitCode);
  };
  const failsafe = setTimeout(finish, 300);
  failsafe.unref();
  process.stdout.on("error", finish);
  try {
    if (output.length === 0) {
      finish();
      return;
    }
    process.stdout.write(output, finish);
  } catch {
    finish();
  }
}
async function main() {
  const specPath = parseSpecArg(process.argv.slice(2));
  if (!specPath) {
    process.stderr.write("agy-fast slim-runner: missing --spec <path>\n");
    process.exit(2);
    return;
  }
  let commandLine = "";
  try {
    const raw = fs3.readFileSync(specPath, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.commandLine === "string" && parsed.commandLine.trim().length > 0) {
      commandLine = parsed.commandLine;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`agy-fast slim-runner: failed to read spec: ${msg}
`);
    process.exit(2);
    return;
  } finally {
    try {
      fs3.unlinkSync(specPath);
    } catch {
    }
  }
  if (!commandLine) {
    process.stderr.write("agy-fast slim-runner: spec missing commandLine\n");
    process.exit(2);
    return;
  }
  const spillTarget = allocateSpillTarget();
  const collector = createBoundedStreamCollector({
    logFilePath: spillTarget?.filePath,
    maxLogBytes: DEFAULT_MAX_LOG_BYTES
  });
  const { exitCode } = await runCommandWithCollector(commandLine, collector);
  const collected = collector.finish();
  const compressed = compressCommandOutput(collected.text, {
    logFilePath: collected.logFilePath,
    exitCode,
    origTotalBytes: collected.totalBytes,
    logCapHit: collected.logCapHit,
    maxLogBytes: DEFAULT_MAX_LOG_BYTES
  });
  if (!compressed.slimmed) {
    if (spillTarget?.filePath) {
      try {
        fs3.unlinkSync(spillTarget.filePath);
      } catch {
      }
    }
    flushStdoutAndExit(compressed.text, exitCode);
    return;
  }
  if (spillTarget && collected.logFilePath) {
    rotateSpillFiles(spillTarget.spillDir, spillTarget.fileName);
  }
  const out = compressed.text.endsWith("\n") ? compressed.text : `${compressed.text}
`;
  flushStdoutAndExit(out, exitCode);
}
function isBuiltRunnerEntrypoint() {
  try {
    return path2.basename(fileURLToPath(import.meta.url)) === "slim-runner.mjs";
  } catch {
    return false;
  }
}
if (isBuiltRunnerEntrypoint()) {
  void main();
}
export {
  buildWindowsPowerShellWrapperScript
};
