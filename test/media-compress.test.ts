import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import { runAgyFastCli } from "../src/cli-runner.js";
import {
  evaluateMediaCompressHook,
  isCompactInvocation,
  resolveUploadTarget,
} from "../src/pre-invocation-media.js";
import {
  classifyUploadedMediaFile,
  compressUploadedMediaInPlace,
  extMatchesImageHeader,
  inspectRasterImageHeader,
  isMediaCompressEnabled,
  replaceFileInPlaceSafe,
} from "../src/utils/media-compress.js";

const PRE_INVOCATION_SCRIPT = path.resolve(
  process.cwd(),
  "dist",
  "pre-invocation-media.mjs",
);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Generates a valid uncompressed/deflate RGB PNG with deterministic pseudo-random
 * screenshot-like bands and texture so real encoders shrink it substantially.
 */
function buildSyntheticPng(width: number, height: number, noisy = true): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter type None
    for (let x = 0; x < width; x++) {
      const pxOff = rowOff + 1 + x * 3;
      if (noisy) {
        // Deterministic PRNG mixed with smooth bands -> high initial PNG size, compresses well when downscaled/quantized
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const band = ((x >> 5) + (y >> 5)) & 7;
        raw[pxOff] = ((band * 32 + (seed & 0x3f)) & 0xff);
        raw[pxOff + 1] = (((y * 255) / Math.max(1, height) + ((seed >>> 8) & 0x1f)) & 0xff);
        raw[pxOff + 2] = (((x * 255) / Math.max(1, width) + ((seed >>> 16) & 0x1f)) & 0xff);
      } else {
        raw[pxOff] = (x * 7) & 0xff;
        raw[pxOff + 1] = (y * 11) & 0xff;
        raw[pxOff + 2] = 128;
      }
    }
  }

  // Use low compression level (level 1) so fixture mimics typical fast OS screenshot PNGs
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildSyntheticJpegHeader(
  width: number,
  height: number,
  sofMarker: 0xc0 | 0xc2 = 0xc0,
): Buffer {
  // SOI + APP0 (16 bytes) + SOF0/SOF2 + EOI
  const app0Payload = Buffer.alloc(14, 0x41);
  const app0 = Buffer.alloc(4 + app0Payload.length);
  app0[0] = 0xff;
  app0[1] = 0xe0;
  app0.writeUInt16BE(app0Payload.length + 2, 2);
  app0Payload.copy(app0, 4);

  const sof = Buffer.alloc(11);
  sof[0] = 0xff;
  sof[1] = sofMarker;
  sof.writeUInt16BE(9, 2);
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3; // components
  sof[10] = 1;

  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

function buildSyntheticWebpVp8(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

function buildSyntheticWebpVp8L(width: number, height: number): Buffer {
  const buf = Buffer.alloc(25);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(17, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

function buildSyntheticWebpVp8X(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function buildSyntheticGifHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(10);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function buildSyntheticBmpHeader(width: number, height: number, topDown = false): Buffer {
  const buf = Buffer.alloc(26);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(topDown ? -height : height, 22);
  return buf;
}

describe("media-compress utilities & PreInvocation hook", () => {
  let tmpRoot: string;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-media-test-"));
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("classifies uploaded media extensions accurately", () => {
    assert.equal(classifyUploadedMediaFile("shot.png"), "image");
    assert.equal(classifyUploadedMediaFile("PHOTO.JPEG"), "image");
    assert.equal(classifyUploadedMediaFile("pic.jpg"), "image");
    assert.equal(classifyUploadedMediaFile("banner.webp"), "image");
    assert.equal(classifyUploadedMediaFile("screen.mp4"), "video");
    assert.equal(classifyUploadedMediaFile("demo.MOV"), "video");
    assert.equal(classifyUploadedMediaFile("clip.webm"), "video");
    assert.equal(classifyUploadedMediaFile("rec.mkv"), "video");
    assert.equal(classifyUploadedMediaFile("voice.wav"), "audio");
    assert.equal(classifyUploadedMediaFile("note.mp3"), "audio");
    assert.equal(classifyUploadedMediaFile("memo.m4a"), "audio");
    assert.equal(classifyUploadedMediaFile("audio.ogg"), "audio");
    assert.equal(classifyUploadedMediaFile("lossless.flac"), "audio");
    assert.equal(classifyUploadedMediaFile("notes.txt"), null);
    assert.equal(classifyUploadedMediaFile("vector.svg"), null);
    assert.equal(classifyUploadedMediaFile("noext"), null);
  });

  it("parses PNG, JPEG (SOF0/SOF2), WebP (VP8/VP8L/VP8X), GIF, and BMP headers and rejects mismatches", () => {
    const pngBuf = buildSyntheticPng(1920, 1080, false);
    const pngHdr = inspectRasterImageHeader(pngBuf);
    assert.deepEqual(pngHdr, { format: "png", width: 1920, height: 1080 });
    assert.equal(extMatchesImageHeader(".png", pngHdr), true);
    assert.equal(extMatchesImageHeader("png", pngHdr), true);
    assert.equal(extMatchesImageHeader(".jpg", pngHdr), false);
    assert.equal(extMatchesImageHeader(".webp", pngHdr), false);

    const jpgSof0 = inspectRasterImageHeader(buildSyntheticJpegHeader(2560, 1440, 0xc0));
    assert.deepEqual(jpgSof0, { format: "jpeg", width: 2560, height: 1440 });
    assert.equal(extMatchesImageHeader(".jpg", jpgSof0), true);
    assert.equal(extMatchesImageHeader(".jpeg", jpgSof0), true);
    assert.equal(extMatchesImageHeader(".png", jpgSof0), false);

    const jpgSof2 = inspectRasterImageHeader(buildSyntheticJpegHeader(1600, 900, 0xc2));
    assert.deepEqual(jpgSof2, { format: "jpeg", width: 1600, height: 900 });

    const vp8 = inspectRasterImageHeader(buildSyntheticWebpVp8(1400, 900));
    assert.deepEqual(vp8, { format: "webp", width: 1400, height: 900 });
    assert.equal(extMatchesImageHeader(".webp", vp8), true);

    const vp8l = inspectRasterImageHeader(buildSyntheticWebpVp8L(800, 600));
    assert.deepEqual(vp8l, { format: "webp", width: 800, height: 600 });

    const vp8x = inspectRasterImageHeader(buildSyntheticWebpVp8X(3840, 2160));
    assert.deepEqual(vp8x, { format: "webp", width: 3840, height: 2160 });

    const gif = inspectRasterImageHeader(buildSyntheticGifHeader(320, 240));
    assert.deepEqual(gif, { format: "gif", width: 320, height: 240 });
    assert.equal(extMatchesImageHeader(".gif", gif), true);

    const bmp = inspectRasterImageHeader(buildSyntheticBmpHeader(640, 480, true));
    assert.deepEqual(bmp, { format: "bmp", width: 640, height: 480 });
    assert.equal(extMatchesImageHeader(".bmp", bmp), true);

    assert.equal(inspectRasterImageHeader(Buffer.from("not an image")), null);
    assert.equal(inspectRasterImageHeader(Buffer.alloc(4)), null);
    assert.equal(extMatchesImageHeader(".png", null), false);
  });

  it("refuses to touch mismatched extension vs magic bytes", async () => {
    const fakeJpgPath = path.join(tmpRoot, "mismatched.jpg");
    const pngBytes = buildSyntheticPng(1600, 900, false);
    await fs.writeFile(fakeJpgPath, pngBytes);

    const res = await compressUploadedMediaInPlace(fakeJpgPath);
    assert.equal(res.status, "skipped");
    assert.equal(res.reason, "header-mismatch");
    const afterBytes = await fs.readFile(fakeJpgPath);
    assert.ok(afterBytes.equals(pngBytes), "mismatched file must remain byte-identical");
  });

  it("respects AGY_FAST_MEDIA_COMPRESS env kill-switch and config.json mediaCompress: false", async () => {
    const cacheDir = path.join(tmpRoot, "cfg-cache");
    await fs.mkdir(cacheDir, { recursive: true });
    const baseEnv: NodeJS.ProcessEnv = { AGY_FAST_CACHE_DIR: cacheDir };

    assert.equal(isMediaCompressEnabled(baseEnv), true);
    for (const offVal of ["0", "off", "false", "no", "FALSE"]) {
      assert.equal(
        isMediaCompressEnabled({ ...baseEnv, AGY_FAST_MEDIA_COMPRESS: offVal }),
        false,
      );
    }

    await fs.writeFile(
      path.join(cacheDir, "config.json"),
      JSON.stringify({ mediaCompress: false }),
      "utf8",
    );
    assert.equal(isMediaCompressEnabled(baseEnv), false);
    // Explicit env override re-enables
    assert.equal(
      isMediaCompressEnabled({ ...baseEnv, AGY_FAST_MEDIA_COMPRESS: "1" }),
      true,
    );
  });

  it("enforces anti-bloat guard and rejects invalid output magic bytes without corrupting source", async () => {
    const srcPath = path.join(tmpRoot, "antibloat.png");
    const origBytes = buildSyntheticPng(1600, 900, true);
    await fs.writeFile(srcPath, origBytes);
    assert.ok(origBytes.length > 50_000, `expected >50KB fixture, got ${origBytes.length}`);

    // 1. Output that is only 5% smaller (< 10% threshold) must be rejected
    const tinySavingRes = await compressUploadedMediaInPlace(srcPath, {
      engines: {
        encodeImage: async ({ outputPath }) => {
          const validPng = buildSyntheticPng(1280, 720, false);
          // Pad trailing comment/chunk so output is 95% of origBytes while still having valid PNG header
          const padded = Buffer.concat([
            validPng,
            Buffer.alloc(Math.max(0, Math.floor(origBytes.length * 0.95) - validPng.length)),
          ]);
          await fs.writeFile(outputPath, padded);
          return "mock-bloat";
        },
      },
    });
    assert.equal(tinySavingRes.status, "skipped");
    assert.equal(tinySavingRes.reason, "anti-bloat");
    assert.ok((await fs.readFile(srcPath)).equals(origBytes));

    // 2. Output saving >= 10% but < 4096 bytes must also be rejected
    const smallSrcPath = path.join(tmpRoot, "small-saving.png");
    const smallOrig = buildSyntheticPng(1400, 10, false); // >1280px wide, small byte size
    await fs.writeFile(smallSrcPath, smallOrig);
    const below4kRes = await compressUploadedMediaInPlace(smallSrcPath, {
      engines: {
        encodeImage: async ({ outputPath }) => {
          const out = buildSyntheticPng(1280, 9, false);
          await fs.writeFile(outputPath, out);
          return "mock-small-saving";
        },
      },
    });
    assert.equal(below4kRes.status, "skipped");
    assert.equal(below4kRes.reason, "anti-bloat");
    assert.ok((await fs.readFile(smallSrcPath)).equals(smallOrig));

    // 3. Output with wrong magic bytes must be rejected
    const badMagicRes = await compressUploadedMediaInPlace(srcPath, {
      engines: {
        encodeImage: async ({ outputPath }) => {
          await fs.writeFile(outputPath, buildSyntheticJpegHeader(1280, 720));
          return "mock-wrong-magic";
        },
      },
    });
    assert.equal(badMagicRes.status, "skipped");
    assert.equal(badMagicRes.reason, "invalid-output-header");
    assert.ok((await fs.readFile(srcPath)).equals(origBytes));
  });

  it("swaps files safely in-place across directories via replaceFileInPlaceSafe", async () => {
    const targetPath = path.join(tmpRoot, "swap-target.png");
    const otherDir = path.join(tmpRoot, "other-tmp");
    await fs.mkdir(otherDir, { recursive: true });
    const tmpPath = path.join(otherDir, "candidate.png");

    await fs.writeFile(targetPath, Buffer.from("old-bytes"));
    await fs.writeFile(tmpPath, Buffer.from("new-compressed-bytes"));

    await replaceFileInPlaceSafe(targetPath, tmpPath);
    assert.equal(await fs.readFile(targetPath, "utf8"), "new-compressed-bytes");
    await assert.rejects(fs.stat(tmpPath));
  });

  it("skips /compact commands, disabled kill-switch, stale >15min dir (<1ms fast-path), and stale >15min files", async () => {
    const cacheDir = path.join(tmpRoot, "hook-fastpath-cache");
    const env: NodeJS.ProcessEnv = { AGY_FAST_CACHE_DIR: cacheDir };

    // 1. /compact command detection & skip (including real Antigravity lastUserInput field - MC-1)
    assert.equal(isCompactInvocation({ prompt: "/compact" }), true);
    assert.equal(isCompactInvocation({ prompt: "  /compact keep decisions" }), true);
    assert.equal(isCompactInvocation({ lastUserInput: "/compact" }), true);
    assert.equal(isCompactInvocation({ last_user_input: "  /compact focus" }), true);
    assert.equal(isCompactInvocation({ slashCommand: "compact" }), true);
    assert.equal(isCompactInvocation({ prompt: "please check compact mode" }), false);

    const compactRes = await evaluateMediaCompressHook(
      { lastUserInput: "/compact", conversationId: "conv-compact" },
      { env },
    );
    assert.deepEqual(compactRes.response, {});
    assert.equal(compactRes.skippedReason, "compact-command");

    // 1b. MC-2: Follow-up tool-loop invocations (invocationNum > 0) skip immediately with 0 disk I/O
    const followUpRes = await evaluateMediaCompressHook(
      { invocationNum: 2, conversationId: "conv-followup" },
      { env },
    );
    assert.deepEqual(followUpRes.response, {});
    assert.equal(followUpRes.skippedReason, "followup-invocation");

    // 1c. MC-3: Empty fresh .user_uploaded/ dir skips without writing an empty state JSON
    const emptyConvId = "conv-empty-upload";
    const emptyConvDir = path.join(tmpRoot, "brain", emptyConvId);
    await fs.mkdir(path.join(emptyConvDir, ".user_uploaded"), { recursive: true });
    const emptyDirRes = await evaluateMediaCompressHook(
      { artifactDirectoryPath: emptyConvDir, conversationId: emptyConvId, invocationNum: 0 },
      { env },
    );
    assert.deepEqual(emptyDirRes.response, {});
    assert.equal(emptyDirRes.skippedReason, "upload-dir-empty");
    await assert.rejects(fs.stat(path.join(cacheDir, "media-state", `${emptyConvId}.json`)));

    // 2. Kill-switch AGY_FAST_MEDIA_COMPRESS=0
    const disabledRes = await evaluateMediaCompressHook(
      { prompt: "look at this screenshot", conversationId: "conv-disabled" },
      { env: { ...env, AGY_FAST_MEDIA_COMPRESS: "0" } },
    );
    assert.deepEqual(disabledRes.response, {});
    assert.equal(disabledRes.skippedReason, "disabled");

    // 3. Stale upload dir (>15 min old mtime) hits <1ms fast-path
    const staleConvDir = path.join(tmpRoot, "brain", "conv-stale-dir");
    const staleUploadDir = path.join(staleConvDir, ".user_uploaded");
    await fs.mkdir(staleUploadDir, { recursive: true });
    const nowMs = Date.now();
    const twentyMinAgo = new Date(nowMs - 20 * 60 * 1000);
    await fs.utimes(staleUploadDir, twentyMinAgo, twentyMinAgo);

    const t0 = performance.now();
    const staleDirRes = await evaluateMediaCompressHook(
      { artifactDirectoryPath: staleConvDir, conversationId: "conv-stale-dir" },
      { env, nowMs },
    );
    const elapsedMs = performance.now() - t0;
    assert.deepEqual(staleDirRes.response, {});
    assert.equal(staleDirRes.skippedReason, "upload-dir-stale");
    assert.equal(staleDirRes.checked, 0);
    assert.ok(elapsedMs < 50, `expected sub-millisecond fast-path, took ${elapsedMs.toFixed(2)}ms`);

    // 4. Fresh upload dir containing an older (>15 min) attachment must NEVER touch the old file (Prompt Cache protection)
    const mixedConvDir = path.join(tmpRoot, "brain", "conv-mixed");
    const mixedUploadDir = path.join(mixedConvDir, ".user_uploaded");
    await fs.mkdir(mixedUploadDir, { recursive: true });
    const oldShotPath = path.join(mixedUploadDir, "old-attachment.png");
    const oldPng = buildSyntheticPng(2000, 1200, true);
    await fs.writeFile(oldShotPath, oldPng);
    await fs.utimes(oldShotPath, twentyMinAgo, twentyMinAgo);
    // Keep uploadDir mtime fresh (now)
    await fs.utimes(mixedUploadDir, new Date(nowMs), new Date(nowMs));

    const mixedRes = await evaluateMediaCompressHook(
      { artifactDirectoryPath: mixedConvDir, conversationId: "conv-mixed" },
      { env, nowMs },
    );
    assert.deepEqual(mixedRes.response, {});
    assert.equal(mixedRes.checked, 0);
    assert.equal(mixedRes.compressed, 0);
    assert.ok(
      (await fs.readFile(oldShotPath)).equals(oldPng),
      "old (>15m) attachment must never be modified",
    );

    // 5. resolveUploadTarget works via transcriptPath and ANTIGRAVITY_EXECUTABLE_DATA_DIR
    const fromTranscript = resolveUploadTarget({
      transcriptPath: path.join(
        tmpRoot,
        "brain",
        "conv-tr",
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ),
    });
    assert.equal(fromTranscript?.convId, "conv-tr");
    assert.equal(
      fromTranscript?.uploadDir,
      path.join(tmpRoot, "brain", "conv-tr", ".user_uploaded"),
    );

    const fromEnvAppData = resolveUploadTarget(
      { conversationId: "conv-env" },
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: tmpRoot },
    );
    assert.equal(
      fromEnvAppData?.uploadDir,
      path.join(tmpRoot, "brain", "conv-env", ".user_uploaded"),
    );
  });

  it("compresses a real large synthetic PNG in-place via evaluateMediaCompressHook and is idempotent on second run", async () => {
    const cacheDir = path.join(tmpRoot, "real-hook-cache");
    const env: NodeJS.ProcessEnv = { AGY_FAST_CACHE_DIR: cacheDir };
    const convId = "conv-real-png";
    const convDir = path.join(tmpRoot, "brain", convId);
    const uploadDir = path.join(convDir, ".user_uploaded");
    await fs.mkdir(uploadDir, { recursive: true });

    const shotPath = path.join(uploadDir, "screenshot.png");
    const largePng = buildSyntheticPng(2100, 1300, true);
    await fs.writeFile(shotPath, largePng);
    assert.ok(
      largePng.length > 200 * 1024,
      `expected synthetic PNG > 200KB, got ${largePng.length} bytes`,
    );

    const first = await evaluateMediaCompressHook(
      { artifactDirectoryPath: convDir, conversationId: convId, prompt: "Inspect UI bug" },
      { env },
    );
    assert.deepEqual(first.response, {});
    assert.equal(first.checked, 1);
    assert.equal(first.compressed, 1, `expected compression, got: ${JSON.stringify(first.results)}`);
    assert.equal(first.results[0]?.status, "compressed");

    const compressedBuf = await fs.readFile(shotPath);
    assert.ok(
      compressedBuf.length < largePng.length * 0.9 &&
        largePng.length - compressedBuf.length >= 4096,
      `expected >=10% & >=4KB reduction: ${largePng.length} -> ${compressedBuf.length}`,
    );
    const compressedHdr = inspectRasterImageHeader(compressedBuf);
    assert.ok(compressedHdr, "compressed file must have valid PNG header");
    assert.equal(compressedHdr.format, "png");
    assert.ok(compressedHdr.width <= 1280, `expected width <= 1280, got ${compressedHdr.width}`);
    assert.ok(compressedHdr.height <= 1280, `expected height <= 1280, got ${compressedHdr.height}`);

    // Second run on unchanged dir must hit dir-unchanged fast-path idempotently
    const second = await evaluateMediaCompressHook(
      { artifactDirectoryPath: convDir, conversationId: convId, prompt: "follow up" },
      { env },
    );
    assert.deepEqual(second.response, {});
    assert.equal(second.skippedReason, "dir-unchanged");
    assert.equal(second.checked, 0);
    assert.equal(second.compressed, 0);
  });

  it("runs bundled dist/pre-invocation-media.mjs silently returning {} and compressing fresh upload", async () => {
    const cacheDir = path.join(tmpRoot, "dist-hook-cache");
    const convId = "conv-dist-subproc";
    const convDir = path.join(tmpRoot, "brain", convId);
    const uploadDir = path.join(convDir, ".user_uploaded");
    await fs.mkdir(uploadDir, { recursive: true });

    const shotPath = path.join(uploadDir, "capture.png");
    const largePng = buildSyntheticPng(2000, 1200, true);
    await fs.writeFile(shotPath, largePng);

    const res = spawnSync(process.execPath, [PRE_INVOCATION_SCRIPT], {
      input: JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: convId,
        artifactDirectoryPath: convDir,
        prompt: "Review attached screenshot",
      }),
      env: { ...process.env, AGY_FAST_CACHE_DIR: cacheDir },
      encoding: "utf8",
      windowsHide: true,
      timeout: 25_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "{}");

    const afterBuf = await fs.readFile(shotPath);
    assert.ok(afterBuf.length < largePng.length * 0.9);
    const hdr = inspectRasterImageHeader(afterBuf);
    assert.equal(hdr?.format, "png");
    assert.ok((hdr?.width ?? 9999) <= 1280);
  });

  it("supports CLI --cli media with --dry-run, --max-edge, and --help", async () => {
    const mediaDir = path.join(tmpRoot, "cli-media");
    await fs.mkdir(mediaDir, { recursive: true });
    const imgPath = path.join(mediaDir, "screen.png");
    const largePng = buildSyntheticPng(1800, 1000, true);
    await fs.writeFile(imgPath, largePng);

    const runCli = async (argv: string[]) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let out = "";
      let err = "";
      stdout.on("data", (d) => (out += d.toString("utf8")));
      stderr.on("data", (d) => (err += d.toString("utf8")));
      const code = await runAgyFastCli(argv, { stdout, stderr, cwd: mediaDir });
      return { code, out, err };
    };

    // 1. --help includes media
    const helpRes = await runCli(["media", "--help"]);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.out, /\bmedia\b/);

    // 2. missing paths fails with exit 1
    const noArgsRes = await runCli(["media"]);
    assert.equal(noArgsRes.code, 1);
    assert.match(noArgsRes.err, /requires one or more file paths/);

    // 3. --dry-run does not modify file
    const dryRes = await runCli(["media", "screen.png", "--max-edge", "800", "--dry-run"]);
    assert.equal(dryRes.code, 0, dryRes.err);
    assert.match(dryRes.out, /dry-run/);
    assert.ok((await fs.readFile(imgPath)).equals(largePng));

    // 4. real compression with --max-edge 800
    const compRes = await runCli(["media", "screen.png", "--max-edge", "800"]);
    assert.equal(compRes.code, 0, compRes.err);
    assert.match(compRes.out, /screen\.png: .+ -> .+ \(-\d+\.\d+%/);

    const compressedBuf = await fs.readFile(imgPath);
    assert.ok(compressedBuf.length < largePng.length * 0.9);
    const hdr = inspectRasterImageHeader(compressedBuf);
    assert.equal(hdr?.format, "png");
    assert.ok((hdr?.width ?? 9999) <= 800, `expected width <= 800, got ${hdr?.width}`);
  });

  it("wires agy-fast-media-compress PreInvocation hook in hooks.json and pins node path across all hooks during install", async () => {
    const repoHooksPath = path.resolve(process.cwd(), "hooks.json");
    const repoHooks = JSON.parse(await fs.readFile(repoHooksPath, "utf8")) as {
      "agy-fast-snapshot": { SessionStart: Array<{ type: string; command: string; timeout: number }> };
      "agy-fast-media-compress": { PreInvocation: Array<{ type: string; command: string; timeout: number }> };
    };
    const mediaHook = repoHooks["agy-fast-media-compress"]?.PreInvocation?.[0];
    assert.ok(mediaHook, "hooks.json must define agy-fast-media-compress.PreInvocation");
    assert.equal(mediaHook.type, "command");
    assert.equal(mediaHook.timeout, 30);
    assert.match(mediaHook.command, /pre-invocation-media\.mjs/);

    // Verify installer copies dist/pre-invocation-media.mjs and pins node path on BOTH hooks
    const instHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-media-inst-"));
    try {
      const installScript = path.resolve(process.cwd(), "scripts", "install.mjs");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: instHome,
        USERPROFILE: instHome,
        AGY_FAST_AUTO_UPDATE: "off",
        AGY_FAST_CACHE_DIR: path.join(instHome, ".gemini", "cache", "agy-fast"),
      };
      delete env.GEMINI_HOME;
      delete env.AGY_FAST_NODE_PATH;

      const installRes = spawnSync(
        process.execPath,
        [installScript, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8", windowsHide: true },
      );
      assert.equal(installRes.status, 0, installRes.stderr);

      const pluginDir = path.join(instHome, ".gemini", "config", "plugins", "agy-fast");
      const copiedMediaHook = await fs.stat(
        path.join(pluginDir, "dist", "pre-invocation-media.mjs"),
      );
      assert.ok(copiedMediaHook.isFile());

      const installedHooks = JSON.parse(
        await fs.readFile(path.join(pluginDir, "hooks.json"), "utf8"),
      ) as typeof repoHooks;
      const pinnedSessionCmd = installedHooks["agy-fast-snapshot"].SessionStart[0]!.command;
      const pinnedMediaCmd = installedHooks["agy-fast-media-compress"].PreInvocation[0]!.command;
      assert.equal(pinnedSessionCmd.startsWith("node "), false);
      assert.equal(pinnedMediaCmd.startsWith("node "), false);

      // Run installed PreInvocation hook command end-to-end via shell loader and confirm silent {} output
      const hookRun = spawnSync(pinnedMediaCmd, {
        cwd: instHome,
        shell: true,
        env: { ...env, PLUGIN_ROOT: pluginDir },
        input: JSON.stringify({ prompt: "/compact", conversationId: "conv-loader" }),
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(hookRun.status, 0, hookRun.stderr);
      assert.equal(hookRun.stdout.trim(), "{}");
    } finally {
      await fs.rm(instHome, { recursive: true, force: true });
    }
  });
});
