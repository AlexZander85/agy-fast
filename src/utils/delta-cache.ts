import crypto from "node:crypto";
import path from "node:path";

export const DELTA_CACHE_MAX_ENTRIES = 128;
export const DELTA_CACHE_MAX_RANGES_PER_FILE = 8;
export const DELTA_CACHE_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DELTA_MIN_SLICE_BYTES = 400;
export const DELTA_SAVINGS_MAX_RATIO = 0.65;
export const DELTA_MAX_DP_CELLS = 250_000;

const DISABLED_VALUES = new Set(["0", "off", "false", "no"]);

export interface CachedSliceRange {
  startLine: number;
  endLine: number;
  lines: string[];
  hash: string;
  bytes: number;
  isFullFile?: boolean;
}

export interface SeedDeltaSnapshotOptions {
  overwrite?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ResolveSliceDeltaOptions {
  disableDelta?: boolean;
  relPath?: string;
  env?: NodeJS.ProcessEnv;
  deferUpdate?: boolean;
  minBytes?: number;
}

export type SliceDeltaResult =
  | {
      mode: "unchanged";
      savedBytes: number;
      summaryLine: string;
      commit?: () => void;
    }
  | {
      mode: "delta";
      savedBytes: number;
      savedPct: number;
      text: string;
      commit?: () => void;
    }
  | {
      mode: "full";
      commit?: () => void;
    };

const deltaCache = new Map<string, CachedSliceRange[]>();

function normalizeDeltaPath(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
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

export function isSliceDeltaEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const raw = getEnvValue(env, "AGY_FAST_SLICE_DELTA", platform)?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}

export function formatDeltaByteSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0;
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

function sha1Text(text: string): string {
  return crypto.createHash("sha1").update(text, "utf8").digest("hex");
}

function touchFileKey(key: string, ranges: CachedSliceRange[]): void {
  if (deltaCache.has(key)) {
    deltaCache.delete(key);
  } else if (deltaCache.size >= DELTA_CACHE_MAX_ENTRIES) {
    const oldestKey = deltaCache.keys().next().value;
    if (oldestKey !== undefined) {
      deltaCache.delete(oldestKey);
    }
  }
  deltaCache.set(key, ranges);
}

function upsertRange(
  key: string,
  entry: CachedSliceRange,
): void {
  const existing = deltaCache.get(key) ?? [];
  const filtered = existing.filter(
    (r) => !(r.startLine === entry.startLine && r.endLine === entry.endLine),
  );
  filtered.push(entry);
  while (filtered.length > DELTA_CACHE_MAX_RANGES_PER_FILE) {
    filtered.shift();
  }
  touchFileKey(key, filtered);
}

/**
 * Seeds the delta cache with pre-edit file content (typically called from
 * `apply_edits` right before writing modified files) so the first follow-up
 * `read_slices` emits a compact delta instead of a cold full dump.
 */
export function seedDeltaSnapshot(
  absPath: string,
  rawContent: string,
  options: SeedDeltaSnapshotOptions = {},
): boolean {
  const env = options.env ?? process.env;
  if (!isSliceDeltaEnabled(env)) return false;

  const bytes = Buffer.byteLength(rawContent, "utf8");
  if (bytes > DELTA_CACHE_MAX_FILE_BYTES) return false;

  const key = normalizeDeltaPath(absPath);
  if (!options.overwrite && deltaCache.has(key)) {
    return false;
  }

  const normalized = rawContent.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const entry: CachedSliceRange = {
    startLine: 1,
    endLine: lines.length,
    lines,
    hash: sha1Text(normalized),
    bytes,
    isFullFile: true,
  };

  if (options.overwrite) {
    touchFileKey(key, [entry]);
  } else {
    upsertRange(key, entry);
  }
  return true;
}

interface DeltaOp {
  kind: "eq" | "del" | "add";
  prevLine: number;
  nextLine: number;
  text: string;
}

/**
 * Computes compact unified-style numbered line hunks (`@@ Lstart-Lend @@`)
 * between `prevLines` and `nextLines` using O(N) common prefix/suffix trimming
 * plus bounded LCS DP (falling back to a single hunk when `aMid * bMid > 250_000`).
 */
export function buildLineDeltaHunks(
  prevLines: readonly string[],
  nextLines: readonly string[],
  baseLineNum = 1,
  contextRadius = 2,
): string {
  const safeBase = Number.isFinite(baseLineNum) ? Math.max(1, Math.trunc(baseLineNum)) : 1;
  const safeCtx = Number.isFinite(contextRadius) ? Math.max(0, Math.trunc(contextRadius)) : 2;
  const aLen = prevLines.length;
  const bLen = nextLines.length;

  let p = 0;
  while (p < aLen && p < bLen && prevLines[p] === nextLines[p]) {
    p++;
  }
  let s = 0;
  while (
    s < aLen - p &&
    s < bLen - p &&
    prevLines[aLen - 1 - s] === nextLines[bLen - 1 - s]
  ) {
    s++;
  }

  const aMid = aLen - p - s;
  const bMid = bLen - p - s;
  if (aMid === 0 && bMid === 0) {
    return "";
  }

  const ops: DeltaOp[] = [];
  for (let i = 0; i < p; i++) {
    ops.push({
      kind: "eq",
      prevLine: safeBase + i,
      nextLine: safeBase + i,
      text: nextLines[i]!,
    });
  }

  if (aMid === 0) {
    for (let j = 0; j < bMid; j++) {
      ops.push({
        kind: "add",
        prevLine: safeBase + p,
        nextLine: safeBase + p + j,
        text: nextLines[p + j]!,
      });
    }
  } else if (bMid === 0) {
    for (let i = 0; i < aMid; i++) {
      ops.push({
        kind: "del",
        prevLine: safeBase + p + i,
        nextLine: safeBase + p,
        text: prevLines[p + i]!,
      });
    }
  } else if (aMid * bMid > DELTA_MAX_DP_CELLS) {
    // Bounded fallback: emit a single replacement hunk for huge divergent spans.
    for (let i = 0; i < aMid; i++) {
      ops.push({
        kind: "del",
        prevLine: safeBase + p + i,
        nextLine: safeBase + p,
        text: prevLines[p + i]!,
      });
    }
    for (let j = 0; j < bMid; j++) {
      ops.push({
        kind: "add",
        prevLine: safeBase + p + aMid,
        nextLine: safeBase + p + j,
        text: nextLines[p + j]!,
      });
    }
  } else {
    const cols = bMid + 1;
    const dp = new Uint32Array((aMid + 1) * cols);
    for (let i = aMid - 1; i >= 0; i--) {
      const aLine = prevLines[p + i]!;
      const rowOff = i * cols;
      const nextRowOff = (i + 1) * cols;
      for (let j = bMid - 1; j >= 0; j--) {
        if (aLine === nextLines[p + j]!) {
          dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
        } else {
          const down = dp[nextRowOff + j]!;
          const right = dp[rowOff + j + 1]!;
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < aMid && j < bMid) {
      if (prevLines[p + i]! === nextLines[p + j]!) {
        ops.push({
          kind: "eq",
          prevLine: safeBase + p + i,
          nextLine: safeBase + p + j,
          text: nextLines[p + j]!,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        ops.push({
          kind: "del",
          prevLine: safeBase + p + i,
          nextLine: safeBase + p + j,
          text: prevLines[p + i]!,
        });
        i++;
      } else {
        ops.push({
          kind: "add",
          prevLine: safeBase + p + i,
          nextLine: safeBase + p + j,
          text: nextLines[p + j]!,
        });
        j++;
      }
    }
    while (i < aMid) {
      ops.push({
        kind: "del",
        prevLine: safeBase + p + i,
        nextLine: safeBase + p + j,
        text: prevLines[p + i]!,
      });
      i++;
    }
    while (j < bMid) {
      ops.push({
        kind: "add",
        prevLine: safeBase + p + i,
        nextLine: safeBase + p + j,
        text: nextLines[p + j]!,
      });
      j++;
    }
  }

  for (let k = 0; k < s; k++) {
    ops.push({
      kind: "eq",
      prevLine: safeBase + aLen - s + k,
      nextLine: safeBase + bLen - s + k,
      text: nextLines[bLen - s + k]!,
    });
  }

  const windows: Array<[number, number]> = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.kind === "eq") continue;
    const wStart = Math.max(0, idx - safeCtx);
    const wEnd = Math.min(ops.length - 1, idx + safeCtx);
    const prev = windows[windows.length - 1];
    if (prev && wStart <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], wEnd);
    } else {
      windows.push([wStart, wEnd]);
    }
  }

  if (windows.length === 0) return "";

  const renderedHunks: string[] = [];
  for (const [wStart, wEnd] of windows) {
    let minNext = Number.POSITIVE_INFINITY;
    let maxNext = 0;
    let maxLineNum = 1;
    for (let idx = wStart; idx <= wEnd; idx++) {
      const op = ops[idx]!;
      const displayNum = op.kind === "del" ? op.prevLine : op.nextLine;
      if (displayNum > maxLineNum) maxLineNum = displayNum;
      if (op.kind !== "del") {
        if (op.nextLine < minNext) minNext = op.nextLine;
        if (op.nextLine > maxNext) maxNext = op.nextLine;
      }
    }
    if (!Number.isFinite(minNext)) {
      const fallbackLine = ops[wStart]!.nextLine;
      minNext = fallbackLine;
      maxNext = fallbackLine;
    }

    const width = String(maxLineNum).length;
    const hunkLines: string[] = [`@@ L${minNext}-L${maxNext} @@`];
    for (let idx = wStart; idx <= wEnd; idx++) {
      const op = ops[idx]!;
      if (op.kind === "eq") {
        hunkLines.push(` ${String(op.nextLine).padStart(width, " ")}: ${op.text}`);
      } else if (op.kind === "add") {
        hunkLines.push(`+${String(op.nextLine).padStart(width, " ")}: ${op.text}`);
      } else {
        hunkLines.push(`-${String(op.prevLine).padStart(width, " ")}: ${op.text}`);
      }
    }
    renderedHunks.push(hunkLines.join("\n"));
  }

  return renderedHunks.join("\n");
}

function findBestBaselineRange(
  ranges: readonly CachedSliceRange[],
  startLine: number,
  endLine: number,
  lineCount: number,
): { entry: CachedSliceRange; exactBounds: boolean; covering: boolean } | null {
  // 1. Exact range match (prefer most recent)
  for (let i = ranges.length - 1; i >= 0; i--) {
    const r = ranges[i]!;
    if (r.startLine === startLine && r.endLine === endLine) {
      return { entry: r, exactBounds: true, covering: true };
    }
  }

  // 2. Narrowest covering range (prefer most recent on ties)
  let bestCovering: CachedSliceRange | null = null;
  let bestSpan = Number.POSITIVE_INFINITY;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const r = ranges[i]!;
    if (r.startLine <= startLine && r.endLine >= endLine) {
      const span = r.endLine - r.startLine;
      if (span < bestSpan) {
        bestSpan = span;
        bestCovering = r;
      }
    }
  }
  if (bestCovering) {
    return { entry: bestCovering, exactBounds: false, covering: true };
  }

  // 3. Same-start baseline when a previously read/seeded full file grew slightly (e.g. +2 lines inserted)
  const maxGrowth = Math.max(20, Math.floor(lineCount * 0.35));
  for (let i = ranges.length - 1; i >= 0; i--) {
    const r = ranges[i]!;
    if (
      r.startLine === startLine &&
      endLine > r.endLine &&
      (r.isFullFile || endLine - r.endLine <= maxGrowth)
    ) {
      return { entry: r, exactBounds: false, covering: false };
    }
  }

  return null;
}

/**
 * Resolves whether a requested slice is unchanged, foldable into a compact
 * unified delta (< 65% of raw slice bytes), or should be returned in full.
 */
export function resolveSliceDelta(
  absPath: string,
  startLine: number,
  endLine: number,
  sliceLines: readonly string[],
  options: ResolveSliceDeltaOptions = {},
): SliceDeltaResult {
  const env = options.env ?? process.env;
  if (options.disableDelta || !isSliceDeltaEnabled(env)) {
    return { mode: "full" };
  }

  const joined = sliceLines.join("\n");
  const rawSliceBytes = Buffer.byteLength(joined, "utf8");
  if (rawSliceBytes > DELTA_CACHE_MAX_FILE_BYTES) {
    return { mode: "full" };
  }

  const minBytes = options.minBytes ?? DELTA_MIN_SLICE_BYTES;
  if (rawSliceBytes < minBytes) {
    return { mode: "full" };
  }

  const key = normalizeDeltaPath(absPath);
  const nextHash = sha1Text(joined);
  const nextEntry: CachedSliceRange = {
    startLine,
    endLine,
    lines: [...sliceLines],
    hash: nextHash,
    bytes: rawSliceBytes,
  };
  const commitUpdate = () => {
    upsertRange(key, nextEntry);
  };

  const existingRanges = deltaCache.get(key);
  const baseline = existingRanges
    ? findBestBaselineRange(existingRanges, startLine, endLine, sliceLines.length)
    : null;

  if (!baseline) {
    if (!options.deferUpdate) {
      commitUpdate();
      return { mode: "full" };
    }
    return { mode: "full", commit: commitUpdate };
  }

  const prevLines = baseline.exactBounds
    ? baseline.entry.lines
    : baseline.covering
      ? baseline.entry.lines.slice(
          startLine - baseline.entry.startLine,
          endLine - baseline.entry.startLine + 1,
        )
      : baseline.entry.lines;

  const isExactUnchanged =
    baseline.covering &&
    (baseline.exactBounds
      ? baseline.entry.hash === nextHash
      : sha1Text(prevLines.join("\n")) === nextHash);

  if (isExactUnchanged) {
    const rel = options.relPath || path.basename(absPath);
    const provisional = `[unchanged: ${rel} L${startLine}-L${endLine} (${sliceLines.length} lines, saved ${formatDeltaByteSize(rawSliceBytes)})]`;
    const netSaved = Math.max(0, rawSliceBytes - Buffer.byteLength(provisional, "utf8"));
    const summaryLine = `[unchanged: ${rel} L${startLine}-L${endLine} (${sliceLines.length} lines, saved ${formatDeltaByteSize(netSaved)})]`;
    const touchOnly = () => {
      if (existingRanges) touchFileKey(key, existingRanges);
    };
    if (!options.deferUpdate) {
      touchOnly();
      return { mode: "unchanged", savedBytes: netSaved, summaryLine };
    }
    return { mode: "unchanged", savedBytes: netSaved, summaryLine, commit: touchOnly };
  }

  const hunksText = buildLineDeltaHunks(prevLines, sliceLines, startLine, 2);
  if (hunksText.length > 0) {
    const deltaBytes = Buffer.byteLength(hunksText, "utf8");
    if (deltaBytes < rawSliceBytes * DELTA_SAVINGS_MAX_RATIO) {
      const savedBytes = Math.max(0, rawSliceBytes - deltaBytes);
      const savedPct =
        rawSliceBytes > 0 ? Math.round((savedBytes / rawSliceBytes) * 100) : 0;
      if (!options.deferUpdate) {
        commitUpdate();
        return { mode: "delta", savedBytes, savedPct, text: hunksText };
      }
      return {
        mode: "delta",
        savedBytes,
        savedPct,
        text: hunksText,
        commit: commitUpdate,
      };
    }
  }

  if (!options.deferUpdate) {
    commitUpdate();
    return { mode: "full" };
  }
  return { mode: "full", commit: commitUpdate };
}

export function clearDeltaCache(): void {
  deltaCache.clear();
}

export function getDeltaCacheStats(): { files: number; ranges: number } {
  let ranges = 0;
  for (const list of deltaCache.values()) {
    ranges += list.length;
  }
  return { files: deltaCache.size, ranges };
}
