// agy-fast PreInvocation Session Handoff Hook (bundled zero-dependency ESM)


// src/pre-invocation-handoff.ts
import crypto2 from "node:crypto";
import fs3 from "node:fs";
import path3 from "node:path";
import { fileURLToPath } from "node:url";

// src/utils/output-filter.ts
var ANSI_REGEX = (
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g
);
function stripAnsi(text) {
  return text.replace(ANSI_REGEX, "");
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
function sliceSafeCharsTail(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  let start = text.length - limit;
  if (start < text.length) {
    const firstCode = text.charCodeAt(start);
    if (firstCode >= 56320 && firstCode <= 57343) {
      start += 1;
    }
  }
  return text.slice(start);
}
function truncateHeadTailWithNotice(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit < 120) {
    return truncateWithNotice(text, limit);
  }
  const maxMarkerLen = `
... [truncated: folded ${text.length} middle chars; total ${text.length} chars] ...
`.length;
  const contentBudget = limit - maxMarkerLen;
  if (contentBudget < 40) {
    return truncateWithNotice(text, limit);
  }
  const headBudget = Math.max(16, Math.floor(contentBudget * 0.38));
  const tailBudget = Math.max(24, contentBudget - headBudget);
  let head = sliceSafeChars(text, headBudget);
  const lastNewline = head.lastIndexOf("\n");
  if (lastNewline > headBudget * 0.5) {
    head = head.slice(0, lastNewline);
  }
  let tail = sliceSafeCharsTail(text, tailBudget);
  const firstNewline = tail.indexOf("\n");
  if (firstNewline !== -1 && tail.length - (firstNewline + 1) > tailBudget * 0.5) {
    tail = tail.slice(firstNewline + 1);
  }
  const omittedChars = Math.max(1, text.length - head.length - tail.length);
  const marker = `
... [truncated: folded ${omittedChars} middle chars; total ${text.length} chars] ...
`;
  const result = `${head}${marker}${tail}`;
  return result.length <= limit ? result : truncateWithNotice(result, limit);
}
function truncateWithNotice(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit < 48) {
    if (limit <= 3) return sliceSafeChars(text, limit);
    return `${sliceSafeChars(text, limit - 3)}...`;
  }
  const maxNoticeLen = `
... [truncated: showed ${text.length} of ${text.length} chars]`.length;
  const cutoff = Math.max(0, limit - maxNoticeLen);
  if (cutoff < 8) {
    return `${sliceSafeChars(text, limit - 3)}...`;
  }
  let slice = sliceSafeChars(text, cutoff);
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > cutoff * 0.6) {
    slice = slice.slice(0, lastNewline);
  }
  const result = `${slice}
... [truncated: showed ${slice.length} of ${text.length} chars]`;
  return result.length <= limit ? result : sliceSafeChars(result, limit);
}

// src/utils/session-handoff.ts
import fs2 from "node:fs";
import { createReadStream, promises as fsp } from "node:fs";
import os2 from "node:os";
import path2 from "node:path";
import readline from "node:readline";

// src/utils/spill.ts
import crypto from "node:crypto";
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
function resolveDefaultSpillPaths(env = process.env, platform = process.platform) {
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, "agy-fast");
  const spillDir = path.join(cacheDir, "spills");
  return { cacheDir, spillDir, strictDirs: [cacheParent, cacheDir, spillDir] };
}
function resolveSpillPaths(env = process.env, platform = process.platform) {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir = path.resolve(customCache);
    const spillDir = path.join(cacheDir, "spills");
    return { cacheDir, spillDir, strictDirs: [cacheDir, spillDir] };
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base = path.resolve(geminiHome);
    const cacheParent = path.join(base, "cache");
    const cacheDir = path.join(cacheParent, "agy-fast");
    const spillDir = path.join(cacheDir, "spills");
    return { cacheDir, spillDir, strictDirs: [base, cacheParent, cacheDir, spillDir] };
  }
  return resolveDefaultSpillPaths(env, platform);
}
function formatSpillByteSize(bytes) {
  const safe = Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0;
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}
function formatSpillFooter(filePath, byteLength) {
  return `
... [Full output saved: ${filePath} (${formatSpillByteSize(byteLength)}); inspect with read_file(StartLine, EndLine) or batch_search]`;
}
function capSpillContent(rawContent, maxBytes = SPILL_MAX_FILE_BYTES) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : SPILL_MAX_FILE_BYTES;
  const originalBytes = Buffer.byteLength(rawContent, "utf8");
  if (originalBytes <= limit) {
    return { payload: rawContent, bytes: originalBytes, originalBytes, capped: false };
  }
  const capNote = `
... [spill capped at 2 MiB; original ${originalBytes} bytes]
`;
  const noteBytes = Buffer.byteLength(capNote, "utf8");
  if (limit <= noteBytes) {
    const sliced2 = sliceUtf8Bytes(rawContent, limit);
    return {
      payload: sliced2,
      bytes: Buffer.byteLength(sliced2, "utf8"),
      originalBytes,
      capped: true
    };
  }
  const sliced = sliceUtf8Bytes(rawContent, limit - noteBytes);
  const payload = `${sliced}${capNote}`;
  return {
    payload,
    bytes: Buffer.byteLength(payload, "utf8"),
    originalBytes,
    capped: true
  };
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
function readSafeSpillFlagFromCacheDir(cacheDir, strictDirs, platform) {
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
    return parseSpillConfigValue(parsed.spill);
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
function readSpillConfigEnabled(env, platform) {
  const paths = resolveSpillPaths(env, platform);
  if (!paths) return true;
  const primaryFlag = readSafeSpillFlagFromCacheDir(
    paths.cacheDir,
    paths.strictDirs.slice(0, -1),
    platform
  );
  if (primaryFlag !== null) return primaryFlag;
  const hasCustomCache = Boolean(getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim());
  const hasGeminiHome = Boolean(getEnvValue(env, "GEMINI_HOME", platform)?.trim());
  if (!hasCustomCache && hasGeminiHome) {
    const canonicalPaths = resolveDefaultSpillPaths(env, platform);
    if (canonicalPaths) {
      const caseInsensitive = platform === "win32" || platform === "darwin";
      const canonicalKey = caseInsensitive ? canonicalPaths.cacheDir.toLowerCase() : canonicalPaths.cacheDir;
      const primaryKey = caseInsensitive ? paths.cacheDir.toLowerCase() : paths.cacheDir;
      if (canonicalKey !== primaryKey) {
        const fallbackFlag = readSafeSpillFlagFromCacheDir(
          canonicalPaths.cacheDir,
          canonicalPaths.strictDirs.slice(0, -1),
          platform
        );
        if (fallbackFlag !== null) return fallbackFlag;
      }
    }
  }
  return true;
}
function ensureSafeSpillDir(paths, platform) {
  const { cacheDir, spillDir, strictDirs } = paths;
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
  let cur = spillDir;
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
      fs.chmodSync(spillDir, 448);
    } catch {
      return null;
    }
  }
  try {
    const realCache = fs.realpathSync(cacheDir);
    const realSpill = fs.realpathSync(spillDir);
    if (path.dirname(realSpill) !== realCache || path.basename(realSpill) !== "spills") {
      return null;
    }
    if (!verifyRealDir(realSpill, platform, true)) return null;
    return realSpill;
  } catch {
    return null;
  }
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
function buildSpillFileName(tool, timestampMs, randomHex) {
  const safeTs = Math.max(0, Math.trunc(timestampMs));
  return `spill-${safeTs}-${tool}-${randomHex}.txt`;
}
function writeExclusiveSpillFile(realSpillDir, tool, timestampMs, initialRandomHex, payload, platform) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const randHex = attempt === 0 ? initialRandomHex : crypto.randomBytes(6).toString("hex");
    const fileName = buildSpillFileName(tool, timestampMs, randHex);
    const realTarget = path.join(realSpillDir, fileName);
    let fd;
    try {
      fd = fs.openSync(realTarget, "wx", 384);
      fs.writeFileSync(fd, payload, "utf8");
      if (platform !== "win32") {
        fs.fchmodSync(fd, 384);
      }
      fs.closeSync(fd);
      fd = void 0;
      return fileName;
    } catch (err) {
      const code = err?.code;
      if (fd !== void 0) {
        try {
          fs.closeSync(fd);
        } catch {
        }
        fd = void 0;
        try {
          fs.unlinkSync(realTarget);
        } catch {
        }
      }
      if (code === "EEXIST") continue;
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
  return null;
}
function writeSpillFile(options) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (!isSpillEnabled(env, platform)) return null;
  const paths = resolveSpillPaths(env, platform);
  if (!paths) return null;
  try {
    const realSpillDir = ensureSafeSpillDir(paths, platform);
    if (!realSpillDir) return null;
    const capped = capSpillContent(options.rawContent, options.maxFileBytes ?? SPILL_MAX_FILE_BYTES);
    const nowMs = options.nowMs !== void 0 && Number.isFinite(options.nowMs) ? Math.max(0, Math.trunc(options.nowMs)) : Date.now();
    const initialRandomHex = crypto.randomBytes(6).toString("hex");
    const writtenName = writeExclusiveSpillFile(
      realSpillDir,
      options.tool,
      nowMs,
      initialRandomHex,
      capped.payload,
      platform
    );
    if (!writtenName) return null;
    rotateSpillFiles(
      realSpillDir,
      writtenName,
      nowMs,
      options.maxFiles ?? SPILL_MAX_FILES,
      options.ttlMs ?? SPILL_TTL_MS
    );
    const filePath = path.join(paths.spillDir, writtenName);
    return {
      filePath,
      fileName: writtenName,
      bytes: capped.bytes,
      originalBytes: capped.originalBytes,
      capped: capped.capped,
      footer: formatSpillFooter(filePath, capped.bytes)
    };
  } catch {
    return null;
  }
}

// src/utils/session-handoff.ts
var DEFAULT_HANDOFF_MAX_BYTES = 8500;
var DEFAULT_HANDOFF_MAX_TOOL_CHARS = 420;
var MAX_CANDIDATE_SESSION_UUIDS = 6;
var HANDOFF_CONFIG_MAX_BYTES = 64 * 1024;
var MAX_HYDRATE_FULL_FILE_BYTES = 64 * 1024 * 1024;
var DISABLED_VALUES2 = /* @__PURE__ */ new Set(["0", "off", "false", "no"]);
var ENABLED_VALUES2 = /* @__PURE__ */ new Set(["1", "on", "true", "yes"]);
var SESSION_UUID_RE = /(?:conversation:\/\/)?(?<![0-9a-fA-F-])([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?![0-9a-fA-F-])/gi;
var SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
var READ_FILE_TOOL_NAMES = /* @__PURE__ */ new Set([
  "read_file",
  "view_file",
  "view_code_item",
  "cat_file"
]);
var EDIT_FILE_TOOL_NAMES = /* @__PURE__ */ new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "apply_edits",
  "mcp_agy-fast_fast_apply_edits"
]);
var REWIND_STATUS_RE = /^(?:REWOUND|DELETED|SUPERSEDED|ROLLED_BACK)$/i;
var REWIND_STEP_TYPE_RE = /^(?:REWIND|ROLLBACK|STEP_REWIND|BRANCH_REWIND)$/i;
var CHECKPOINT_STEP_TYPE_RE = /^(?:CHECKPOINT|COMPACTION|COMPACTION_SUMMARY)$/i;
var TOOL_RESULT_STEP_TYPE_RE = /^(?:GENERIC|TOOL_RESULT|TOOL_OUTPUT)$/i;
var CONSTRAINT_LINE_RE = /\b(?:must|never|do not|don't|strictly|invariant|constraint|decision|forbidden|required|do NOT|always|keep\b|avoid\b|zero external|read-only|fail-open|fail-closed)\b/i;
var FILE_PATH_EXTRACT_RE = /(?:^|[\s(`"'])((?:[A-Za-z]:[\\/]|[./~])?[\w.-]+(?:[\\/][\w.-]+)+\.[A-Za-z0-9]{1,10})(?=$|[\s)`"',:;])/g;
function getEnvValue2(env, key, platform = process.platform) {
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
function hasUnsafeControlChars2(p) {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}
function getPrivateHomeDir2(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const userProfile = getEnvValue2(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const drive = getEnvValue2(env, "HOMEDRIVE", platform);
    const homePath = getEnvValue2(env, "HOMEPATH", platform);
    const driveHome = drive && homePath ? `${drive}${homePath}`.trim() : "";
    if (driveHome) return driveHome;
    const home = getEnvValue2(env, "HOME", platform)?.trim();
    if (home) return home;
  } else {
    const home = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (home) return home;
  }
  try {
    const fallback = os2.homedir()?.trim();
    return fallback || null;
  } catch {
    return null;
  }
}
function resolveHandoffCacheDir(env = process.env, platform = process.platform) {
  const customCache = getEnvValue2(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars2(customCache)) return null;
    return path2.resolve(customCache);
  }
  const geminiHome = getEnvValue2(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars2(geminiHome)) return null;
    return path2.join(path2.resolve(geminiHome), "cache", "agy-fast");
  }
  const home = getPrivateHomeDir2(env, platform);
  if (!home || hasUnsafeControlChars2(home)) return null;
  return path2.join(path2.resolve(home), ".gemini", "cache", "agy-fast");
}
function isOwnedByCurrentUser2(st, platform) {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}
function parseBoolConfigValue(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    if (!norm) return null;
    if (DISABLED_VALUES2.has(norm)) return false;
    if (ENABLED_VALUES2.has(norm)) return true;
  }
  return null;
}
function readSafeHandoffConfigFlag(cacheDir, platform) {
  let realCacheDir;
  try {
    const dirSt = fs2.lstatSync(cacheDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory() || !isOwnedByCurrentUser2(dirSt, platform)) {
      return null;
    }
    realCacheDir = fs2.realpathSync(cacheDir);
  } catch {
    return null;
  }
  const configPath = path2.join(realCacheDir, "config.json");
  let fd;
  try {
    const st = fs2.lstatSync(configPath);
    if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser2(st, platform) || st.size > HANDOFF_CONFIG_MAX_BYTES) {
      return null;
    }
    const noFollow = platform !== "win32" && typeof fs2.constants.O_NOFOLLOW === "number" ? fs2.constants.O_NOFOLLOW : 0;
    fd = fs2.openSync(configPath, fs2.constants.O_RDONLY | noFollow);
    const fdStat = fs2.fstatSync(fd);
    if (!fdStat.isFile() || !isOwnedByCurrentUser2(fdStat, platform) || fdStat.size > HANDOFF_CONFIG_MAX_BYTES) {
      return null;
    }
    const raw = fs2.readFileSync(fd, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parseBoolConfigValue(parsed.sessionHandoff);
  } catch {
    return null;
  } finally {
    if (fd !== void 0) {
      try {
        fs2.closeSync(fd);
      } catch {
      }
    }
  }
}
function isSessionHandoffEnabled(env = process.env, platform = process.platform) {
  const raw = getEnvValue2(env, "AGY_FAST_SESSION_HANDOFF", platform)?.trim().toLowerCase();
  if (raw) {
    if (DISABLED_VALUES2.has(raw)) return false;
    if (ENABLED_VALUES2.has(raw)) return true;
  }
  const cacheDir = resolveHandoffCacheDir(env, platform);
  if (cacheDir) {
    const flag = readSafeHandoffConfigFlag(cacheDir, platform);
    if (flag !== null) return flag;
  }
  return true;
}
function extractCandidateSessionUuids(text, excludeConvId) {
  if (!text || text.length < 36) return [];
  const excluded = excludeConvId?.trim().replace(/^conversation:\/\//i, "").trim().toLowerCase() ?? "";
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  SESSION_UUID_RE.lastIndex = 0;
  let m;
  while ((m = SESSION_UUID_RE.exec(text)) !== null) {
    const uuid = m[1].toLowerCase();
    if (uuid === excluded || seen.has(uuid)) continue;
    seen.add(uuid);
    out.push(uuid);
    if (out.length >= MAX_CANDIDATE_SESSION_UUIDS) break;
  }
  return out;
}
function inferAppDataDirFromPath(rawPath) {
  if (!rawPath || typeof rawPath !== "string" || !rawPath.trim()) return null;
  const resolved = path2.resolve(rawPath.trim());
  const normalized = resolved.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const marker = "/brain/";
  const idx = lower.lastIndexOf(marker);
  if (idx > 0) {
    const parent = resolved.slice(0, idx);
    if (parent) return parent;
  }
  if (lower.endsWith("/brain")) {
    return path2.dirname(resolved);
  }
  return null;
}
function resolveDefaultAppDataDir(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (options.appDataDir?.trim()) {
    if (hasUnsafeControlChars2(options.appDataDir)) return null;
    return path2.resolve(options.appDataDir.trim());
  }
  const fromArtifact = inferAppDataDirFromPath(options.artifactDirectoryPath);
  if (fromArtifact) return fromArtifact;
  const fromTranscript = inferAppDataDirFromPath(options.transcriptPath);
  if (fromTranscript) return fromTranscript;
  const envAppData = getEnvValue2(env, "ANTIGRAVITY_APP_DATA_DIR", platform)?.trim();
  if (envAppData && !hasUnsafeControlChars2(envAppData)) {
    return path2.resolve(envAppData);
  }
  const geminiHome = getEnvValue2(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome && !hasUnsafeControlChars2(geminiHome)) {
    return path2.join(path2.resolve(geminiHome), "antigravity");
  }
  const home = getPrivateHomeDir2(env, platform);
  if (!home || hasUnsafeControlChars2(home)) return null;
  return path2.join(path2.resolve(home), ".gemini", "antigravity");
}
function isSafeConvId(convId) {
  return Boolean(convId) && SAFE_CONV_ID_RE.test(convId) && convId !== "." && convId !== ".." && !convId.includes("..");
}
function getTranscriptPathsForSession(appDataDir, convId) {
  if (!appDataDir || !isSafeConvId(convId)) return null;
  const logsDir = path2.join(path2.resolve(appDataDir), "brain", convId, ".system_generated", "logs");
  return {
    compactPath: path2.join(logsDir, "transcript.jsonl"),
    fullPath: path2.join(logsDir, "transcript_full.jsonl")
  };
}
function isRegularFileSync(filePath) {
  try {
    return fs2.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
function hasLocalTranscriptSync(appDataDir, convId) {
  const paths = getTranscriptPathsForSession(appDataDir, convId);
  if (!paths) return false;
  return isRegularFileSync(paths.compactPath) || isRegularFileSync(paths.fullPath);
}
function isPlainRecord(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}
function stripThinkingFields(raw) {
  const step = {};
  if (typeof raw.step_index === "number" && Number.isInteger(raw.step_index)) {
    step.step_index = raw.step_index;
  } else if (typeof raw.stepIndex === "number" && Number.isInteger(raw.stepIndex)) {
    step.step_index = raw.stepIndex;
  }
  if (typeof raw.id === "string") step.id = raw.id;
  if (typeof raw.call_id === "string") step.call_id = raw.call_id;
  if (typeof raw.tool_call_id === "string") step.tool_call_id = raw.tool_call_id;
  if (typeof raw.source === "string") step.source = raw.source;
  if (typeof raw.type === "string") step.type = raw.type;
  if (typeof raw.status === "string") step.status = raw.status;
  if (raw.error !== void 0) step.error = raw.error;
  if (typeof raw.created_at === "string") step.created_at = raw.created_at;
  if (typeof raw.model === "string") step.model = raw.model;
  if (typeof raw.response === "string") step.response = raw.response;
  if (typeof raw.content === "string") step.content = raw.content;
  if (typeof raw.summary === "string") step.summary = raw.summary;
  if (typeof raw.text === "string") step.text = raw.text;
  if (typeof raw.message === "string") step.message = raw.message;
  if (Array.isArray(raw.tool_calls)) {
    step.tool_calls = raw.tool_calls.filter(isPlainRecord);
  }
  if (Array.isArray(raw.truncated_fields)) {
    step.truncated_fields = raw.truncated_fields.filter(
      (f) => typeof f === "string"
    );
  }
  return step;
}
function isExplicitlyRewoundStep(raw) {
  if (raw.rewound === true || raw.isRewound === true || raw.is_rewound === true || raw.deleted === true || raw.isDeleted === true || raw.is_deleted === true || raw.superseded === true || raw.is_superseded === true) {
    return true;
  }
  if (typeof raw.status === "string" && REWIND_STATUS_RE.test(raw.status.trim())) {
    return true;
  }
  return false;
}
function getRewindTargetIndex(raw) {
  const candidates = [
    raw.rewind_to_step_index,
    raw.target_step_index,
    raw.rewindToStepIndex,
    raw.targetStepIndex,
    raw.step_index,
    raw.stepIndex
  ];
  for (const cand of candidates) {
    if (typeof cand === "number" && Number.isInteger(cand) && cand >= 0) {
      return cand;
    }
  }
  return null;
}
async function streamParseTranscriptFile(filePath) {
  const st = await fsp.stat(filePath);
  const activeSteps = [];
  let totalLines = 0;
  let malformedLines = 0;
  let rewoundSteps = 0;
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      totalLines += 1;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        malformedLines += 1;
        continue;
      }
      if (!isPlainRecord(parsed)) {
        malformedLines += 1;
        continue;
      }
      if (isExplicitlyRewoundStep(parsed)) {
        rewoundSteps += 1;
        continue;
      }
      if (typeof parsed.type === "string" && REWIND_STEP_TYPE_RE.test(parsed.type.trim())) {
        const targetIdx = getRewindTargetIndex(parsed);
        if (targetIdx !== null) {
          const cutIdx = activeSteps.findIndex(
            (s) => typeof s.step_index === "number" && s.step_index >= targetIdx
          );
          if (cutIdx !== -1) {
            rewoundSteps += activeSteps.length - cutIdx;
            activeSteps.length = cutIdx;
          }
        }
        continue;
      }
      const cleanStep = stripThinkingFields(parsed);
      if (typeof cleanStep.step_index === "number") {
        const lastIdx = activeSteps.length - 1;
        const lastStepIndex = lastIdx >= 0 ? activeSteps[lastIdx].step_index : void 0;
        if (lastStepIndex !== void 0 && cleanStep.step_index <= lastStepIndex) {
          const cutIdx = activeSteps.findIndex(
            (s) => typeof s.step_index === "number" && s.step_index >= cleanStep.step_index
          );
          if (cutIdx !== -1) {
            rewoundSteps += activeSteps.length - cutIdx;
            activeSteps.length = cutIdx;
          }
        }
      }
      activeSteps.push(cleanStep);
    }
  } finally {
    stream.on("error", () => {
    });
    rl.close();
    stream.destroy();
  }
  return {
    steps: activeSteps,
    rawBytes: st.size,
    totalLines,
    malformedLines,
    rewoundSteps,
    sourcePath: filePath
  };
}
async function hydrateImportantTruncatedSteps(loaded, fullPath) {
  const neededIndices = /* @__PURE__ */ new Set();
  for (const step of loaded.steps) {
    if (typeof step.step_index !== "number" || !Array.isArray(step.truncated_fields) || step.truncated_fields.length === 0) {
      continue;
    }
    const type = step.type ?? "";
    if (type === "USER_INPUT" || CHECKPOINT_STEP_TYPE_RE.test(type) || type === "PLANNER_RESPONSE" && step.truncated_fields.includes("response")) {
      neededIndices.add(step.step_index);
    }
  }
  if (neededIndices.size === 0) return;
  try {
    const fullStat = await fsp.stat(fullPath);
    if (!fullStat.isFile() || fullStat.size > MAX_HYDRATE_FULL_FILE_BYTES) return;
  } catch {
    return;
  }
  const hydrated = /* @__PURE__ */ new Map();
  const stream = createReadStream(fullPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isPlainRecord(parsed) || isExplicitlyRewoundStep(parsed)) continue;
      const idx = typeof parsed.step_index === "number" ? parsed.step_index : typeof parsed.stepIndex === "number" ? parsed.stepIndex : void 0;
      if (idx !== void 0 && neededIndices.has(idx)) {
        hydrated.set(idx, stripThinkingFields(parsed));
      }
    }
  } finally {
    stream.on("error", () => {
    });
    rl.close();
    stream.destroy();
  }
  for (const step of loaded.steps) {
    if (typeof step.step_index !== "number") continue;
    const replacement = hydrated.get(step.step_index);
    if (!replacement) continue;
    if (replacement.content && step.truncated_fields?.includes("content")) {
      step.content = replacement.content;
    }
    if (replacement.response && step.truncated_fields?.includes("response")) {
      step.response = replacement.response;
    }
    if (replacement.summary && step.truncated_fields?.includes("summary")) {
      step.summary = replacement.summary;
    }
  }
}
async function loadActiveTranscript(compactPath, fullPath) {
  const hasCompact = Boolean(compactPath && isRegularFileSync(compactPath));
  const hasFull = Boolean(fullPath && isRegularFileSync(fullPath));
  if (!hasCompact && !hasFull) {
    throw new Error("No transcript file found");
  }
  if (hasCompact && compactPath) {
    const loaded = await streamParseTranscriptFile(compactPath);
    if (hasFull && fullPath && fullPath !== compactPath) {
      await hydrateImportantTruncatedSteps(loaded, fullPath).catch(() => {
      });
    }
    return loaded;
  }
  return streamParseTranscriptFile(fullPath);
}
function unwrapJsonString(val) {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
    }
  }
  return val;
}
function parseToolCallArgs(call) {
  const raw = call.args ?? call.arguments;
  if (!raw) return void 0;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (isPlainRecord(parsed)) return parsed;
    } catch {
      return void 0;
    }
    return void 0;
  }
  return isPlainRecord(raw) ? raw : void 0;
}
function getStepText(step) {
  const raw = step.content ?? step.summary ?? step.response ?? step.text ?? step.message ?? "";
  return typeof raw === "string" ? raw : "";
}
function cleanUserText(raw) {
  let text = raw.trim();
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  if (m?.[1]) {
    text = m[1].trim();
  }
  return text.replace(/\r\n/g, "\n").trim();
}
function cleanToolResultContent(raw) {
  let text = stripAnsi(raw).replace(/\r\n/g, "\n");
  text = text.replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/i, "");
  return text.trim();
}
function collapseToSingleLine(raw, maxChars) {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  if (maxChars <= 3) return sliceSafeChars(single, maxChars);
  return `${sliceSafeChars(single, maxChars - 3)}...`;
}
function normalizeKeywordList(input) {
  if (!input) return [];
  const rawItems = Array.isArray(input) ? input : input.split(",");
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of rawItems) {
    const cleaned = item.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}
function matchesAnyKeyword(text, keywords) {
  if (!text || keywords.length === 0) return null;
  const lower = text.toLowerCase();
  for (const kw of keywords) {
    if (lower.includes(kw.toLowerCase())) return kw;
  }
  return null;
}
function getToolPrimaryTarget(name, args) {
  if (!args) return "";
  const pathVal = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.file_path ?? args.filePath;
  if (typeof pathVal === "string" && pathVal.trim()) {
    const p = unwrapJsonString(pathVal).trim();
    const start = args.StartLine ?? args.startLine;
    const end = args.EndLine ?? args.endLine;
    if (start !== void 0 || end !== void 0) {
      return `${p} L${String(start ?? 1)}-${String(end ?? "")}`;
    }
    return p;
  }
  const cmdVal = args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd;
  if (typeof cmdVal === "string" && cmdVal.trim()) {
    return collapseToSingleLine(unwrapJsonString(cmdVal), 120);
  }
  if (name.includes("apply_edits") && args.edits) {
    const editsStr = typeof args.edits === "string" ? args.edits : JSON.stringify(args.edits);
    return collapseToSingleLine(editsStr, 120);
  }
  if (name.includes("batch_search") && args.queries) {
    const qStr = typeof args.queries === "string" ? args.queries : JSON.stringify(args.queries);
    return collapseToSingleLine(qStr, 120);
  }
  const summaryVal = args.toolSummary ?? args.query ?? args.pattern;
  if (typeof summaryVal === "string" && summaryVal.trim()) {
    return collapseToSingleLine(unwrapJsonString(summaryVal), 100);
  }
  return "";
}
function formatToolCallAndResult(call, resultStep, maxToolChars) {
  const name = (call.name ?? "tool").trim();
  const lowerName = name.toLowerCase();
  const args = parseToolCallArgs(call);
  const target = getToolPrimaryTarget(lowerName, args);
  const callHeader = target ? `${name}(${target})` : `${name}()`;
  const rawResult = resultStep ? cleanToolResultContent(getStepText(resultStep)) : "";
  if (READ_FILE_TOOL_NAMES.has(lowerName) && maxToolChars < 1e3) {
    if (!rawResult) return `  > ${callHeader}`;
    const resultBytes = Buffer.byteLength(rawResult, "utf8");
    const lineCount = rawResult.split("\n").length;
    const firstRawLine = (rawResult.split("\n")[0] ?? "").trim();
    const metaNote = /^(?:Showing lines |Partial read )/i.test(firstRawLine) ? `; ${collapseToSingleLine(firstRawLine, 80)}` : "";
    return `  > ${callHeader} -> [read_file body stripped; ${formatSpillByteSize(resultBytes)}, ${lineCount} lines${metaNote}]`;
  }
  if (!rawResult) {
    return `  > ${callHeader}`;
  }
  const foldedResult = rawResult.length > maxToolChars ? truncateHeadTailWithNotice(rawResult, maxToolChars) : rawResult;
  const indented = foldedResult.split("\n").map((l) => `    ${l}`).join("\n");
  return `  > ${callHeader}
${indented}`;
}
function groupStepsIntoTurns(steps, maxToolChars) {
  const turns = [];
  let current = null;
  const ensureTurn = () => {
    if (!current) {
      current = {
        userText: "",
        userStepIndex: null,
        assistantResponses: [],
        toolTraces: [],
        errors: [],
        combinedText: ""
      };
      turns.push(current);
    }
    return current;
  };
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const type = step.type ?? "";
    if (type === "USER_INPUT") {
      const text = cleanUserText(getStepText(step));
      if (!text) continue;
      current = {
        userText: text,
        userStepIndex: step.step_index ?? null,
        assistantResponses: [],
        toolTraces: [],
        errors: [],
        combinedText: text
      };
      turns.push(current);
      continue;
    }
    if (type === "PLANNER_RESPONSE") {
      const turn = ensureTurn();
      const resp = (step.response ?? "").replace(/\r\n/g, "\n").trim();
      if (resp) {
        turn.assistantResponses.push(resp);
      }
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length > 0) {
        const resultSteps = [];
        let j = i + 1;
        while (j < steps.length) {
          const nxt = steps[j];
          const nt = nxt.type ?? "";
          if (nt === "USER_INPUT" || nt === "PLANNER_RESPONSE" || CHECKPOINT_STEP_TYPE_RE.test(nt)) {
            break;
          }
          if (TOOL_RESULT_STEP_TYPE_RE.test(nt)) {
            resultSteps.push(nxt);
          }
          j += 1;
        }
        const byCallId = /* @__PURE__ */ new Map();
        const byStepIdx = /* @__PURE__ */ new Map();
        for (const rs of resultSteps) {
          const cid = rs.tool_call_id ?? rs.call_id ?? rs.id;
          if (cid) byCallId.set(cid, rs);
          if (typeof rs.step_index === "number") byStepIdx.set(rs.step_index, rs);
        }
        for (let cIdx = 0; cIdx < calls.length; cIdx++) {
          const call = calls[cIdx];
          const cid = call.tool_call_id ?? call.call_id ?? call.id;
          let matchedResult = cid ? byCallId.get(cid) : void 0;
          if (!matchedResult && typeof step.step_index === "number") {
            matchedResult = byStepIdx.get(step.step_index + 1 + cIdx);
          }
          if (!matchedResult && resultSteps.length === calls.length) {
            matchedResult = resultSteps[cIdx];
          }
          turn.toolTraces.push(formatToolCallAndResult(call, matchedResult, maxToolChars));
        }
      }
      continue;
    }
    if (type === "ERROR_MESSAGE") {
      const errText = collapseToSingleLine(
        getStepText(step) || (typeof step.error === "string" ? step.error : ""),
        220
      );
      if (errText) {
        ensureTurn().errors.push(errText);
      }
    }
  }
  for (const t of turns) {
    t.combinedText = [t.userText, ...t.assistantResponses, ...t.toolTraces, ...t.errors].filter(Boolean).join("\n");
  }
  return turns.filter(
    (t) => t.userText.length > 0 || t.assistantResponses.length > 0 || t.toolTraces.length > 0 || t.errors.length > 0
  );
}
function renderTurns(turns, mode, preserveKeywords, dropKeywords) {
  const blocks = [];
  for (const turn of turns) {
    const matchedDrop = dropKeywords.length > 0 && !matchesAnyKeyword(turn.combinedText, preserveKeywords) ? matchesAnyKeyword(turn.combinedText, dropKeywords) : null;
    if (matchedDrop) {
      const summary = collapseToSingleLine(
        turn.userText || turn.assistantResponses[0] || "(folded turn)",
        110
      );
      blocks.push(`- [folded topic "${matchedDrop}"]: ${summary}`);
      continue;
    }
    const lines = [];
    if (turn.userText) {
      lines.push(`U: ${turn.userText}`);
    }
    if (mode === "compact" && turn.toolTraces.length > 0) {
      lines.push(...turn.toolTraces);
    }
    if (turn.errors.length > 0) {
      for (const err of turn.errors) {
        lines.push(`ERR: ${err}`);
      }
    }
    for (const resp of turn.assistantResponses) {
      lines.push(`A: ${resp}`);
    }
    if (lines.length > 0) {
      blocks.push(lines.join("\n"));
    }
  }
  return blocks.join("\n\n");
}
function extractPinnedInvariants(steps, preserveKeywords) {
  const preservedLines = [];
  const preservedSeen = /* @__PURE__ */ new Set();
  const touchedFiles = /* @__PURE__ */ new Set();
  const constraintLines = [];
  const constraintSeen = /* @__PURE__ */ new Set();
  const addPreserved = (line) => {
    const norm = collapseToSingleLine(line, 180);
    if (!norm) return;
    const key = norm.toLowerCase();
    if (preservedSeen.has(key) || preservedLines.length >= 10) return;
    preservedSeen.add(key);
    preservedLines.push(norm);
  };
  const addConstraint = (line) => {
    const norm = collapseToSingleLine(line, 160);
    if (!norm || norm.length < 12) return;
    const key = norm.toLowerCase();
    if (constraintSeen.has(key) || preservedSeen.has(key) || constraintLines.length >= 6) return;
    constraintSeen.add(key);
    constraintLines.push(norm);
  };
  const scanFilePaths = (text) => {
    if (touchedFiles.size >= 16) return;
    FILE_PATH_EXTRACT_RE.lastIndex = 0;
    let m;
    while ((m = FILE_PATH_EXTRACT_RE.exec(text)) !== null) {
      const candidate = m[1].replace(/\\/g, "/");
      if (candidate.length > 100 || candidate.startsWith("http")) continue;
      touchedFiles.add(candidate);
      if (touchedFiles.size >= 16) break;
    }
  };
  for (const step of steps) {
    const type = step.type ?? "";
    if (type === "USER_INPUT") {
      const text = cleanUserText(getStepText(step));
      scanFilePaths(text);
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (preserveKeywords.length > 0 && matchesAnyKeyword(trimmed, preserveKeywords)) {
          addPreserved(trimmed);
        } else if (CONSTRAINT_LINE_RE.test(trimmed)) {
          addConstraint(trimmed);
        }
      }
      continue;
    }
    if (type === "PLANNER_RESPONSE") {
      const resp = (step.response ?? "").trim();
      if (resp) {
        if (preserveKeywords.length > 0) {
          for (const line of resp.split("\n")) {
            const trimmed = line.trim();
            if (trimmed && matchesAnyKeyword(trimmed, preserveKeywords)) {
              addPreserved(trimmed);
            }
          }
        }
      }
      if (Array.isArray(step.tool_calls)) {
        for (const call of step.tool_calls) {
          const lowerName = (call.name ?? "").toLowerCase();
          const args = parseToolCallArgs(call);
          if (!args) continue;
          if (EDIT_FILE_TOOL_NAMES.has(lowerName)) {
            const p = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.file_path;
            if (typeof p === "string" && p.trim()) {
              touchedFiles.add(unwrapJsonString(p).trim().replace(/\\/g, "/"));
            } else if (args.edits) {
              const editsRaw = typeof args.edits === "string" ? args.edits : JSON.stringify(args.edits);
              scanFilePaths(editsRaw);
            }
          }
        }
      }
      continue;
    }
    if (CHECKPOINT_STEP_TYPE_RE.test(type)) {
      const text = getStepText(step);
      scanFilePaths(text);
      if (preserveKeywords.length > 0) {
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (trimmed && matchesAnyKeyword(trimmed, preserveKeywords)) {
            addPreserved(trimmed);
          }
        }
      }
    }
  }
  const out = [];
  if (preservedLines.length > 0) {
    out.push(`Pinned (${preserveKeywords.join(", ")}):`);
    for (const l of preservedLines) {
      out.push(`- ${l}`);
    }
  }
  if (touchedFiles.size > 0) {
    out.push(`Files: ${[...touchedFiles].slice(0, 14).join(", ")}`);
  }
  if (constraintLines.length > 0) {
    out.push("Constraints / decisions:");
    for (const c of constraintLines) {
      out.push(`- ${c}`);
    }
  }
  return out.join("\n");
}
function buildPreCheckpointTimeline(preSteps) {
  const lines = [];
  let idx = 0;
  for (const step of preSteps) {
    if (step.type !== "USER_INPUT") continue;
    const text = cleanUserText(getStepText(step));
    if (!text) continue;
    idx += 1;
    lines.push(`${idx}. ${collapseToSingleLine(text, 120)}`);
  }
  return lines.join("\n");
}
function formatHandoffHeader(params) {
  const estTokens = Math.max(1, Math.round(params.outBytes / 4));
  const reductionPct = params.rawBytes > 0 ? Math.max(0, Math.min(100, Math.round((1 - params.outBytes / params.rawBytes) * 100))) : 0;
  return `[agy-fast handoff] id=${params.shortId} | raw ${formatSpillByteSize(params.rawBytes)} -> ${formatSpillByteSize(params.outBytes)} (~${estTokens} tok, -${reductionPct}%) | stripped ${params.rewoundSteps} rewound`;
}
function resolveTargetSessionSync(appDataDir, rawTarget) {
  const cleaned = rawTarget.trim().replace(/^conversation:\/\//i, "").trim();
  if (!cleaned) {
    return { ok: false, error: "Target session UUID or prefix cannot be empty." };
  }
  if (!isSafeConvId(cleaned)) {
    return { ok: false, error: `Invalid session target '${rawTarget}'.` };
  }
  if (hasLocalTranscriptSync(appDataDir, cleaned)) {
    return { ok: true, convId: cleaned };
  }
  const brainDir = path2.join(path2.resolve(appDataDir), "brain");
  let entries;
  try {
    entries = fs2.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return {
      ok: false,
      error: `Local session '${cleaned}' not found (brain directory unavailable: ${brainDir}).`
    };
  }
  const lowerTarget = cleaned.toLowerCase();
  const matches = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const name = entry.name;
    if (!isSafeConvId(name)) continue;
    const lowerName = name.toLowerCase();
    if (lowerName === lowerTarget && hasLocalTranscriptSync(appDataDir, name)) {
      return { ok: true, convId: name };
    }
    if (lowerTarget.length >= 4 && lowerName.startsWith(lowerTarget)) {
      if (hasLocalTranscriptSync(appDataDir, name)) {
        matches.push(name);
      }
    }
  }
  if (matches.length === 1) {
    return { ok: true, convId: matches[0] };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: `Ambiguous session prefix '${cleaned}'; matches ${matches.slice(0, 5).join(", ")}.`
    };
  }
  return {
    ok: false,
    error: `Local session transcript not found for '${cleaned}' under ${brainDir}.`
  };
}
function packDigestBodyToBudget(sections, bodyBudgetBytes) {
  const nonEmpty = sections.filter((s) => s.body.trim().length > 0);
  if (nonEmpty.length === 0 || bodyBudgetBytes <= 0) return "";
  const rendered = nonEmpty.map((s) => `## ${s.title}
${s.body.trim()}`);
  const joined = rendered.join("\n\n");
  if (Buffer.byteLength(joined, "utf8") <= bodyBudgetBytes) {
    return joined;
  }
  const sepBytes = 2 * (nonEmpty.length - 1);
  const avail = Math.max(0, bodyBudgetBytes - sepBytes);
  const totalPriority = nonEmpty.reduce((acc, s) => acc + s.priority, 0);
  const rawSizes = rendered.map((r) => Buffer.byteLength(r, "utf8"));
  const budgets = new Array(nonEmpty.length).fill(0);
  const remainingIndices = new Set(nonEmpty.map((_, idx) => idx));
  let remainingBudget = avail;
  while (remainingIndices.size > 0 && remainingBudget > 0) {
    let remPriority = 0;
    for (const idx of remainingIndices) remPriority += nonEmpty[idx].priority;
    if (remPriority <= 0) remPriority = totalPriority || 1;
    let anySatisfied = false;
    for (const idx of [...remainingIndices]) {
      const share = Math.floor(remainingBudget * nonEmpty[idx].priority / remPriority);
      if (rawSizes[idx] <= share) {
        budgets[idx] = rawSizes[idx];
        remainingBudget -= rawSizes[idx];
        remainingIndices.delete(idx);
        anySatisfied = true;
      }
    }
    if (!anySatisfied) {
      const list = [...remainingIndices];
      for (let k = 0; k < list.length; k++) {
        const idx = list[k];
        const remPri = list.slice(k).reduce((acc, i) => acc + nonEmpty[i].priority, 0);
        const alloc = k === list.length - 1 ? remainingBudget : Math.floor(remainingBudget * nonEmpty[idx].priority / Math.max(1, remPri));
        budgets[idx] = Math.max(0, alloc);
        remainingBudget -= budgets[idx];
      }
      break;
    }
  }
  const fittedParts = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    const sec = nonEmpty[i];
    const secBudget = budgets[i] ?? 0;
    if (secBudget < 32) continue;
    const header = `## ${sec.title}
`;
    const headerBytes = Buffer.byteLength(header, "utf8");
    const contentBudget = secBudget - headerBytes;
    if (contentBudget < 16) continue;
    const rawBody = sec.body.trim();
    const fittedBody = Buffer.byteLength(rawBody, "utf8") <= contentBudget ? rawBody : sec.keepTail ? truncateHeadTailWithByteNotice(rawBody, contentBudget) : truncateWithByteNotice(rawBody, contentBudget);
    fittedParts.push(`${header}${fittedBody}`);
  }
  const result = fittedParts.join("\n\n");
  return Buffer.byteLength(result, "utf8") <= bodyBudgetBytes ? result : truncateWithByteNotice(result, bodyBudgetBytes);
}
async function buildSessionDigest(options) {
  const mode = options.mode === "qa" ? "qa" : "compact";
  const maxToolChars = typeof options.maxToolChars === "number" && Number.isFinite(options.maxToolChars) && options.maxToolChars >= 40 ? Math.trunc(options.maxToolChars) : DEFAULT_HANDOFF_MAX_TOOL_CHARS;
  const maxBytes = typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes >= 256 ? Math.trunc(options.maxBytes) : DEFAULT_HANDOFF_MAX_BYTES;
  const preTurns = typeof options.preTurns === "number" && Number.isFinite(options.preTurns) && options.preTurns > 0 ? Math.trunc(options.preTurns) : 0;
  const full = options.full === true;
  const preserveKeywords = normalizeKeywordList(options.preserve);
  const dropKeywords = normalizeKeywordList(options.dropTopics);
  const appDataDir = resolveDefaultAppDataDir({
    appDataDir: options.appDataDir,
    env: options.env,
    platform: options.platform
  });
  if (!appDataDir) {
    return {
      ok: false,
      digest: "",
      rawBytes: 0,
      outBytes: 0,
      estTokens: 0,
      reductionPct: 0,
      rewoundSteps: 0,
      hasCheckpoint: false,
      fellBackToQa: false,
      error: "Unable to resolve Antigravity appDataDir."
    };
  }
  const resolved = resolveTargetSessionSync(appDataDir, options.target);
  if (!resolved.ok) {
    return {
      ok: false,
      digest: "",
      rawBytes: 0,
      outBytes: 0,
      estTokens: 0,
      reductionPct: 0,
      rewoundSteps: 0,
      hasCheckpoint: false,
      fellBackToQa: false,
      error: resolved.error
    };
  }
  const convId = resolved.convId;
  if (options.currentConvId && convId.toLowerCase() === options.currentConvId.trim().toLowerCase()) {
    return {
      ok: false,
      convId,
      shortId: convId.slice(0, 8),
      digest: "",
      rawBytes: 0,
      outBytes: 0,
      estTokens: 0,
      reductionPct: 0,
      rewoundSteps: 0,
      hasCheckpoint: false,
      fellBackToQa: false,
      error: "Target session matches current conversationId."
    };
  }
  const paths = getTranscriptPathsForSession(appDataDir, convId);
  if (!paths) {
    return {
      ok: false,
      digest: "",
      rawBytes: 0,
      outBytes: 0,
      estTokens: 0,
      reductionPct: 0,
      rewoundSteps: 0,
      hasCheckpoint: false,
      fellBackToQa: false,
      error: `Invalid session ID '${convId}'.`
    };
  }
  let loaded;
  try {
    loaded = await loadActiveTranscript(paths.compactPath, paths.fullPath);
  } catch (err) {
    return {
      ok: false,
      convId,
      shortId: convId.slice(0, 8),
      digest: "",
      rawBytes: 0,
      outBytes: 0,
      estTokens: 0,
      reductionPct: 0,
      rewoundSteps: 0,
      hasCheckpoint: false,
      fellBackToQa: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
  const shortId = convId.slice(0, 8);
  let lastCheckpointIdx = -1;
  for (let i = loaded.steps.length - 1; i >= 0; i--) {
    const st = loaded.steps[i];
    if (typeof st.type === "string" && CHECKPOINT_STEP_TYPE_RE.test(st.type.trim()) || st.source === "CHECKPOINT") {
      lastCheckpointIdx = i;
      break;
    }
  }
  const hasCheckpoint = lastCheckpointIdx !== -1;
  const pinnedText = extractPinnedInvariants(loaded.steps, preserveKeywords);
  const worstCaseHeader = formatHandoffHeader({
    shortId,
    rawBytes: loaded.rawBytes,
    outBytes: maxBytes,
    rewoundSteps: loaded.rewoundSteps
  });
  const headerReserveBytes = Buffer.byteLength(worstCaseHeader, "utf8") + 16;
  const bodyBudget = Math.max(120, maxBytes - headerReserveBytes);
  let fellBackToQa = false;
  let body = "";
  if (hasCheckpoint && !full) {
    const preSteps = loaded.steps.slice(0, lastCheckpointIdx);
    const checkpointStep = loaded.steps[lastCheckpointIdx];
    const postSteps = loaded.steps.slice(lastCheckpointIdx + 1);
    const preTimeline = buildPreCheckpointTimeline(preSteps);
    let preSectionBody = preTimeline;
    if (preTurns > 0) {
      const allPreTurns = groupStepsIntoTurns(preSteps, maxToolChars);
      const tailPre = allPreTurns.slice(-preTurns);
      const tailRendered = renderTurns(tailPre, mode, preserveKeywords, dropKeywords);
      if (tailRendered) {
        preSectionBody = preTimeline ? `${preTimeline}

Recent pre-checkpoint turns:
${tailRendered}` : tailRendered;
      }
    }
    const checkpointText = getStepText(checkpointStep).replace(/\r\n/g, "\n").trim();
    const postTurns = groupStepsIntoTurns(postSteps, maxToolChars);
    let postRendered = renderTurns(postTurns, mode, preserveKeywords, dropKeywords);
    const buildSections = (postBody) => [
      { title: "Pinned Invariants", body: pinnedText, priority: 2 },
      { title: "Pre-Checkpoint Requests", body: preSectionBody, priority: 1.5 },
      { title: "Latest Checkpoint", body: checkpointText, priority: 3.5 },
      {
        title: fellBackToQa ? "Post-Checkpoint Dialogue (qa fallback)" : "Post-Checkpoint Dialogue",
        body: postBody,
        priority: 4,
        keepTail: true
      }
    ];
    if (mode === "compact" && postTurns.some((t) => t.toolTraces.length > 0)) {
      const tentativeBytes = Buffer.byteLength(
        buildSections(postRendered).filter((s) => s.body.trim()).map((s) => `## ${s.title}
${s.body.trim()}`).join("\n\n"),
        "utf8"
      );
      if (tentativeBytes > bodyBudget) {
        const qaRendered = renderTurns(postTurns, "qa", preserveKeywords, dropKeywords);
        if (Buffer.byteLength(qaRendered, "utf8") < Buffer.byteLength(postRendered, "utf8")) {
          fellBackToQa = true;
          postRendered = qaRendered;
        }
      }
    }
    body = packDigestBodyToBudget(buildSections(postRendered), bodyBudget);
  } else {
    const allTurns = groupStepsIntoTurns(loaded.steps, maxToolChars);
    let dialogueRendered = renderTurns(allTurns, mode, preserveKeywords, dropKeywords);
    const checkpointText = hasCheckpoint ? getStepText(loaded.steps[lastCheckpointIdx]).replace(/\r\n/g, "\n").trim() : "";
    const buildSections = (dialogueBody) => [
      { title: "Pinned Invariants", body: pinnedText, priority: 2 },
      ...checkpointText ? [{ title: "Latest Checkpoint", body: checkpointText, priority: 2.5 }] : [],
      {
        title: fellBackToQa ? "Session Dialogue (qa fallback)" : "Session Dialogue",
        body: dialogueBody,
        priority: 5,
        keepTail: true
      }
    ];
    if (mode === "compact" && allTurns.some((t) => t.toolTraces.length > 0)) {
      const tentativeBytes = Buffer.byteLength(
        buildSections(dialogueRendered).filter((s) => s.body.trim()).map((s) => `## ${s.title}
${s.body.trim()}`).join("\n\n"),
        "utf8"
      );
      if (tentativeBytes > bodyBudget) {
        const qaRendered = renderTurns(allTurns, "qa", preserveKeywords, dropKeywords);
        if (Buffer.byteLength(qaRendered, "utf8") < Buffer.byteLength(dialogueRendered, "utf8")) {
          fellBackToQa = true;
          dialogueRendered = qaRendered;
        }
      }
    }
    body = packDigestBodyToBudget(buildSections(dialogueRendered), bodyBudget);
  }
  const assemble = (bodyStr) => {
    const trimmedBody = bodyStr.trim();
    const probeHeader = formatHandoffHeader({
      shortId,
      rawBytes: loaded.rawBytes,
      outBytes: Buffer.byteLength(trimmedBody, "utf8") + 100,
      rewoundSteps: loaded.rewoundSteps
    });
    const estTotal = trimmedBody ? Buffer.byteLength(`${probeHeader}

${trimmedBody}`, "utf8") : Buffer.byteLength(probeHeader, "utf8");
    const finalHeader = formatHandoffHeader({
      shortId,
      rawBytes: loaded.rawBytes,
      outBytes: estTotal,
      rewoundSteps: loaded.rewoundSteps
    });
    let combined = trimmedBody ? `${finalHeader}

${trimmedBody}` : finalHeader;
    const actualBytes = Buffer.byteLength(combined, "utf8");
    if (actualBytes !== estTotal) {
      const exactHeader = formatHandoffHeader({
        shortId,
        rawBytes: loaded.rawBytes,
        outBytes: actualBytes,
        rewoundSteps: loaded.rewoundSteps
      });
      combined = trimmedBody ? `${exactHeader}

${trimmedBody}` : exactHeader;
    }
    return combined;
  };
  let digest = assemble(body);
  if (Buffer.byteLength(digest, "utf8") > maxBytes) {
    const excess = Buffer.byteLength(digest, "utf8") - maxBytes;
    const currentBodyBytes = Buffer.byteLength(body, "utf8");
    if (currentBodyBytes > excess + 40) {
      body = truncateWithByteNotice(body, currentBodyBytes - excess - 16);
      digest = assemble(body);
    }
    if (Buffer.byteLength(digest, "utf8") > maxBytes) {
      digest = sliceUtf8Bytes(digest, maxBytes);
    }
  }
  const outBytes = Buffer.byteLength(digest, "utf8");
  const estTokens = Math.max(1, Math.round(outBytes / 4));
  const reductionPct = loaded.rawBytes > 0 ? Math.max(0, Math.min(100, Math.round((1 - outBytes / loaded.rawBytes) * 100))) : 0;
  return {
    ok: true,
    convId,
    shortId,
    digest,
    rawBytes: loaded.rawBytes,
    outBytes,
    estTokens,
    reductionPct,
    rewoundSteps: loaded.rewoundSteps,
    hasCheckpoint,
    fellBackToQa
  };
}

// src/pre-invocation-handoff.ts
var HANDOFF_INLINE_THRESHOLD_BYTES = 3500;
var HANDOFF_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var MAX_STDIN_BYTES = 256 * 1024;
var MAX_STATE_HASHES_PER_CONV = 64;
var SAFE_STATE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
function getStringField(payload, camel, snake) {
  const a = payload[camel];
  if (typeof a === "string" && a.length > 0) return a;
  const b = payload[snake];
  if (typeof b === "string" && b.length > 0) return b;
  return "";
}
function getNumberField(payload, camel, snake) {
  const a = payload[camel];
  if (typeof a === "number" && Number.isFinite(a)) return a;
  const b = payload[snake];
  if (typeof b === "number" && Number.isFinite(b)) return b;
  return void 0;
}
function resolveHandoffStateDir(opts, env, platform) {
  if (opts.stateDir?.trim()) {
    return path3.resolve(opts.stateDir.trim());
  }
  const cacheDir = resolveHandoffCacheDir(env, platform);
  if (!cacheDir) return null;
  return path3.join(cacheDir, "handoff-state");
}
function isOwnedByCurrentUser3(st, platform) {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}
function ensureSafeStateDir(stateDir, platform) {
  try {
    fs3.mkdirSync(stateDir, { recursive: true, mode: 448 });
    const st = fs3.lstatSync(stateDir);
    if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser3(st, platform)) {
      return false;
    }
    if (platform !== "win32") {
      try {
        fs3.chmodSync(stateDir, 448);
      } catch {
      }
    }
    return true;
  } catch {
    return false;
  }
}
function getStateFileName(convId) {
  const trimmed = convId.trim();
  if (trimmed && SAFE_STATE_ID_RE.test(trimmed) && !trimmed.includes("..")) {
    return `${trimmed}.json`;
  }
  const fallbackKey = trimmed || "default";
  const hash = crypto2.createHash("sha256").update(fallbackKey).digest("hex").slice(0, 16);
  return `conv-${hash}.json`;
}
function pruneExpiredStateFiles(stateDir, nowMs) {
  try {
    const cutoff = nowMs - HANDOFF_STATE_TTL_MS;
    const entries = fs3.readdirSync(stateDir);
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const fullPath = path3.join(stateDir, name);
      try {
        const st = fs3.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.mtimeMs < cutoff) {
          fs3.unlinkSync(fullPath);
        }
      } catch {
      }
    }
  } catch {
  }
}
function readStateRecord(stateFile, platform, nowMs) {
  try {
    const st = fs3.lstatSync(stateFile);
    if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser3(st, platform) || st.size > 64 * 1024) {
      return { updatedAtMs: nowMs, hashes: [] };
    }
    if (nowMs - st.mtimeMs > HANDOFF_STATE_TTL_MS) {
      return { updatedAtMs: nowMs, hashes: [] };
    }
    const raw = fs3.readFileSync(stateFile, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { updatedAtMs: nowMs, hashes: [] };
    }
    const rec = parsed;
    const updatedAtMs = typeof rec.updatedAtMs === "number" && Number.isFinite(rec.updatedAtMs) ? rec.updatedAtMs : st.mtimeMs;
    if (nowMs - updatedAtMs > HANDOFF_STATE_TTL_MS) {
      return { updatedAtMs: nowMs, hashes: [] };
    }
    const hashes = Array.isArray(rec.hashes) ? rec.hashes.filter((h) => typeof h === "string" && h.length > 0) : [];
    return { updatedAtMs, hashes };
  } catch {
    return { updatedAtMs: nowMs, hashes: [] };
  }
}
function writeStateRecord(stateDir, stateFile, record, platform, nowMs) {
  try {
    if (!ensureSafeStateDir(stateDir, platform)) return;
    const trimmedHashes = record.hashes.slice(-MAX_STATE_HASHES_PER_CONV);
    const body = JSON.stringify({ updatedAtMs: nowMs, hashes: trimmedHashes });
    const tmpPath = `${stateFile}.tmp.${process.pid}.${crypto2.randomBytes(4).toString("hex")}`;
    fs3.writeFileSync(tmpPath, body, { encoding: "utf8", mode: 384 });
    try {
      fs3.renameSync(tmpPath, stateFile);
    } catch {
      try {
        fs3.copyFileSync(tmpPath, stateFile);
      } finally {
        try {
          fs3.unlinkSync(tmpPath);
        } catch {
        }
      }
    }
    pruneExpiredStateFiles(stateDir, nowMs);
  } catch {
  }
}
function computeDedupeHash(lastUserInput, matchedIds) {
  return crypto2.createHash("sha256").update(`${lastUserInput}\0${matchedIds.join(",")}`).digest("hex").slice(0, 24);
}
async function evaluateSessionHandoffHook(payload, opts = {}) {
  if (!payload || typeof payload !== "object") {
    return {};
  }
  const invocationNum = getNumberField(payload, "invocationNum", "invocation_num");
  if (invocationNum !== void 0 && invocationNum > 0) {
    return {};
  }
  const lastUserInput = getStringField(payload, "lastUserInput", "last_user_input");
  if (!lastUserInput || /^\s*\/compact(?:\s|$)/i.test(lastUserInput)) {
    return {};
  }
  const convId = getStringField(payload, "conversationId", "conversation_id");
  const candidateUuids = extractCandidateSessionUuids(lastUserInput, convId);
  if (candidateUuids.length === 0) {
    return {};
  }
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const nowMs = opts.nowMs !== void 0 && Number.isFinite(opts.nowMs) ? Math.max(0, Math.trunc(opts.nowMs)) : Date.now();
  if (!isSessionHandoffEnabled(env, platform)) {
    return {};
  }
  const appDataDir = resolveDefaultAppDataDir({
    appDataDir: opts.appDataDir,
    transcriptPath: getStringField(payload, "transcriptPath", "transcript_path") || void 0,
    artifactDirectoryPath: getStringField(payload, "artifactDirectoryPath", "artifact_directory_path") || void 0,
    env,
    platform
  });
  if (!appDataDir) {
    return {};
  }
  const matchedIds = candidateUuids.filter((id) => hasLocalTranscriptSync(appDataDir, id));
  if (matchedIds.length === 0) {
    return {};
  }
  const dedupeHash = computeDedupeHash(lastUserInput, matchedIds);
  const stateDir = resolveHandoffStateDir(opts, env, platform);
  const stateFile = stateDir ? path3.join(stateDir, getStateFileName(convId)) : null;
  let existingState = { updatedAtMs: nowMs, hashes: [] };
  if (stateFile) {
    existingState = readStateRecord(stateFile, platform, nowMs);
    if (existingState.hashes.includes(dedupeHash)) {
      return {};
    }
  }
  const maxBytes = typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 256 ? Math.trunc(opts.maxBytes) : DEFAULT_HANDOFF_MAX_BYTES;
  const inlineThresholdBytes = typeof opts.inlineThresholdBytes === "number" && Number.isFinite(opts.inlineThresholdBytes) && opts.inlineThresholdBytes >= 256 ? Math.trunc(opts.inlineThresholdBytes) : HANDOFF_INLINE_THRESHOLD_BYTES;
  const sep = "\n\n---\n\n";
  const perSessionBudget = matchedIds.length === 1 ? maxBytes : Math.max(
    512,
    Math.floor((maxBytes - Buffer.byteLength(sep, "utf8") * (matchedIds.length - 1)) / matchedIds.length)
  );
  const builtDigests = [];
  const builtShortIds = [];
  for (const targetId of matchedIds) {
    const res = await buildSessionDigest({
      appDataDir,
      target: targetId,
      mode: "compact",
      maxBytes: perSessionBudget,
      currentConvId: convId,
      env,
      platform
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
  if (stateDir && stateFile) {
    writeStateRecord(
      stateDir,
      stateFile,
      {
        updatedAtMs: nowMs,
        hashes: [...existingState.hashes, dedupeHash]
      },
      platform,
      nowMs
    );
  }
  const digestBytes = Buffer.byteLength(combinedDigest, "utf8");
  let messageText;
  if (digestBytes <= inlineThresholdBytes) {
    messageText = combinedDigest;
  } else {
    const spill = writeSpillFile({
      tool: "handoff",
      rawContent: combinedDigest,
      env,
      platform,
      nowMs
    });
    if (spill) {
      const estTokens = Math.max(1, Math.round(digestBytes / 4));
      const idsLabel = builtShortIds.join(", ");
      messageText = `[agy-fast handoff] Pre-cleaned digest for session ${idsLabel} (${formatSpillByteSize(digestBytes)}, ~${estTokens} tok) saved to: ${spill.filePath} \u2014 inspect with read_file("${spill.filePath}") instead of raw transcript.jsonl.`;
    } else {
      messageText = truncateWithByteNotice(combinedDigest, inlineThresholdBytes);
    }
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: messageText
        }
      }
    ]
  };
}
async function readStdin(timeoutMs = 1500) {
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
async function runPreInvocationHandoffCli() {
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
    const response = await evaluateSessionHandoffHook(payload);
    writeAndExit(`${JSON.stringify(response)}
`);
  } catch {
    writeAndExit("{}\n");
  }
}
var isDirectEntrypoint = (() => {
  try {
    const selfPath = path3.resolve(fileURLToPath(import.meta.url));
    const base = path3.basename(selfPath);
    if (base === "pre-invocation-handoff.mjs") return true;
    if (base === "pre-invocation-handoff.ts" && process.argv[1] && path3.resolve(process.argv[1]) === selfPath) {
      return true;
    }
  } catch {
  }
  return false;
})();
if (isDirectEntrypoint) {
  void runPreInvocationHandoffCli();
}
export {
  HANDOFF_INLINE_THRESHOLD_BYTES,
  HANDOFF_STATE_TTL_MS,
  evaluateSessionHandoffHook,
  runPreInvocationHandoffCli
};
