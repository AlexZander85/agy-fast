import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync, { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export type UploadedMediaKind = "image" | "video" | "audio";
export type RasterImageFormat = "png" | "jpeg" | "webp" | "gif" | "bmp";

export interface RasterImageHeader {
  format: RasterImageFormat;
  width: number;
  height: number;
}

export interface MediaCompressEngineOverrides {
  /** Custom encoder for unit tests or specialized environments. Returns engine name on write, or null to skip/fallback. */
  encodeImage?: (req: {
    inputPath: string;
    outputPath: string;
    format: "png" | "jpeg" | "webp";
    width: number;
    height: number;
    targetWidth: number;
    targetHeight: number;
    quality: number;
    timeoutMs: number;
  }) => Promise<string | null>;
  encodeVideo?: (req: {
    inputPath: string;
    outputPath: string;
    ext: string;
    maxEdge: number;
    fps: number;
    crf: number;
    audioBitrateKbps: number;
    timeoutMs: number;
  }) => Promise<string | null>;
  encodeAudio?: (req: {
    inputPath: string;
    outputPath: string;
    ext: string;
    audioBitrateKbps: number;
    timeoutMs: number;
  }) => Promise<string | null>;
}

export interface MediaCompressOptions {
  maxEdge?: number;
  minImageBytes?: number;
  minVideoBytes?: number;
  minAudioBytes?: number;
  fps?: number;
  crf?: number;
  jpegQuality?: number;
  webpQuality?: number;
  audioBitrateKbps?: number;
  minSavingsRatio?: number;
  minSavingsBytes?: number;
  dryRun?: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  engines?: MediaCompressEngineOverrides;
}

export interface MediaCompressResult {
  filePath: string;
  kind: UploadedMediaKind | null;
  status: "compressed" | "skipped" | "dry-run" | "error";
  originalBytes: number;
  optimizedBytes: number;
  savedBytes: number;
  savedPct: number;
  engine?: string;
  reason?: string;
  width?: number;
  height?: number;
  targetWidth?: number;
  targetHeight?: number;
}

export const DEFAULT_MAX_EDGE = 1280;
export const DEFAULT_MIN_IMAGE_BYTES = 180 * 1024;
export const DEFAULT_MIN_VIDEO_BYTES = 1_572_864; // 1.5 MiB
export const DEFAULT_MIN_AUDIO_BYTES = 512 * 1024;
export const DEFAULT_VIDEO_FPS = 1;
export const DEFAULT_VIDEO_CRF = 30;
export const DEFAULT_JPEG_QUALITY = 80;
export const DEFAULT_WEBP_QUALITY = 78;
export const DEFAULT_AUDIO_BITRATE_KBPS = 32;
export const DEFAULT_TIMEOUT_MS = 18_000;

export const MAX_MEDIA_INPUT_BYTES = 100 * 1024 * 1024; // 100 MiB
export const MAX_IMAGE_DIMENSION = 16384;
export const MAX_IMAGE_PIXELS = 80_000_000;
export const MIN_SAVINGS_RATIO = 0.1;
export const MIN_SAVINGS_BYTES = 4096;

const MEDIA_CONFIG_MAX_BYTES = 64 * 1024;
const DISABLED_VALUES = new Set(["0", "off", "false", "no"]);
const ENABLED_VALUES = new Set(["1", "on", "true", "yes"]);

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv"]);
const AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".ogg", ".flac"]);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
    const norm = val.trim().toLowerCase();
    if (!norm) return null;
    if (DISABLED_VALUES.has(norm)) return false;
    if (ENABLED_VALUES.has(norm)) return true;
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

export interface ResolvedMediaCachePaths {
  cacheDir: string;
  stateDir: string;
  strictDirs: string[];
}

function resolveDefaultMediaCachePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedMediaCachePaths | null {
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, "agy-fast");
  const stateDir = path.join(cacheDir, "media-state");
  return { cacheDir, stateDir, strictDirs: [cacheParent, cacheDir, stateDir] };
}

export function resolveMediaCachePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedMediaCachePaths | null {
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

function isOwnedByCurrentUser(st: fsSync.Stats, platform: NodeJS.Platform): boolean {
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
    const st = fsSync.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (checkOwner && !isOwnedByCurrentUser(st, platform)) return false;
    return true;
  } catch {
    return false;
  }
}

function readSafeMediaCompressFlagFromCacheDir(
  cacheDir: string,
  strictDirs: string[],
  platform: NodeJS.Platform,
): boolean | null {
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform, true)) return null;
  }
  let realCacheDir: string;
  try {
    realCacheDir = fsSync.realpathSync(cacheDir);
  } catch {
    return null;
  }
  if (!verifyRealDir(realCacheDir, platform, true)) return null;

  const configPath = path.join(realCacheDir, "config.json");
  let st: fsSync.Stats;
  try {
    st = fsSync.lstatSync(configPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st, platform)) {
    return null;
  }
  if (st.size > MEDIA_CONFIG_MAX_BYTES) return null;

  let fd: number | undefined;
  try {
    const noFollow =
      platform !== "win32" && typeof fsSync.constants.O_NOFOLLOW === "number"
        ? fsSync.constants.O_NOFOLLOW
        : 0;
    fd = fsSync.openSync(configPath, fsSync.constants.O_RDONLY | noFollow);
    const fdStat = fsSync.fstatSync(fd);
    if (
      !fdStat.isFile() ||
      !isOwnedByCurrentUser(fdStat, platform) ||
      fdStat.size > MEDIA_CONFIG_MAX_BYTES
    ) {
      return null;
    }
    const chunks: Buffer[] = [];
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
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parseBoolConfigValue((parsed as Record<string, unknown>).mediaCompress);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function isMediaCompressEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const raw = getEnvValue(env, "AGY_FAST_MEDIA_COMPRESS", platform)?.trim().toLowerCase();
  if (raw) {
    return !DISABLED_VALUES.has(raw);
  }

  const paths = resolveMediaCachePaths(env, platform);
  if (!paths) return true;

  const primaryFlag = readSafeMediaCompressFlagFromCacheDir(
    paths.cacheDir,
    paths.strictDirs.slice(0, -1),
    platform,
  );
  if (primaryFlag !== null) return primaryFlag;

  const hasCustomCache = Boolean(getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim());
  const hasGeminiHome = Boolean(getEnvValue(env, "GEMINI_HOME", platform)?.trim());
  if (!hasCustomCache && hasGeminiHome) {
    const canonicalPaths = resolveDefaultMediaCachePaths(env, platform);
    if (canonicalPaths) {
      const caseInsensitive = platform === "win32" || platform === "darwin";
      const canonicalKey = caseInsensitive
        ? canonicalPaths.cacheDir.toLowerCase()
        : canonicalPaths.cacheDir;
      const primaryKey = caseInsensitive
        ? paths.cacheDir.toLowerCase()
        : paths.cacheDir;
      if (canonicalKey !== primaryKey) {
        const fallbackFlag = readSafeMediaCompressFlagFromCacheDir(
          canonicalPaths.cacheDir,
          canonicalPaths.strictDirs.slice(0, -1),
          platform,
        );
        if (fallbackFlag !== null) return fallbackFlag;
      }
    }
  }

  return true;
}

export function classifyUploadedMediaFile(filePath: string): UploadedMediaKind | null {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return null;
}

function isJpegSofMarker(marker: number): boolean {
  // SOF0..SOF15 excluding DHT (0xC4), JPG (0xC8), DAC (0xCC)
  return (
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 &&
    marker !== 0xc8 &&
    marker !== 0xcc
  );
}

/**
 * Zero-dependency binary header parser for PNG, JPEG, WebP (VP8/VP8L/VP8X), GIF, and BMP.
 */
export function inspectRasterImageHeader(buf: Buffer): RasterImageHeader | null {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;

  // PNG: 8-byte signature + IHDR chunk (width @16..19, height @20..23)
  if (
    buf.length >= 24 &&
    buf.subarray(0, 8).equals(PNG_MAGIC) &&
    buf.toString("ascii", 12, 16) === "IHDR"
  ) {
    const ihdrLen = buf.readUInt32BE(8);
    if (ihdrLen < 13) return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { format: "png", width, height };
    }
    return null;
  }

  // JPEG: SOI (FF D8), scan segments for SOF0/SOF2 (and other SOF markers)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset < buf.length) {
      while (offset < buf.length && buf[offset] !== 0xff) {
        offset++;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset++;
      }
      if (offset >= buf.length) break;
      const marker = buf[offset++]!;
      // EOI (0xD9) or SOS (0xDA): stop scanning
      if (marker === 0xd9 || marker === 0xda) break;
      // Standalone markers without payload length
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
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

  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
  if (
    buf.length >= 20 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunkType = buf.toString("ascii", 12, 16);
    if (chunkType === "VP8 " && buf.length >= 30) {
      // VP8 bitstream start code at bytes 23..25: 0x9D 0x01 0x2A
      if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) {
          return { format: "webp", width, height };
        }
      }
      return null;
    }
    if (chunkType === "VP8L" && buf.length >= 25) {
      if (buf[20] === 0x2f) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) {
          return { format: "webp", width, height };
        }
      }
      return null;
    }
    if (chunkType === "VP8X" && buf.length >= 30) {
      const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      if (width > 0 && height > 0) {
        return { format: "webp", width, height };
      }
      return null;
    }
    return null;
  }

  // GIF: GIF87a / GIF89a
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

  // BMP: "BM" + DIB header
  if (buf.length >= 22 && buf[0] === 0x42 && buf[1] === 0x4d) {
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

export function extMatchesImageHeader(
  ext: string,
  hdr: RasterImageHeader | null,
): boolean {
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

function extMatchesContainerHeader(ext: string, buf: Buffer): boolean {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  const norm = ext.toLowerCase();
  if (norm === ".mp4" || norm === ".mov" || norm === ".m4a") {
    if (buf.length < 8) return false;
    const box = buf.toString("ascii", 4, 8);
    return (
      box === "ftyp" ||
      box === "moov" ||
      box === "mdat" ||
      box === "wide" ||
      box === "free"
    );
  }
  if (norm === ".webm" || norm === ".mkv") {
    return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  }
  if (norm === ".wav") {
    return (
      buf.length >= 12 &&
      buf.toString("ascii", 0, 4) === "RIFF" &&
      buf.toString("ascii", 8, 12) === "WAVE"
    );
  }
  if (norm === ".flac") {
    return buf.toString("ascii", 0, 4) === "fLaC";
  }
  if (norm === ".ogg") {
    return buf.toString("ascii", 0, 4) === "OggS";
  }
  if (norm === ".mp3") {
    if (buf.toString("ascii", 0, 3) === "ID3") return true;
    return buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0;
  }
  return false;
}

async function readHeadBytes(filePath: string, maxBytes: number): Promise<Buffer> {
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

async function readImageHeaderFromFile(filePath: string): Promise<RasterImageHeader | null> {
  const head = await readHeadBytes(filePath, 65_536);
  const hdr = inspectRasterImageHeader(head);
  if (hdr) return hdr;
  // Large EXIF/ICC/XMP APP segments in JPEG can occasionally exceed 64 KB before SOF
  if (head.length === 65_536 && head[0] === 0xff && head[1] === 0xd8) {
    const larger = await readHeadBytes(filePath, 262_144);
    return inspectRasterImageHeader(larger);
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableWindowsRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/**
 * Atomically swaps `tmpPath` into `targetPath`, staging into target's directory
 * when needed (avoiding EXDEV) and retrying transient Windows AV/indexer locks
 * with a safe backup-swap fallback so `targetPath` is never corrupted on failure.
 */
export async function replaceFileInPlaceSafe(
  targetPath: string,
  tmpPath: string,
): Promise<void> {
  const tmpStat = await fs.stat(tmpPath);
  if (!tmpStat.isFile() || tmpStat.size <= 0) {
    throw new Error("Replacement temp file is missing or empty.");
  }

  const targetDir = path.dirname(targetPath);
  const tmpDir = path.dirname(tmpPath);
  const sameDir =
    process.platform === "win32" || process.platform === "darwin"
      ? path.resolve(targetDir).toLowerCase() === path.resolve(tmpDir).toLowerCase()
      : path.resolve(targetDir) === path.resolve(tmpDir);

  const rand = crypto.randomBytes(4).toString("hex");
  const ext = path.extname(targetPath);
  let swapSource = tmpPath;
  let stagedSibling: string | null = null;

  if (!sameDir) {
    stagedSibling = path.join(targetDir, `.agy-media-swap-${process.pid}-${rand}${ext}`);
    await fs.copyFile(tmpPath, stagedSibling);
    swapSource = stagedSibling;
  }

  const retryDelays = [25, 60, 120];
  let lastErr: unknown = null;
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
        await sleep(retryDelays[attempt]!);
      }
    }

    if (!swapped && isRetryableWindowsRenameError(lastErr)) {
      // Safe backup-swap fallback when direct overwrite-rename fails on Windows
      const bakPath = path.join(targetDir, `.agy-media-bak-${process.pid}-${rand}${ext}`);
      let movedTargetToBak = false;
      try {
        await fs.rename(targetPath, bakPath);
        movedTargetToBak = true;
        await fs.rename(swapSource, targetPath);
        swapped = true;
        await fs.rm(bakPath, { force: true }).catch(() => {});
      } catch (backupErr) {
        if (movedTargetToBak) {
          await fs.rename(bakPath, targetPath).catch(() => {});
        }
        throw backupErr;
      }
    }

    if (!swapped) {
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    }

    if (stagedSibling) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  } catch (err) {
    if (stagedSibling) {
      await fs.rm(stagedSibling, { force: true }).catch(() => {});
    }
    throw err;
  }
}

interface SpawnBinResult {
  ok: boolean;
  code: number | null;
  enoent: boolean;
  timedOut: boolean;
  stderr: string;
}

function runSubprocess(
  bin: string,
  args: string[],
  timeoutMs: number,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<SpawnBinResult> {
  return new Promise<SpawnBinResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let stderr = "";
    const finish = (res: SpawnBinResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        shell: false,
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      finish({
        ok: false,
        code: null,
        enoent: code === "ENOENT",
        timedOut: false,
        stderr: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore kill error
      }
    }, Math.max(500, timeoutMs));
    timer.unref();

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 2048) {
        stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });

    child.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      finish({
        ok: false,
        code: null,
        enoent: code === "ENOENT",
        timedOut,
        stderr: err.message,
      });
    });

    child.on("close", (code) => {
      finish({
        ok: !timedOut && code === 0,
        code,
        enoent: false,
        timedOut,
        stderr,
      });
    });
  });
}

function passesAntiBloatGuard(
  origSize: number,
  newSize: number,
  minSavingsRatio: number,
  minSavingsBytes: number,
): boolean {
  return (
    newSize > 0 &&
    newSize < origSize * (1 - minSavingsRatio) &&
    origSize - newSize >= minSavingsBytes
  );
}

function computeTargetDimensions(
  width: number,
  height: number,
  maxEdge: number,
): { targetWidth: number; targetHeight: number; needsResize: boolean } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) {
    return { targetWidth: width, targetHeight: height, needsResize: false };
  }
  const scale = maxEdge / longest;
  return {
    targetWidth: Math.max(1, Math.round(width * scale)),
    targetHeight: Math.max(1, Math.round(height * scale)),
    needsResize: true,
  };
}

function jpegQualityToFfmpegQv(quality: number): string {
  const clamped = Math.max(10, Math.min(100, Math.round(quality)));
  // Map 100 -> 2, 80 -> 5, 50 -> 12, 10 -> 28
  const qv = Math.max(2, Math.min(31, Math.round(2 + ((100 - clamped) / 90) * 26)));
  return String(qv);
}

async function encodeImageWithFfmpeg(params: {
  inputPath: string;
  outputPath: string;
  format: "png" | "jpeg" | "webp";
  targetWidth: number;
  targetHeight: number;
  needsResize: boolean;
  jpegQuality: number;
  webpQuality: number;
  timeoutMs: number;
  origSize: number;
  minSavingsRatio: number;
  minSavingsBytes: number;
  ext: string;
}): Promise<{ engine: string | null; unavailable: boolean }> {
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
    ext,
  } = params;

  const scaleFilter = needsResize
    ? `scale=${targetWidth}:${targetHeight}:flags=lanczos`
    : "";

  if (format === "png") {
    // Pass 1: 256-color palette quantization with transparency preservation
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
      outputPath,
    ];
    const pRes = await runSubprocess("ffmpeg", paletteArgs, timeoutMs);
    if (pRes.enoent) {
      return { engine: null, unavailable: true };
    }
    if (pRes.ok) {
      const outStat = await fs.stat(outputPath).catch(() => null);
      if (outStat && outStat.size > 0) {
        const outHdr = await readImageHeaderFromFile(outputPath);
        if (
          extMatchesImageHeader(ext, outHdr) &&
          passesAntiBloatGuard(origSize, outStat.size, minSavingsRatio, minSavingsBytes)
        ) {
          return { engine: "ffmpeg-png-palette", unavailable: false };
        }
      }
    }

    // Fallback: standard PNG compression (useful when palettegen fails or bloats true-color gradients)
    await fs.rm(outputPath, { force: true }).catch(() => {});
    const stdArgs = [
      "-y",
      "-v",
      "error",
      "-i",
      inputPath,
      ...(scaleFilter ? ["-vf", scaleFilter] : []),
      "-frames:v",
      "1",
      "-compression_level",
      "9",
      outputPath,
    ];
    const sRes = await runSubprocess("ffmpeg", stdArgs, timeoutMs);
    if (sRes.enoent) return { engine: null, unavailable: true };
    return { engine: sRes.ok ? "ffmpeg-png" : null, unavailable: false };
  }

  if (format === "jpeg") {
    const args = [
      "-y",
      "-v",
      "error",
      "-i",
      inputPath,
      ...(scaleFilter ? ["-vf", scaleFilter] : []),
      "-frames:v",
      "1",
      "-q:v",
      jpegQualityToFfmpegQv(jpegQuality),
      outputPath,
    ];
    const res = await runSubprocess("ffmpeg", args, timeoutMs);
    if (res.enoent) return { engine: null, unavailable: true };
    return { engine: res.ok ? "ffmpeg-jpeg" : null, unavailable: false };
  }

  // webp
  const args = [
    "-y",
    "-v",
    "error",
    "-i",
    inputPath,
    ...(scaleFilter ? ["-vf", scaleFilter] : []),
    "-frames:v",
    "1",
    "-c:v",
    "libwebp",
    "-quality",
    String(Math.max(10, Math.min(100, Math.round(webpQuality)))),
    "-compression_level",
    "6",
    outputPath,
  ];
  const res = await runSubprocess("ffmpeg", args, timeoutMs);
  if (res.enoent) return { engine: null, unavailable: true };
  return { engine: res.ok ? "ffmpeg-webp" : null, unavailable: false };
}

const PYTHON_PILLOW_SCRIPT = [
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
  "        sys.exit(2)",
].join("\n");

async function encodeImageWithPythonPillow(params: {
  inputPath: string;
  outputPath: string;
  format: "png" | "jpeg" | "webp";
  targetWidth: number;
  targetHeight: number;
  quality: number;
  timeoutMs: number;
  platform: NodeJS.Platform;
}): Promise<string | null> {
  const candidates =
    params.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  const args = [
    "-c",
    PYTHON_PILLOW_SCRIPT,
    params.inputPath,
    params.outputPath,
    params.format,
    String(params.targetWidth),
    String(params.targetHeight),
    String(Math.max(10, Math.min(100, Math.round(params.quality)))),
  ];
  for (const pyBin of candidates) {
    const res = await runSubprocess(pyBin, args, params.timeoutMs);
    if (res.ok) return `pillow-${params.format}`;
    if (!res.enoent) {
      // Python exists but Pillow is missing or failed — stop trying other python aliases
      return null;
    }
  }
  return null;
}

const WINDOWS_SYSTEM_DRAWING_PS = [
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
  "}",
].join("; ");

async function encodeImageWithOsNative(params: {
  inputPath: string;
  outputPath: string;
  format: "png" | "jpeg" | "webp";
  targetWidth: number;
  targetHeight: number;
  quality: number;
  timeoutMs: number;
  platform: NodeJS.Platform;
}): Promise<string | null> {
  if (params.format === "webp") return null;

  if (params.platform === "win32") {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || "";
    const psBin = sysRoot
      ? path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell.exe";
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
        AGY_MEDIA_Q: String(Math.max(10, Math.min(100, Math.round(params.quality)))),
      },
    );
    return res.ok ? `win-system-drawing-${params.format}` : null;
  }

  if (params.platform === "darwin") {
    const sipsArgs = [
      "-z",
      String(params.targetHeight),
      String(params.targetWidth),
      ...(params.format === "jpeg"
        ? ["-s", "formatOptions", String(Math.max(10, Math.min(100, Math.round(params.quality))))]
        : []),
      params.inputPath,
      "--out",
      params.outputPath,
    ];
    const res = await runSubprocess("/usr/bin/sips", sipsArgs, params.timeoutMs);
    return res.ok ? `macos-sips-${params.format}` : null;
  }

  return null;
}

async function encodeVideoWithFfmpeg(params: {
  inputPath: string;
  outputPath: string;
  ext: string;
  maxEdge: number;
  fps: number;
  crf: number;
  audioBitrateKbps: number;
  timeoutMs: number;
}): Promise<string | null> {
  const safeFps = Number.isFinite(params.fps) && params.fps > 0 ? params.fps : DEFAULT_VIDEO_FPS;
  const safeCrf =
    Number.isFinite(params.crf) && params.crf >= 0 && params.crf <= 51
      ? Math.round(params.crf)
      : DEFAULT_VIDEO_CRF;
  const safeEdge = Math.max(64, Math.round(params.maxEdge));
  const vf = `fps=${safeFps},scale='min(${safeEdge},iw)':'min(${safeEdge},ih)':force_original_aspect_ratio=decrease,scale='max(2,trunc(iw/2)*2)':'max(2,trunc(ih/2)*2)'`;
  const isWebm = params.ext === ".webm";
  const videoCodecArgs = isWebm
    ? ["-c:v", "libvpx-vp9", "-crf", String(safeCrf), "-b:v", "0", "-deadline", "realtime", "-cpu-used", "6", "-pix_fmt", "yuv420p"]
    : [
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        String(safeCrf),
        "-pix_fmt",
        "yuv420p",
        ...(params.ext === ".mp4" || params.ext === ".mov" ? ["-movflags", "+faststart"] : []),
      ];
  const audioCodecArgs = isWebm
    ? ["-c:a", "libopus", "-ac", "1", "-b:a", `${params.audioBitrateKbps}k`]
    : ["-c:a", "aac", "-ac", "1", "-b:a", `${params.audioBitrateKbps}k`];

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
    params.outputPath,
  ];
  const res = await runSubprocess("ffmpeg", args, params.timeoutMs);
  return res.ok ? (isWebm ? "ffmpeg-vp9" : "ffmpeg-h264") : null;
}

async function encodeAudioWithFfmpeg(params: {
  inputPath: string;
  outputPath: string;
  ext: string;
  audioBitrateKbps: number;
  timeoutMs: number;
}): Promise<string | null> {
  const bitrate = `${Math.max(12, Math.min(256, Math.round(params.audioBitrateKbps)))}k`;
  const baseArgs = ["-y", "-v", "error", "-i", params.inputPath, "-vn", "-ac", "1", "-ar", "16000"];

  if (params.ext === ".mp3") {
    const res = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "libmp3lame", "-b:a", bitrate, params.outputPath],
      params.timeoutMs,
    );
    return res.ok ? "ffmpeg-mp3" : null;
  }
  if (params.ext === ".m4a") {
    const res = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "aac", "-b:a", bitrate, "-movflags", "+faststart", params.outputPath],
      params.timeoutMs,
    );
    return res.ok ? "ffmpeg-aac" : null;
  }
  if (params.ext === ".ogg") {
    const opusRes = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "libopus", "-b:a", bitrate, params.outputPath],
      params.timeoutMs,
    );
    if (opusRes.ok) return "ffmpeg-opus";
    if (opusRes.enoent) return null;
    await fs.rm(params.outputPath, { force: true }).catch(() => {});
    const vorbisRes = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "libvorbis", "-b:a", bitrate, params.outputPath],
      params.timeoutMs,
    );
    return vorbisRes.ok ? "ffmpeg-vorbis" : null;
  }
  if (params.ext === ".wav") {
    const res = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "pcm_s16le", params.outputPath],
      params.timeoutMs,
    );
    return res.ok ? "ffmpeg-wav-16k" : null;
  }
  if (params.ext === ".flac") {
    const res = await runSubprocess(
      "ffmpeg",
      [...baseArgs, "-c:a", "flac", "-compression_level", "8", params.outputPath],
      params.timeoutMs,
    );
    return res.ok ? "ffmpeg-flac-16k" : null;
  }
  return null;
}

export function formatMediaByteSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0;
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

function makeSkipped(
  filePath: string,
  kind: UploadedMediaKind | null,
  originalBytes: number,
  reason: string,
  extra?: Partial<MediaCompressResult>,
): MediaCompressResult {
  return {
    filePath,
    kind,
    status: "skipped",
    originalBytes,
    optimizedBytes: originalBytes,
    savedBytes: 0,
    savedPct: 0,
    reason,
    ...extra,
  };
}

/**
 * Compresses an uploaded image, video, or audio file IN-PLACE while preserving
 * its exact extension & magic bytes and enforcing anti-bloat & size/dimension safety limits.
 */
export async function compressUploadedMediaInPlace(
  filePath: string,
  opts: MediaCompressOptions = {},
): Promise<MediaCompressResult> {
  const kind = classifyUploadedMediaFile(filePath);
  let st: fsSync.Stats;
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
      reason: err instanceof Error ? err.message : String(err),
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
  const maxEdge =
    opts.maxEdge !== undefined && Number.isFinite(opts.maxEdge) && opts.maxEdge >= 64
      ? Math.round(opts.maxEdge)
      : DEFAULT_MAX_EDGE;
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
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const platform = opts.platform ?? process.platform;

  const tmpOutPath = path.join(
    os.tmpdir(),
    `agy-media-${process.pid}-${crypto.randomBytes(6).toString("hex")}${ext}`,
  );

  try {
    if (kind === "image") {
      const hdr = await readImageHeaderFromFile(filePath);
      if (!extMatchesImageHeader(ext, hdr) || !hdr) {
        return makeSkipped(filePath, "image", origSize, "header-mismatch");
      }
      if (
        hdr.width > MAX_IMAGE_DIMENSION ||
        hdr.height > MAX_IMAGE_DIMENSION ||
        hdr.width * hdr.height > MAX_IMAGE_PIXELS
      ) {
        return makeSkipped(filePath, "image", origSize, "dimensions-exceeded", {
          width: hdr.width,
          height: hdr.height,
        });
      }

      const { targetWidth, targetHeight, needsResize } = computeTargetDimensions(
        hdr.width,
        hdr.height,
        maxEdge,
      );

      if (!needsResize && origSize < minImageBytes) {
        return makeSkipped(filePath, "image", origSize, "below-threshold", {
          width: hdr.width,
          height: hdr.height,
          targetWidth,
          targetHeight,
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
          reason: needsResize ? "would-resize-and-compress" : "would-compress",
        };
      }

      const imgFormat = hdr.format as "png" | "jpeg" | "webp";
      const quality = imgFormat === "webp" ? webpQuality : jpegQuality;
      let engineUsed: string | null = null;

      if (opts.engines?.encodeImage) {
        engineUsed = await opts.engines.encodeImage({
          inputPath: filePath,
          outputPath: tmpOutPath,
          format: imgFormat,
          width: hdr.width,
          height: hdr.height,
          targetWidth,
          targetHeight,
          quality,
          timeoutMs,
        });
      } else {
        // 1. ffmpeg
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
          ext,
        });
        engineUsed = ffRes.engine;

        // 2. python / python3 + Pillow
        if (!engineUsed) {
          await fs.rm(tmpOutPath, { force: true }).catch(() => {});
          engineUsed = await encodeImageWithPythonPillow({
            inputPath: filePath,
            outputPath: tmpOutPath,
            format: imgFormat,
            targetWidth,
            targetHeight,
            quality,
            timeoutMs,
            platform,
          });
        }

        // 3. OS-native zero-dep fallback (Windows System.Drawing / macOS sips)
        if (!engineUsed) {
          await fs.rm(tmpOutPath, { force: true }).catch(() => {});
          engineUsed = await encodeImageWithOsNative({
            inputPath: filePath,
            outputPath: tmpOutPath,
            format: imgFormat,
            targetWidth,
            targetHeight,
            quality,
            timeoutMs,
            platform,
          });
        }
      }

      if (!engineUsed) {
        return makeSkipped(filePath, "image", origSize, "no-encoder-available", {
          width: hdr.width,
          height: hdr.height,
          targetWidth,
          targetHeight,
        });
      }

      const outStat = await fs.stat(tmpOutPath).catch(() => null);
      if (!outStat || !outStat.isFile() || outStat.size <= 0) {
        return makeSkipped(filePath, "image", origSize, "empty-output", {
          engine: engineUsed,
          width: hdr.width,
          height: hdr.height,
        });
      }

      const outHdr = await readImageHeaderFromFile(tmpOutPath);
      if (!extMatchesImageHeader(ext, outHdr)) {
        return makeSkipped(filePath, "image", origSize, "invalid-output-header", {
          engine: engineUsed,
          width: hdr.width,
          height: hdr.height,
        });
      }

      if (!passesAntiBloatGuard(origSize, outStat.size, minSavingsRatio, minSavingsBytes)) {
        return makeSkipped(filePath, "image", origSize, "anti-bloat", {
          engine: engineUsed,
          width: hdr.width,
          height: hdr.height,
          targetWidth: outHdr?.width ?? targetWidth,
          targetHeight: outHdr?.height ?? targetHeight,
        });
      }

      await replaceFileInPlaceSafe(filePath, tmpOutPath);
      const savedBytes = origSize - outStat.size;
      return {
        filePath,
        kind: "image",
        status: "compressed",
        originalBytes: origSize,
        optimizedBytes: outStat.size,
        savedBytes,
        savedPct: Number(((savedBytes / origSize) * 100).toFixed(1)),
        engine: engineUsed,
        width: hdr.width,
        height: hdr.height,
        targetWidth: outHdr?.width ?? targetWidth,
        targetHeight: outHdr?.height ?? targetHeight,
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
          reason: "would-compress-video",
        };
      }

      const engineUsed = opts.engines?.encodeVideo
        ? await opts.engines.encodeVideo({
            inputPath: filePath,
            outputPath: tmpOutPath,
            ext,
            maxEdge,
            fps,
            crf,
            audioBitrateKbps,
            timeoutMs,
          })
        : await encodeVideoWithFfmpeg({
            inputPath: filePath,
            outputPath: tmpOutPath,
            ext,
            maxEdge,
            fps,
            crf,
            audioBitrateKbps,
            timeoutMs,
          });

      if (!engineUsed) {
        return makeSkipped(filePath, "video", origSize, "no-encoder-available");
      }

      const outStat = await fs.stat(tmpOutPath).catch(() => null);
      if (!outStat || !outStat.isFile() || outStat.size <= 0) {
        return makeSkipped(filePath, "video", origSize, "empty-output", {
          engine: engineUsed,
        });
      }
      const head = await readHeadBytes(tmpOutPath, 16);
      if (!extMatchesContainerHeader(ext, head)) {
        return makeSkipped(filePath, "video", origSize, "invalid-output-header", {
          engine: engineUsed,
        });
      }
      if (!passesAntiBloatGuard(origSize, outStat.size, minSavingsRatio, minSavingsBytes)) {
        return makeSkipped(filePath, "video", origSize, "anti-bloat", {
          engine: engineUsed,
        });
      }

      await replaceFileInPlaceSafe(filePath, tmpOutPath);
      const savedBytes = origSize - outStat.size;
      return {
        filePath,
        kind: "video",
        status: "compressed",
        originalBytes: origSize,
        optimizedBytes: outStat.size,
        savedBytes,
        savedPct: Number(((savedBytes / origSize) * 100).toFixed(1)),
        engine: engineUsed,
      };
    }

    // audio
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
        reason: "would-compress-audio",
      };
    }

    const engineUsed = opts.engines?.encodeAudio
      ? await opts.engines.encodeAudio({
          inputPath: filePath,
          outputPath: tmpOutPath,
          ext,
          audioBitrateKbps,
          timeoutMs,
        })
      : await encodeAudioWithFfmpeg({
          inputPath: filePath,
          outputPath: tmpOutPath,
          ext,
          audioBitrateKbps,
          timeoutMs,
        });

    if (!engineUsed) {
      return makeSkipped(filePath, "audio", origSize, "no-encoder-available");
    }

    const outStat = await fs.stat(tmpOutPath).catch(() => null);
    if (!outStat || !outStat.isFile() || outStat.size <= 0) {
      return makeSkipped(filePath, "audio", origSize, "empty-output", {
        engine: engineUsed,
      });
    }
    const head = await readHeadBytes(tmpOutPath, 16);
    if (!extMatchesContainerHeader(ext, head)) {
      return makeSkipped(filePath, "audio", origSize, "invalid-output-header", {
        engine: engineUsed,
      });
    }
    if (!passesAntiBloatGuard(origSize, outStat.size, minSavingsRatio, minSavingsBytes)) {
      return makeSkipped(filePath, "audio", origSize, "anti-bloat", {
        engine: engineUsed,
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
      savedPct: Number(((savedBytes / origSize) * 100).toFixed(1)),
      engine: engineUsed,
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
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await fs.rm(tmpOutPath, { force: true }).catch(() => {});
  }
}
