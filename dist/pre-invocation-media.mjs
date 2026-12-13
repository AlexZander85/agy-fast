// agy-fast PreInvocation Media Compression Hook (bundled zero-dependency ESM)


// src/pre-invocation-media.ts
import crypto2 from "node:crypto";
import fsSync2 from "node:fs";
import os2 from "node:os";
import path2 from "node:path";
import { fileURLToPath } from "node:url";

// src/utils/media-compress.ts
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync, { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
var DEFAULT_MAX_EDGE = 1280;
var DEFAULT_MIN_IMAGE_BYTES = 180 * 1024;
var DEFAULT_MIN_VIDEO_BYTES = 1572864;
var DEFAULT_MIN_AUDIO_BYTES = 512 * 1024;
var DEFAULT_VIDEO_FPS = 1;
var DEFAULT_VIDEO_CRF = 30;
var DEFAULT_JPEG_QUALITY = 80;
var DEFAULT_WEBP_QUALITY = 78;
var DEFAULT_AUDIO_BITRATE_KBPS = 32;
var DEFAULT_TIMEOUT_MS = 18e3;
var MAX_MEDIA_INPUT_BYTES = 100 * 1024 * 1024;
var MAX_IMAGE_DIMENSION = 16384;
var MAX_IMAGE_PIXELS = 8e7;
var MIN_SAVINGS_RATIO = 0.1;
var MIN_SAVINGS_BYTES = 4096;
var MEDIA_CONFIG_MAX_BYTES = 64 * 1024;
var DISABLED_VALUES = /* @__PURE__ */ new Set(["0", "off", "false", "no"]);
var ENABLED_VALUES = /* @__PURE__ */ new Set(["1", "on", "true", "yes"]);
var IMAGE_EXTS = /* @__PURE__ */ new Set([".png", ".jpg", ".jpeg", ".webp"]);
var VIDEO_EXTS = /* @__PURE__ */ new Set([".mp4", ".mov", ".webm", ".mkv"]);
var AUDIO_EXTS = /* @__PURE__ */ new Set([".wav", ".mp3", ".m4a", ".ogg", ".flac"]);
var PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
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
    const norm = val.trim().toLowerCase();
    if (!norm) return null;
    if (DISABLED_VALUES.has(norm)) return false;
    if (ENABLED_VALUES.has(norm)) return true;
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
function resolveDefaultMediaCachePaths(env = process.env, platform = process.platform) {
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, "agy-fast");
  const stateDir = path.join(cacheDir, "media-state");
  return { cacheDir, stateDir, strictDirs: [cacheParent, cacheDir, stateDir] };
}
function resolveMediaCachePaths(env = process.env, platform = process.platform) {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir = path.resolve(customCache);
    const stateDir = path.join(cacheDir, "media-state");
    return { cacheDir, stateDir, strictDirs: [cacheDir, stateDir] };
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base = path.resolve(geminiHome);
    const cacheParent = path.join(base, "cache");
    const cacheDir = path.join(cacheParent, "agy-fast");
    const stateDir = path.join(cacheDir, "media-state");
    return { cacheDir, stateDir, strictDirs: [base, cacheParent, cacheDir, stateDir] };
  }
  return resolveDefaultMediaCachePaths(env, platform);
}
function isOwnedByCurrentUser(st, platform) {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}
function verifyRealDir(dirPath, platform, checkOwner) {
  try {
    const st = fsSync.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (checkOwner && !isOwnedByCurrentUser(st, platform)) return false;
    return true;
  } catch {
    return false;
  }
}
function readSafeMediaCompressFlagFromCacheDir(cacheDir, strictDirs, platform) {
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform, true)) return null;
  }
  let realCacheDir;
  try {
    realCacheDir = fsSync.realpathSync(cacheDir);
  } catch {
    return null;
  }
  if (!verifyRealDir(realCacheDir, platform, true)) return null;
  const configPath = path.join(realCacheDir, "config.json");
  let st;
  try {
    st = fsSync.lstatSync(configPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st, platform)) {
    return null;
  }
  if (st.size > MEDIA_CONFIG_MAX_BYTES) return null;
  let fd;
  try {
    const noFollow = platform !== "win32" && typeof fsSync.constants.O_NOFOLLOW === "number" ? fsSync.constants.O_NOFOLLOW : 0;
    fd = fsSync.openSync(configPath, fsSync.constants.O_RDONLY | noFollow);
    const fdStat = fsSync.fstatSync(fd);
    if (!fdStat.isFile() || !isOwnedByCurrentUser(fdStat, platform) || fdStat.size > MEDIA_CONFIG_MAX_BYTES) {
      return null;
    }
    const chunks = [];
    const scratch = Buffer.allocUnsafe(4096);
    let total = 0;
    while (true) {
      const n = fsSync.readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > MEDIA_CONFIG_MAX_BYTES) return null;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    const raw = Buffer.concat(chunks, total).toString("utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parseBoolConfigValue(parsed.mediaCompress);
  } catch {
    return null;
  } finally {
    if (fd !== void 0) {
      try {
        fsSync.closeSync(fd);
      } catch {
      }
    }
  }
}
function isMediaCompressEnabled(env = process.env, platform = process.platform) {
  const raw = getEnvValue(env, "AGY_FAST_MEDIA_COMPRESS", platform)?.trim().toLowerCase();
  if (raw) {
    return !DISABLED_VALUES.has(raw);
  }
  const paths = resolveMediaCachePaths(env, platform);
  if (!paths) return true;
  const primaryFlag = readSafeMediaCompressFlagFromCacheDir(
    paths.cacheDir,
    paths.strictDirs.slice(0, -1),
    platform
  );
  if (primaryFlag !== null) return primaryFlag;
  const hasCustomCache = Boolean(getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim());
  const hasGeminiHome = Boolean(getEnvValue(env, "GEMINI_HOME", platform)?.trim());
  if (!hasCustomCache && hasGeminiHome) {
    const canonicalPaths = resolveDefaultMediaCachePaths(env, platform);
    if (canonicalPaths) {
      const caseInsensitive = platform === "win32" || platform === "darwin";
      const canonicalKey = caseInsensitive ? canonicalPaths.cacheDir.toLowerCase() : canonicalPaths.cacheDir;
      const primaryKey = caseInsensitive ? paths.cacheDir.toLowerCase() : paths.cacheDir;
      if (canonicalKey !== primaryKey) {
        const fallbackFlag = readSafeMediaCompressFlagFromCacheDir(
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
function classifyUploadedMediaFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return null;
}
function isJpegSofMarker(marker) {
  return marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204;
}
function inspectRasterImageHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;
  if (buf.length >= 24 && buf.subarray(0, 8).equals(PNG_MAGIC) && buf.toString("ascii", 12, 16) === "IHDR") {
    const ihdrLen = buf.readUInt32BE(8);
    if (ihdrLen < 13) return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { format: "png", width, height };
    }
    return null;
  }
  if (buf[0] === 255 && buf[1] === 216) {
    let offset = 2;
    while (offset < buf.length) {
      while (offset < buf.length && buf[offset] !== 255) {
        offset++;
      }
      while (offset < buf.length && buf[offset] === 255) {
        offset++;
      }
      if (offset >= buf.length) break;
      const marker = buf[offset++];
      if (marker === 217 || marker === 218) break;
      if (marker === 0 || marker === 1 || marker >= 208 && marker <= 216) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2) return null;
      if (isJpegSofMarker(marker)) {
        if (segLen < 7 || offset + 7 > buf.length) return null;
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) {
          return { format: "jpeg", width, height };
        }
        return null;
      }
      offset += segLen;
    }
    return null;
  }
  if (buf.length >= 20 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunkType = buf.toString("ascii", 12, 16);
    if (chunkType === "VP8 " && buf.length >= 30) {
      if (buf[23] === 157 && buf[24] === 1 && buf[25] === 42) {
        const width = buf.readUInt16LE(26) & 16383;
        const height = buf.readUInt16LE(28) & 16383;
        if (width > 0 && height > 0) {
          return { format: "webp", width, height };
        }
      }
      return null;
    }
    if (chunkType === "VP8L" && buf.length >= 25) {
      if (buf[20] === 47) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 16383) + 1;
        const height = (bits >> 14 & 16383) + 1;
        if (width > 0 && height > 0) {
          return { format: "webp", width, height };
        }
      }
      return null;
    }
    if (chunkType === "VP8X" && buf.length >= 30) {
      const width = 1 + (buf[24] | buf[25] << 8 | buf[26] << 16);
      const height = 1 + (buf[27] | buf[28] << 8 | buf[29] << 16);
      if (width > 0 && height > 0) {
        return { format: "webp", width, height };
      }
      return null;
    }
    return null;
  }
  if (buf.length >= 10) {
    const sig = buf.toString("ascii", 0, 6);
    if (sig === "GIF87a" || sig === "GIF89a") {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      if (width > 0 && height > 0) {
        return { format: "gif", width, height };
      }
      return null;
    }
  }
  if (buf.length >= 22 && buf[0] === 66 && buf[1] === 77) {
    const dibSize = buf.readUInt32LE(14);
    if (dibSize === 12) {
      const width = buf.readUInt16LE(18);
      const height = buf.readUInt16LE(20);
      if (width > 0 && height > 0) {
        return { format: "bmp", width, height };
      }
      return null;
    }
    if (dibSize >= 40 && buf.length >= 26) {
      const width = Math.abs(buf.readInt32LE(18));
      const height = Math.abs(buf.readInt32LE(22));
      if (width > 0 && height > 0) {
        return { format: "bmp", width, height };
      }
      return null;
    }
    return null;
  }
  return null;
}
function extMatchesImageHeader(ext, hdr) {
  if (!hdr) return false;
  const raw = ext.trim().toLowerCase();
  if (!raw) return false;
  const normalized = raw.startsWith(".") ? raw : `.${raw}`;
  if (normalized === ".png") return hdr.format === "png";
  if (normalized === ".jpg" || normalized === ".jpeg") return hdr.format === "jpeg";
  if (normalized === ".webp") return hdr.format === "webp";
  if (normalized === ".gif") return hdr.format === "gif";
  if (normalized === ".bmp") return hdr.format === "bmp";
  return false;
}
function extMatchesContainerHeader(ext, buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  const norm = ext.toLowerCase();
  if (norm === ".mp4" || norm === ".mov" || norm === ".m4a") {
    if (buf.length < 8) return false;
    const box = buf.toString("ascii", 4, 8);
    return box === "ftyp" || box === "moov" || box === "mdat" || box === "wide" || box === "free";
  }
  if (norm === ".webm" || norm === ".mkv") {
    return buf[0] === 26 && buf[1] === 69 && buf[2] === 223 && buf[3] === 163;
  }
  if (norm === ".wav") {
    return buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE";
  }
  if (norm === ".flac") {
    return buf.toString("ascii", 0, 4) === "fLaC";
  }
  if (norm === ".ogg") {
    return buf.toString("ascii", 0, 4) === "OggS";
  }
  if (norm === ".mp3") {
    if (buf.toString("ascii", 0, 3) === "ID3") return true;
    return buf[0] === 255 && (buf[1] & 224) === 224;
  }
  return false;
}
async function readHeadBytes(filePath, maxBytes) {
  const fh = await fs.open(filePath, "r");
  try {
    const st = await fh.stat();
    const len = Math.min(st.size, maxBytes);
    if (len <= 0) return Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const { bytesRead } = await fh.read(buf, offset, len - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return offset === len ? buf : buf.subarray(0, offset);
  } finally {
    await fh.close();
  }
}
async function readImageHeaderFromFile(filePath) {
  const head = await readHeadBytes(filePath, 65536);
  const hdr = inspectRasterImageHeader(head);
  if (hdr) return hdr;
  if (head.length === 65536 && head[0] === 255 && head[1] === 216) {
    const larger = await readHeadBytes(filePath, 262144);
    return inspectRasterImageHeader(larger);
  }
  return null;
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function isRetryableWindowsRenameError(err) {
  const code = err?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}
async function replaceFileInPlaceSafe(targetPath, tmpPath) {
  const tmpStat = await fs.stat(tmpPath);
  if (!tmpStat.isFile() || tmpStat.size <= 0) {
    throw new Error("Replacement temp file is missing or empty.");
  }
  const targetDir = path.dirname(targetPath);
  const tmpDir = path.dirname(tmpPath);
  const sameDir = process.platform === "win32" || process.platform === "darwin" ? path.resolve(targetDir).toLowerCase() === path.resolve(tmpDir).toLowerCase() : path.resolve(targetDir) === path.resolve(tmpDir);
  const rand = crypto.randomBytes(4).toString("hex");
  const ext = path.extname(targetPath);
  let swapSource = tmpPath;
  let stagedSibling = null;
  if (!sameDir) {
    stagedSibling = path.join(targetDir, `.agy-media-swap-${process.pid}-${rand}${ext}`);
    await fs.copyFile(tmpPath, stagedSibling);
    swapSource = stagedSibling;
  }
  const retryDelays = [25, 60, 120];
  let lastErr = null;
  let swapped = false;
  try {
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        await fs.rename(swapSource, targetPath);
        swapped = true;
        break;
      } catch (err) {
        lastErr = err;
        if (!isRetryableWindowsRenameError(err) || attempt === retryDelays.length) {
          break;
        }
        await sleep(retryDelays[attempt]);
      }
    }
    if (!swapped && isRetryableWindowsRenameError(lastErr)) {
      const bakPath = path.join(targetDir, `.agy-media-bak-${process.pid}-${rand}${ext}`);
      let movedTargetToBak = false;
      try {
        await fs.rename(targetPath, bakPath);
        movedTargetToBak = true;
        await fs.rename(swapSource, targetPath);
        swapped = true;
        await fs.rm(bakPath, { force: true }).catch(() => {
        });
      } catch (backupErr) {
        if (movedTargetToBak) {
          await fs.rename(bakPath, targetPath).catch(() => {
          });
        }
        throw backupErr;
      }
    }
    if (!swapped) {
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    }
    if (stagedSibling) {
      await fs.rm(tmpPath, { force: true }).catch(() => {
      });
    }
  } catch (err) {
    if (stagedSibling) {
      await fs.rm(stagedSibling, { force: true }).catch(() => {
      });
    }
    throw err;
  }
}
function runSubprocess(bin, args, timeoutMs, extraEnv) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stderr = "";
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    let child;
    try {
      child = spawn(bin, args, {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        shell: false,
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env
      });
    } catch (err) {
      const code = err?.code;
      finish({
        ok: false,
        code: null,
        enoent: code === "ENOENT",
        timedOut: false,
        stderr: err instanceof Error ? err.message : String(err)
      });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
      }
    }, Math.max(500, timeoutMs));
    timer.unref();
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 2048) {
        stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });
    child.on("error", (err) => {
      const code = err?.code;
      finish({
        ok: false,
        code: null,
        enoent: code === "ENOENT",
        timedOut,
        stderr: err.message
      });
    });
    child.on("close", (code) => {
      finish({
        ok: !timedOut && code === 0,
        code,
        enoent: false,
        timedOut,
        stderr
      });
    });
  });
}
function passesAntiBloatGuard(origSize, newSize, minSavingsRatio, minSavingsBytes) {
  return newSize > 0 && newSize < origSize * (1 - minSavingsRatio) && origSize - newSize >= minSavingsBytes;
}
function computeTargetDimensions(width, height, maxEdge) {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) {
    return { targetWidth: width, targetHeight: height, needsResize: false };
  }
  const scale = maxEdge / longest;
  return {
    targetWidth: Math.max(1, Math.round(width * scale)),
    targetHeight: Math.max(1, Math.round(height * scale)),
    needsResize: true
  };
}
function jpegQualityToFfmpegQv(quality) {
  const clamped = Math.max(10, Math.min(100, Math.round(quality)));
  const qv = Math.max(2, Math.min(31, Math.round(2 + (100 - clamped) / 90 * 26)));
  return String(qv);
}
async function encodeImageWithFfmpeg(params) {
  const {
    inputPath,
    outputPath,
    format,
    targetWidth,
    targetHeight,
    needsResize,
    jpegQuality,
    webpQuality,
    timeoutMs,
    origSize,
    minSavingsRatio,
    minSavingsBytes,
    ext
  } = params;
  const scaleFilter = needsResize ? `scale=${targetWidth}:${targetHeight}:flags=lanczos` : "";
  if (format === "png") {
    const palettePrefix = scaleFilter ? `${scaleFilter},` : "";
    const paletteArgs = [
      "-y",
      "-v",
      "error",
      "-i",
      inputPath,
      "-filter_complex",
      `[0:v]${palettePrefix}split[s0][s1];[s0]palettegen=max_colors=256:reserve_transparent=1[p];[s1][p]paletteuse=dither=sierra2_4a:alpha_threshold=128`,
      "-frames:v",
      "1",
      "-compression_level",
      "9",
      outputPath
    ];
    const pRes = await runSubprocess("ffmpeg", paletteArgs, timeoutMs);
    if (pRes.enoent) {
      return { engine: null, unavailable: true };
    }
    if (pRes.ok) {
      const outStat = await fs.stat(outputPath).catch(() => null);
      if (outStat && outStat.size > 0) {
        const outHdr = await readImageHeaderFromFile(outputPath);
        if (extMatchesImageHeader(ext, outHdr) && passesAntiBloatGuard(origSize, outStat.size, minSavingsRatio, minSavingsBytes)) {
          return { engine: "ffmpeg-png-palette", unavailable: false };
        }
      }
    }
    await fs.rm(outputPath, { force: true }).catch(() => {
    });
    const stdArgs = [
      "-y",
      "-v",
      "error",
      "-i",
      inputPath,
      ...scaleFilter ? ["-vf", scaleFilter] : [],
      "-frames:v",
      "1",
      "-compression_level",
      "9",
      outputPath
    ];
    const sRes = await runSubprocess("ffmpeg", stdArgs, timeoutMs);
    if (sRes.enoent) return { engine: null, unavailable: true };
    return { engine: sRes.ok ? "ffmpeg-png" : null, unavailable: false };
  }
  if (format === "jpeg") {
    const args2 = [
      "-y",
      "-v",
      "error",
      "-i",
      inputPath,
      ...scaleFilter ? ["-vf", scaleFilter] : [],
      "-frames:v",
      "1",
      "-q:v",
      jpegQualityToFfmpegQv(jpegQuality),
      outputPath
    ];
    const res2 = await runSubprocess("ffmpeg", args2, timeoutMs);
    if (res2.enoent) return { engine: null, unavailable: true };
    return { engine: res2.ok ? "ffmpeg-jpeg" : null, unavailable: false };
  }
  const args = [
    "-y",
    "-v",
    "error",
    "-i",
    inputPath,
    ...scaleFilter ? ["-vf", scaleFilter] : [],
    "-frames:v",
    "1",
    "-c:v",
    "libwebp",
    "-quality",
    String(Math.max(10, Math.min(100, Math.round(webpQuality)))),
    "-compression_level",
    "6",
    outputPath
  ];
  const res = await runSubprocess("ffmpeg", args, timeoutMs);
  if (res.enoent) return { engine: null, unavailable: true };
  return { engine: res.ok ? "ffmpeg-webp" : null, unavailable: false };
}
var PYTHON_PILLOW_SCRIPT = [
  "import sys",
  "from PIL import Image",
  "inp, out, fmt, tw, th, q = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])",
  "resample = getattr(getattr(Image, 'Resampling', Image), 'LANCZOS')",
  "with Image.open(inp) as img:",
  "    if img.size != (tw, th):",
  "        img = img.resize((tw, th), resample)",
  "    if fmt == 'png':",
  "        try:",
  "            if img.mode not in ('P', '1'):",
  "                src = img.convert('RGBA') if 'A' in img.getbands() else img.convert('RGB')",
  "                method = getattr(getattr(Image, 'Quantize', Image), 'FASTOCTREE', 2)",
  "                img = src.quantize(colors=256, method=method)",
  "        except Exception:",
  "            pass",
  "        img.save(out, format='PNG', optimize=True, compress_level=9)",
  "    elif fmt == 'jpeg':",
  "        if img.mode in ('RGBA', 'LA') or (img.mode == 'P' and 'transparency' in img.info):",
  "            bg = Image.new('RGB', img.size, (255, 255, 255))",
  "            rgba = img.convert('RGBA')",
  "            bg.paste(rgba, mask=rgba.split()[-1])",
  "            img = bg",
  "        elif img.mode != 'RGB':",
  "            img = img.convert('RGB')",
  "        img.save(out, format='JPEG', quality=q, optimize=True, progressive=True)",
  "    elif fmt == 'webp':",
  "        img.save(out, format='WEBP', quality=q, method=6)",
  "    else:",
  "        sys.exit(2)"
].join("\n");
async function encodeImageWithPythonPillow(params) {
  const candidates = params.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  const args = [
    "-c",
    PYTHON_PILLOW_SCRIPT,
    params.inputPath,
    params.outputPath,
    params.format,
    String(params.targetWidth),
    String(params.targetHeight),
    String(Math.max(10, Math.min(100, Math.round(params.quality))))
  ];
  for (const pyBin of candidates) {
    const res = await runSubprocess(pyBin, args, params.timeoutMs);
    if (res.ok) return `pillow-${params.format}`;
    if (!res.enoent) {
      return null;
    }
  }
  return null;
}
var WINDOWS_SYSTEM_DRAWING_PS = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Drawing",
  "$inPath = $env:AGY_MEDIA_IN",
  "$outPath = $env:AGY_MEDIA_OUT",
  "$tw = [int]$env:AGY_MEDIA_W",
  "$th = [int]$env:AGY_MEDIA_H",
  "$fmt = $env:AGY_MEDIA_FMT",
  "$q = [long]$env:AGY_MEDIA_Q",
  "$img = [System.Drawing.Image]::FromFile($inPath)",
  "$bmp = $null; $g = $null",
  "try {",
  "  $pf = if ($fmt -eq 'jpeg') { [System.Drawing.Imaging.PixelFormat]::Format24bppRgb } else { [System.Drawing.Imaging.PixelFormat]::Format32bppArgb }",
  "  $bmp = New-Object System.Drawing.Bitmap($tw, $th, $pf)",
  "  $g = [System.Drawing.Graphics]::FromImage($bmp)",
  "  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
  "  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality",
  "  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality",
  "  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality",
  "  if ($fmt -eq 'jpeg') { $g.Clear([System.Drawing.Color]::White) }",
  "  $g.DrawImage($img, 0, 0, $tw, $th)",
  "  if ($fmt -eq 'png') {",
  "    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)",
  "  } elseif ($fmt -eq 'jpeg') {",
  "    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1",
  "    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)",
  "    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $q)",
  "    $bmp.Save($outPath, $codec, $ep)",
  "    $ep.Dispose()",
  "  } else { exit 2 }",
  "} finally {",
  "  if ($g) { $g.Dispose() }",
  "  if ($bmp) { $bmp.Dispose() }",
  "  if ($img) { $img.Dispose() }",
  "}"
].join("; ");
async function encodeImageWithOsNative(params) {
  if (params.format === "webp") return null;
  if (params.platform === "win32") {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || "";
    const psBin = sysRoot ? path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
    const bin = fsSync.existsSync(psBin) ? psBin : "powershell.exe";
    const res = await runSubprocess(
      bin,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_SYSTEM_DRAWING_PS],
      params.timeoutMs,
      {
        AGY_MEDIA_IN: params.inputPath,
        AGY_MEDIA_OUT: params.outputPath,
        AGY_MEDIA_W: String(params.targetWidth),
        AGY_MEDIA_H: String(params.targetHeight),
        AGY_MEDIA_FMT: params.format,
        AGY_MEDIA_Q: String(Math.max(10, Math.min(100, Math.round(params.quality))))
      }
    );
    return res.ok ? `win-system-drawing-${params.format}` : null;
  }
  if (params.platform === "darwin") {
    const sipsArgs = [
      "-z",
      String(params.targetHeight),
      String(params.targetWidth),
      ...params.format === "jpeg" ? ["-s", "formatOptions", String(Math.max(10, Math.min(100, Math.round(params.quality))))] : [],
      params.inputPath,
      "--out",
      params.outputPath
    ];
    const res = await runSubprocess("/usr/bin/sips", sipsArgs, params.timeoutMs);
    return res.ok ? `macos-sips-${params.format}` : null;
  }
  return null;
}
async function encodeVideoWithFfmpeg(params) {
  const safeFps = Number.isFinite(params.fps) && params.fps > 0 ? params.fps : DEFAULT_VIDEO_FPS;
  const safeCrf = Number.isFinite(params.crf) && params.crf >= 0 && params.crf <= 51 ? Math.round(params.crf) : DEFAULT_VIDEO_CRF;
  const safeEdge = Math.max(64, Math.round(params.maxEdge));
  const vf = `fps=${safeFps},scale='min(${safeEdge},iw)':'min(${safeEdge},ih)':force_original_aspect_ratio=decrease,scale='max(2,trunc(iw/2)*2)':'max(2,trunc(ih/2)*2)'`;
  const isWebm = params.ext === ".webm";
  const videoCodecArgs = isWebm ? ["-c:v", "libvpx-vp9", "-crf", String(safeCrf), "-b:v", "0", "-deadline", "realtime", "-cpu-used", "6", "-pix_fmt", "yuv420p"] : [
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    String(safeCrf),
    "-pix_fmt",
    "yuv420p",
    ...params.ext === ".mp4" || params.ext === ".mov" ? ["-movflags", "+faststart"] : []
  ];
  const audioCodecArgs = isWebm ? ["-c:a", "libopus", "-ac", "1", "-b:a", `${params.audioBitrateKbps}k`] : ["-c:a", "aac", "-ac", "1", "-b:a", `${params.audioBitrateKbps}k`];
  const args = [
    "-y",
    "-v",
    "error",
    "-i",
    params.inputPath,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-vf",
    vf,
    ...videoCodecArgs,
    ...audioCodecArgs,
    params.outputPath
  ];
  const res = await runSubprocess("ffmpeg", args, params.timeoutMs);
  return res.ok ? isWebm ? "ffmpeg-vp9" : "ffmpeg-h264" : null;
}
async function encodeAudioWithFfmpeg(params) {
  const bitrate = `${Math.max(12, Math.min(256, Math.round(params.audioBitrateKbps)))}k`;
  const baseArgs = ["-y", "-v", "error", "-i", params.inputPath, "-vn", "-ac", "1", "-ar", "16000"];
  if (params.ext === ".mp3") {
    const res = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "libmp3lame", "-b:a", bitrate, params.outputPath],
      params.timeoutMs
    );
    return res.ok ? "ffmpeg-mp3" : null;
  }
  if (params.ext === ".m4a") {
    const res = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "aac", "-b:a", bitrate, "-movflags", "+faststart", params.outputPath],
      params.timeoutMs
    );
    return res.ok ? "ffmpeg-aac" : null;
  }
  if (params.ext === ".ogg") {
    const opusRes = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "libopus", "-b:a", bitrate, params.outputPath],
      params.timeoutMs
    );
    if (opusRes.ok) return "ffmpeg-opus";
    if (opusRes.enoent) return null;
    await fs.rm(params.outputPath, { force: true }).catch(() => {
    });
    const vorbisRes = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "libvorbis", "-b:a", bitrate, params.outputPath],
      params.timeoutMs
    );
    return vorbisRes.ok ? "ffmpeg-vorbis" : null;
  }
  if (params.ext === ".wav") {
    const res = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "pcm_s16le", params.outputPath],
      params.timeoutMs
    );
    return res.ok ? "ffmpeg-wav-16k" : null;
  }
  if (params.ext === ".flac") {
    const res = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "flac", "-compression_level", "8", params.outputPath],
      params.timeoutMs
    );
    return res.ok ? "ffmpeg-flac-16k" : null;
  }
  return null;
}
function makeSkipped(filePath, kind, originalBytes, reason, extra) {
  return {
    filePath,
    kind,
    status: "skipped",
    originalBytes,
    optimizedBytes: originalBytes,
    savedBytes: 0,
    savedPct: 0,
    reason,
    ...extra
  };
}
async function compressUploadedMediaInPlace(filePath, opts = {}) {
  const kind = classifyUploadedMediaFile(filePath);
  let st;
  try {
    st = await fs.lstat(filePath);
  } catch (err) {
    return {
      filePath,
      kind,
      status: "error",
      originalBytes: 0,
      optimizedBytes: 0,
      savedBytes: 0,
      savedPct: 0,
      reason: err instanceof Error ? err.message : String(err)
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return makeSkipped(filePath, kind, 0, "not-regular-file");
  }
  const origSize = st.size;
  if (origSize <= 0) {
    return makeSkipped(filePath, kind, 0, "empty-file");
  }
  if (origSize > MAX_MEDIA_INPUT_BYTES) {
    return makeSkipped(filePath, kind, origSize, "exceeds-max-input-bytes");
  }
  if (!kind) {
    return makeSkipped(filePath, null, origSize, "unsupported-extension");
  }
  const ext = path.extname(filePath).toLowerCase();
  const maxEdge = opts.maxEdge !== void 0 && Number.isFinite(opts.maxEdge) && opts.maxEdge >= 64 ? Math.round(opts.maxEdge) : DEFAULT_MAX_EDGE;
  const minImageBytes = opts.minImageBytes ?? DEFAULT_MIN_IMAGE_BYTES;
  const minVideoBytes = opts.minVideoBytes ?? DEFAULT_MIN_VIDEO_BYTES;
  const minAudioBytes = opts.minAudioBytes ?? DEFAULT_MIN_AUDIO_BYTES;
  const fps = opts.fps ?? DEFAULT_VIDEO_FPS;
  const crf = opts.crf ?? DEFAULT_VIDEO_CRF;
  const jpegQuality = opts.jpegQuality ?? DEFAULT_JPEG_QUALITY;
  const webpQuality = opts.webpQuality ?? DEFAULT_WEBP_QUALITY;
  const audioBitrateKbps = opts.audioBitrateKbps ?? DEFAULT_AUDIO_BITRATE_KBPS;
  const minSavingsRatio = opts.minSavingsRatio ?? MIN_SAVINGS_RATIO;
  const minSavingsBytes = opts.minSavingsBytes ?? MIN_SAVINGS_BYTES;
  const timeoutMs = Math.max(1e3, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const platform = opts.platform ?? process.platform;
  const tmpOutPath = path.join(
    os.tmpdir(),
    `agy-media-${process.pid}-${crypto.randomBytes(6).toString("hex")}${ext}`
  );
  try {
    if (kind === "image") {
      const hdr = await readImageHeaderFromFile(filePath);
      if (!extMatchesImageHeader(ext, hdr) || !hdr) {
        return makeSkipped(filePath, "image", origSize, "header-mismatch");
      }
      if (hdr.width > MAX_IMAGE_DIMENSION || hdr.height > MAX_IMAGE_DIMENSION || hdr.width * hdr.height > MAX_IMAGE_PIXELS) {
        return makeSkipped(filePath, "image", origSize, "dimensions-exceeded", {
          width: hdr.width,
          height: hdr.height
        });
      }
      const { targetWidth, targetHeight, needsResize } = computeTargetDimensions(
        hdr.width,
        hdr.height,
        maxEdge
      );
      if (!needsResize && origSize < minImageBytes) {
        return makeSkipped(filePath, "image", origSize, "below-threshold", {
          width: hdr.width,
          height: hdr.height,
          targetWidth,
          targetHeight
        });
      }
      if (opts.dryRun) {
        return {
          filePath,
          kind: "image",
          status: "dry-run",
          originalBytes: origSize,
          optimizedBytes: origSize,
          savedBytes: 0,
          savedPct: 0,
          width: hdr.width,
          height: hdr.height,
          targetWidth,
          targetHeight,
          reason: needsResize ? "would-resize-and-compress" : "would-compress"
        };
      }
      const imgFormat = hdr.format;
      const quality = imgFormat === "webp" ? webpQuality : jpegQuality;
      let engineUsed2 = null;
      if (opts.engines?.encodeImage) {
        engineUsed2 = await opts.engines.encodeImage({
          inputPath: filePath,
          outputPath: tmpOutPath,
          format: imgFormat,
          width: hdr.width,
          height: hdr.height,
          targetWidth,
          targetHeight,
          quality,
          timeoutMs
        });
      } else {
        const ffRes = await encodeImageWithFfmpeg({
          inputPath: filePath,
          outputPath: tmpOutPath,
          format: imgFormat,
          targetWidth,
          targetHeight,
          needsResize,
          jpegQuality,
          webpQuality,
          timeoutMs,
          origSize,
          minSavingsRatio,
          minSavingsBytes,
          ext
        });
        engineUsed2 = ffRes.engine;
        if (!engineUsed2) {
          await fs.rm(tmpOutPath, { force: true }).catch(() => {
          });
          engineUsed2 = await encodeImageWithPythonPillow({
            inputPath: filePath,
            outputPath: tmpOutPath,
            format: imgFormat,
            targetWidth,
            targetHeight,
            quality,
            timeoutMs,
            platform
          });
        }
        if (!engineUsed2) {
          await fs.rm(tmpOutPath, { force: true }).catch(() => {
          });
          engineUsed2 = await encodeImageWithOsNative({
            inputPath: filePath,
            outputPath: tmpOutPath,
            format: imgFormat,
            targetWidth,
            targetHeight,
            quality,
            timeoutMs,
            platform
          });
        }
      }
      if (!engineUsed2) {
        return makeSkipped(filePath, "image", origSize, "no-encoder-available", {
          width: hdr.width,
          height: hdr.height,
          targetWidth,
          targetHeight
        });
      }
      const outStat2 = await fs.stat(tmpOutPath).catch(() => null);
      if (!outStat2 || !outStat2.isFile() || outStat2.size <= 0) {
        return makeSkipped(filePath, "image", origSize, "empty-output", {
          engine: engineUsed2,
          width: hdr.width,
          height: hdr.height
        });
      }
      const outHdr = await readImageHeaderFromFile(tmpOutPath);
      if (!extMatchesImageHeader(ext, outHdr)) {
        return makeSkipped(filePath, "image", origSize, "invalid-output-header", {
          engine: engineUsed2,
          width: hdr.width,
          height: hdr.height
        });
      }
      if (!passesAntiBloatGuard(origSize, outStat2.size, minSavingsRatio, minSavingsBytes)) {
        return makeSkipped(filePath, "image", origSize, "anti-bloat", {
          engine: engineUsed2,
          width: hdr.width,
          height: hdr.height,
          targetWidth: outHdr?.width ?? targetWidth,
          targetHeight: outHdr?.height ?? targetHeight
        });
      }
      await replaceFileInPlaceSafe(filePath, tmpOutPath);
      const savedBytes2 = origSize - outStat2.size;
      return {
        filePath,
        kind: "image",
        status: "compressed",
        originalBytes: origSize,
        optimizedBytes: outStat2.size,
        savedBytes: savedBytes2,
        savedPct: Number((savedBytes2 / origSize * 100).toFixed(1)),
        engine: engineUsed2,
        width: hdr.width,
        height: hdr.height,
        targetWidth: outHdr?.width ?? targetWidth,
        targetHeight: outHdr?.height ?? targetHeight
      };
    }
    if (kind === "video") {
      if (origSize < minVideoBytes) {
        return makeSkipped(filePath, "video", origSize, "below-threshold");
      }
      if (opts.dryRun) {
        return {
          filePath,
          kind: "video",
          status: "dry-run",
          originalBytes: origSize,
          optimizedBytes: origSize,
          savedBytes: 0,
          savedPct: 0,
          reason: "would-compress-video"
        };
      }
      const engineUsed2 = opts.engines?.encodeVideo ? await opts.engines.encodeVideo({
        inputPath: filePath,
        outputPath: tmpOutPath,
        ext,
        maxEdge,
        fps,
        crf,
        audioBitrateKbps,
        timeoutMs
      }) : await encodeVideoWithFfmpeg({
        inputPath: filePath,
        outputPath: tmpOutPath,
        ext,
        maxEdge,
        fps,
        crf,
        audioBitrateKbps,
        timeoutMs
      });
      if (!engineUsed2) {
        return makeSkipped(filePath, "video", origSize, "no-encoder-available");
      }
      const outStat2 = await fs.stat(tmpOutPath).catch(() => null);
      if (!outStat2 || !outStat2.isFile() || outStat2.size <= 0) {
        return makeSkipped(filePath, "video", origSize, "empty-output", {
          engine: engineUsed2
        });
      }
      const head2 = await readHeadBytes(tmpOutPath, 16);
      if (!extMatchesContainerHeader(ext, head2)) {
        return makeSkipped(filePath, "video", origSize, "invalid-output-header", {
          engine: engineUsed2
        });
      }
      if (!passesAntiBloatGuard(origSize, outStat2.size, minSavingsRatio, minSavingsBytes)) {
        return makeSkipped(filePath, "video", origSize, "anti-bloat", {
          engine: engineUsed2
        });
      }
      await replaceFileInPlaceSafe(filePath, tmpOutPath);
      const savedBytes2 = origSize - outStat2.size;
      return {
        filePath,
        kind: "video",
        status: "compressed",
        originalBytes: origSize,
        optimizedBytes: outStat2.size,
        savedBytes: savedBytes2,
        savedPct: Number((savedBytes2 / origSize * 100).toFixed(1)),
        engine: engineUsed2
      };
    }
    if (origSize < minAudioBytes) {
      return makeSkipped(filePath, "audio", origSize, "below-threshold");
    }
    if (opts.dryRun) {
      return {
        filePath,
        kind: "audio",
        status: "dry-run",
        originalBytes: origSize,
        optimizedBytes: origSize,
        savedBytes: 0,
        savedPct: 0,
        reason: "would-compress-audio"
      };
    }
    const engineUsed = opts.engines?.encodeAudio ? await opts.engines.encodeAudio({
      inputPath: filePath,
      outputPath: tmpOutPath,
      ext,
      audioBitrateKbps,
      timeoutMs
    }) : await encodeAudioWithFfmpeg({
      inputPath: filePath,
      outputPath: tmpOutPath,
      ext,
      audioBitrateKbps,
      timeoutMs
    });
    if (!engineUsed) {
      return makeSkipped(filePath, "audio", origSize, "no-encoder-available");
    }
    const outStat = await fs.stat(tmpOutPath).catch(() => null);
    if (!outStat || !outStat.isFile() || outStat.size <= 0) {
      return makeSkipped(filePath, "audio", origSize, "empty-output", {
        engine: engineUsed
      });
    }
    const head = await readHeadBytes(tmpOutPath, 16);
    if (!extMatchesContainerHeader(ext, head)) {
      return makeSkipped(filePath, "audio", origSize, "invalid-output-header", {
        engine: engineUsed
      });
    }
    if (!passesAntiBloatGuard(origSize, outStat.size, minSavingsRatio, minSavingsBytes)) {
      return makeSkipped(filePath, "audio", origSize, "anti-bloat", {
        engine: engineUsed
      });
    }
    await replaceFileInPlaceSafe(filePath, tmpOutPath);
    const savedBytes = origSize - outStat.size;
    return {
      filePath,
      kind: "audio",
      status: "compressed",
      originalBytes: origSize,
      optimizedBytes: outStat.size,
      savedBytes,
      savedPct: Number((savedBytes / origSize * 100).toFixed(1)),
      engine: engineUsed
    };
  } catch (err) {
    return {
      filePath,
      kind,
      status: "error",
      originalBytes: origSize,
      optimizedBytes: origSize,
      savedBytes: 0,
      savedPct: 0,
      reason: err instanceof Error ? err.message : String(err)
    };
  } finally {
    await fs.rm(tmpOutPath, { force: true }).catch(() => {
    });
  }
}

// src/pre-invocation-media.ts
var DEFAULT_FRESH_WINDOW_MS = 15 * 60 * 1e3;
var MAX_FILES_PER_TURN = 4;
var DEFAULT_TOTAL_BUDGET_MS = 22e3;
var DEFAULT_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var MAX_STDIN_BYTES = 256 * 1024;
var STATE_MAX_BYTES = 128 * 1024;
var STATE_PRUNE_MAX_ENTRIES = 200;
var SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
var COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;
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
function getHomeDir(env = process.env, platform = process.platform) {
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
    return os2.homedir()?.trim() || "";
  } catch {
    return "";
  }
}
function isCompactInvocation(payload) {
  const cmdFields = [payload.command, payload.slashCommand, payload.slash_command];
  for (const raw of cmdFields) {
    if (typeof raw !== "string") continue;
    const norm = raw.trim().toLowerCase();
    if (norm === "compact" || COMPACT_CMD_RE.test(norm)) {
      return true;
    }
  }
  const textFields = [
    payload.prompt,
    payload.userPrompt,
    payload.user_prompt,
    payload.message,
    payload.input
  ];
  for (const raw of textFields) {
    if (typeof raw !== "string") continue;
    if (COMPACT_CMD_RE.test(raw.trim())) {
      return true;
    }
  }
  return false;
}
function extractConvDirFromTranscriptPath(transcriptPath) {
  const trimmed = transcriptPath.trim();
  if (!trimmed) return null;
  const resolved = path2.resolve(trimmed);
  let cur = path2.dirname(resolved);
  for (let depth = 0; depth < 6; depth++) {
    const parent = path2.dirname(cur);
    if (parent === cur) break;
    if (path2.basename(parent).toLowerCase() === "brain") {
      const convId = path2.basename(cur);
      if (convId && convId !== "." && convId !== "..") {
        return { convDir: cur, convId };
      }
    }
    cur = parent;
  }
  return null;
}
function resolveUploadTarget(payload, env = process.env, platform = process.platform) {
  const explicitConvId = (payload.conversationId ?? payload.conversation_id ?? payload.sessionId ?? payload.session_id ?? "").trim();
  const rawArtifactDir = (payload.artifactDirectoryPath ?? payload.artifact_directory_path ?? "").trim();
  if (rawArtifactDir) {
    const resolvedArtifact = path2.resolve(rawArtifactDir);
    const derivedConvId = explicitConvId || path2.basename(resolvedArtifact);
    if (derivedConvId) {
      return {
        uploadDir: path2.join(resolvedArtifact, ".user_uploaded"),
        convId: derivedConvId
      };
    }
  }
  const rawTranscript = (payload.transcriptPath ?? payload.transcript_path ?? "").trim();
  if (rawTranscript) {
    const fromTranscript = extractConvDirFromTranscriptPath(rawTranscript);
    if (fromTranscript) {
      return {
        uploadDir: path2.join(fromTranscript.convDir, ".user_uploaded"),
        convId: explicitConvId || fromTranscript.convId
      };
    }
  }
  if (!explicitConvId || !SAFE_CONV_ID_RE.test(explicitConvId) || explicitConvId === "." || explicitConvId === "..") {
    return null;
  }
  const envAppData = getEnvValue2(env, "ANTIGRAVITY_EXECUTABLE_DATA_DIR", platform)?.trim() || getEnvValue2(env, "AGY_FAST_APP_DATA_DIR", platform)?.trim() || getEnvValue2(env, "ANTIGRAVITY_APP_DATA_DIR", platform)?.trim();
  let appDataDir = "";
  if (envAppData) {
    appDataDir = path2.resolve(envAppData);
  } else {
    const home = getHomeDir(env, platform);
    if (!home) return null;
    appDataDir = path2.join(path2.resolve(home), ".gemini", "antigravity");
  }
  return {
    uploadDir: path2.join(appDataDir, "brain", explicitConvId, ".user_uploaded"),
    convId: explicitConvId
  };
}
function sanitizeStateFileId(convId) {
  if (SAFE_CONV_ID_RE.test(convId) && convId !== "." && convId !== "..") {
    return convId;
  }
  return crypto2.createHash("sha256").update(convId).digest("hex").slice(0, 24);
}
function isOwnedByCurrentUser2(st, platform) {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}
function ensureSafeStateDir(env, platform) {
  const paths = resolveMediaCachePaths(env, platform);
  if (!paths) return null;
  for (const dir of paths.strictDirs) {
    try {
      const st = fsSync2.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser2(st, platform)) {
        return null;
      }
    } catch (err) {
      const code = err?.code;
      if (code !== "ENOENT") return null;
    }
  }
  try {
    fsSync2.mkdirSync(paths.stateDir, { recursive: true, mode: 448 });
    const st = fsSync2.lstatSync(paths.stateDir);
    if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser2(st, platform)) {
      return null;
    }
    if (platform !== "win32") {
      fsSync2.chmodSync(paths.stateDir, 448);
    }
    return fsSync2.realpathSync(paths.stateDir);
  } catch {
    return null;
  }
}
function readConversationState(statePath, platform) {
  try {
    const st = fsSync2.lstatSync(statePath);
    if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser2(st, platform) || st.size > STATE_MAX_BYTES) {
      return null;
    }
    const raw = fsSync2.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed;
    if (obj.version !== 1 || typeof obj.lastDirMtimeMs !== "number") {
      return null;
    }
    const files = {};
    if (obj.files && typeof obj.files === "object" && !Array.isArray(obj.files)) {
      for (const [k, v] of Object.entries(obj.files)) {
        if (v && typeof v === "object" && !Array.isArray(v) && typeof v.size === "number" && typeof v.mtimeMs === "number") {
          files[k] = {
            size: v.size,
            mtimeMs: v.mtimeMs
          };
        }
      }
    }
    return {
      version: 1,
      updatedAtMs: typeof obj.updatedAtMs === "number" ? obj.updatedAtMs : 0,
      lastDirMtimeMs: obj.lastDirMtimeMs,
      files
    };
  } catch {
    return null;
  }
}
function writeConversationState(stateDir, stateFileName, state, nowMs, stateTtlMs, platform) {
  try {
    const statePath = path2.join(stateDir, stateFileName);
    const tmpPath = path2.join(
      stateDir,
      `.tmp-${process.pid}-${crypto2.randomBytes(4).toString("hex")}.json`
    );
    fsSync2.writeFileSync(tmpPath, JSON.stringify(state), { encoding: "utf8", mode: 384 });
    try {
      fsSync2.renameSync(tmpPath, statePath);
    } catch {
      try {
        fsSync2.copyFileSync(tmpPath, statePath);
      } finally {
        try {
          fsSync2.unlinkSync(tmpPath);
        } catch {
        }
      }
    }
    if (platform !== "win32") {
      try {
        fsSync2.chmodSync(statePath, 384);
      } catch {
      }
    }
    pruneStaleStateFiles(stateDir, stateFileName, nowMs, stateTtlMs);
  } catch {
  }
}
function pruneStaleStateFiles(stateDir, keepFileName, nowMs, ttlMs) {
  try {
    const names = fsSync2.readdirSync(stateDir);
    const cutoffMs = nowMs - ttlMs;
    let scanned = 0;
    for (const name of names) {
      if (scanned >= STATE_PRUNE_MAX_ENTRIES) break;
      if (!name.endsWith(".json") || name.startsWith(".") || name === keepFileName) continue;
      scanned++;
      const fullPath = path2.join(stateDir, name);
      try {
        const st = fsSync2.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.mtimeMs < cutoffMs) {
          fsSync2.unlinkSync(fullPath);
        }
      } catch {
      }
    }
  } catch {
  }
}
function mtimesEqual(a, b) {
  return Math.abs(a - b) < 1;
}
async function evaluateMediaCompressHook(payload, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nowMs = options.nowMs ?? Date.now();
  const freshWindowMs = options.freshWindowMs ?? DEFAULT_FRESH_WINDOW_MS;
  const maxFilesPerTurn = Math.max(1, Math.trunc(options.maxFilesPerTurn ?? MAX_FILES_PER_TURN));
  const totalBudgetMs = Math.max(1e3, Math.trunc(options.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS));
  const stateTtlMs = options.stateTtlMs ?? DEFAULT_STATE_TTL_MS;
  if (isCompactInvocation(payload)) {
    return { response: {}, skippedReason: "compact-command", checked: 0, compressed: 0, results: [] };
  }
  if (!isMediaCompressEnabled(env, platform)) {
    return { response: {}, skippedReason: "disabled", checked: 0, compressed: 0, results: [] };
  }
  const target = resolveUploadTarget(payload, env, platform);
  if (!target) {
    return { response: {}, skippedReason: "no-upload-dir", checked: 0, compressed: 0, results: [] };
  }
  const { uploadDir, convId } = target;
  let dirStat;
  try {
    dirStat = fsSync2.lstatSync(uploadDir);
  } catch {
    return {
      response: {},
      skippedReason: "upload-dir-missing",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: []
    };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return {
      response: {},
      skippedReason: "upload-dir-invalid",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: []
    };
  }
  if (nowMs - dirStat.mtimeMs > freshWindowMs) {
    return {
      response: {},
      skippedReason: "upload-dir-stale",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: []
    };
  }
  const stateFileName = `${sanitizeStateFileId(convId)}.json`;
  const statePaths = resolveMediaCachePaths(env, platform);
  const existingStatePath = statePaths ? path2.join(statePaths.stateDir, stateFileName) : null;
  const prevState = existingStatePath ? readConversationState(existingStatePath, platform) : null;
  if (prevState && prevState.lastDirMtimeMs > 0 && mtimesEqual(prevState.lastDirMtimeMs, dirStat.mtimeMs)) {
    return {
      response: {},
      skippedReason: "dir-unchanged",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: []
    };
  }
  let names;
  try {
    names = fsSync2.readdirSync(uploadDir);
  } catch {
    return {
      response: {},
      skippedReason: "readdir-failed",
      uploadDir,
      checked: 0,
      compressed: 0,
      results: []
    };
  }
  const prevFiles = prevState?.files ?? {};
  const nextFiles = {};
  const candidates = [];
  for (const name of names) {
    if (!name || name.startsWith(".")) continue;
    if (!classifyUploadedMediaFile(name)) continue;
    const fullPath = path2.join(uploadDir, name);
    let st;
    try {
      st = fsSync2.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (nowMs - st.mtimeMs > freshWindowMs) {
      if (prevFiles[name]) {
        nextFiles[name] = prevFiles[name];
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
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const startedAt = Date.now();
  const deadlineMs = startedAt + totalBudgetMs;
  const results = [];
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
    const cand = candidates[i];
    const perFileTimeout = Math.min(remainingMs - 500, options.compressOptions?.timeoutMs ?? 18e3);
    const res = await compressUploadedMediaInPlace(cand.fullPath, {
      ...options.compressOptions,
      env,
      platform,
      timeoutMs: Math.max(1e3, perFileTimeout)
    });
    results.push(res);
    if (res.status === "compressed") {
      compressed++;
    }
    try {
      const postSt = fsSync2.lstatSync(cand.fullPath);
      if (postSt.isFile()) {
        nextFiles[cand.name] = { size: postSt.size, mtimeMs: postSt.mtimeMs };
      }
    } catch {
      nextFiles[cand.name] = { size: cand.size, mtimeMs: cand.mtimeMs };
    }
  }
  const safeStateDir = ensureSafeStateDir(env, platform);
  if (safeStateDir) {
    let postDirMtimeMs = dirStat.mtimeMs;
    try {
      postDirMtimeMs = fsSync2.lstatSync(uploadDir).mtimeMs;
    } catch {
    }
    writeConversationState(
      safeStateDir,
      stateFileName,
      {
        version: 1,
        updatedAtMs: nowMs,
        // If we hit cap or budget, set 0 so the next turn picks up remaining fresh files
        lastDirMtimeMs: truncatedByCapOrBudget ? 0 : postDirMtimeMs,
        files: nextFiles
      },
      nowMs,
      stateTtlMs,
      platform
    );
  }
  return {
    response: {},
    uploadDir,
    checked: results.length,
    compressed,
    results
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
async function main() {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit("{}\n");
      return;
    }
    let payload;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        writeAndExit("{}\n");
        return;
      }
      payload = parsed;
    } catch {
      writeAndExit("{}\n");
      return;
    }
    await evaluateMediaCompressHook(payload);
    writeAndExit("{}\n");
  } catch {
    writeAndExit("{}\n");
  }
}
function shouldRunAsHookEntrypoint() {
  const selfPath = fileURLToPath(import.meta.url);
  const selfBase = path2.basename(selfPath).toLowerCase();
  if (selfBase !== "pre-invocation-media.mjs" && selfBase !== "pre-invocation-media.ts") {
    return false;
  }
  if (!process.argv[1]) {
    return true;
  }
  try {
    return path2.resolve(process.argv[1]) === path2.resolve(selfPath);
  } catch {
    return false;
  }
}
if (shouldRunAsHookEntrypoint()) {
  void main();
}
export {
  DEFAULT_FRESH_WINDOW_MS,
  DEFAULT_STATE_TTL_MS,
  DEFAULT_TOTAL_BUDGET_MS,
  MAX_FILES_PER_TURN,
  evaluateMediaCompressHook,
  isCompactInvocation,
  resolveUploadTarget
};
