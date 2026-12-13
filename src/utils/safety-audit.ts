import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { expandHomePath, getHomeDir, hasUnsafeControlChars } from "./benchmark-cli-helpers.js";

export const SIR_FLASH_LITE_RATE_CLIFF_5H = 4_400;
export const SIR_FLASH_LITE_WARN_RATIO = 0.75;
const FIVE_HOURS_MS = 5 * 3_600_000;
const MAX_DISCOVER_DEPTH = 3;

export interface Stage1AuditStats {
  total: number;
  allowed: number;
  escalated: number;
  mcpEscalated: number;
}

export interface Stage2AuditStats {
  count: number;
  triggered: number;
  latencyCount: number;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p90LatencyMs: number | null;
  maxLatencyMs: number | null;
  totalLatencyMs: number;
  peak5hCount: number;
  rateCliffLimit5h: number;
  rateCliffUtilization: number;
  approachingRateCliff: boolean;
}

export interface Stage3AuditStats {
  count: number;
  failSafeCascades: number;
  latencyCount: number;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p90LatencyMs: number | null;
  maxLatencyMs: number | null;
  totalLatencyMs: number;
  payloadSamples: number;
  avgPayloadChars: number | null;
  maxPayloadChars: number | null;
  totalPayloadChars: number;
}

export interface RateLimit429Stats {
  count: number;
  http429Count: number;
  resourceExhaustedCount: number;
}

export interface SkippedSafetyLogFile {
  path: string;
  reason: string;
  code?: string;
}

export interface SafetyAuditSummary {
  filesScanned: number;
  filesSkipped: number;
  linesScanned: number;
  bytesScanned: number;
  sources: string[];
  skippedFiles: SkippedSafetyLogFile[];
  stage1: Stage1AuditStats;
  stage2: Stage2AuditStats;
  stage3: Stage3AuditStats;
  rateLimit429: RateLimit429Stats;
  warnings: string[];
}

// Bounded, linear-time patterns (zero nested quantifiers -> no ReDoS)
const SAFETY_LOG_NAME_RE = /^(?:language_server[^/\\]*|cli(?:[-_.][^/\\]*)?)\.log$/i;
const GLUED_GLOG_SPLIT_RE = /(?=[IWEF]\d{4} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})? \d+)/;
const GLOG_TS_RE = /^[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))? /;
const ISO_TS_RE = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)/;

const STAGE1_RE = /\bagy_tool_safety\b/;
const STAGE1_ALLOW_RE =
  /\b(?:triggered\s*[:=]\s*false|allowed_tool|allowed_subcommand|allowed_tool_action|allowed_pipe_chain|allowed_command)\b/i;
const STAGE1_ESCALATE_RE =
  /\b(?:triggered\s*[:=]\s*true|unsupported_tool|unquoted_shell_operators|unknown_command|empty_pipe_segment|unallowed_subcommand_flag)\b/i;
const STAGE1_MCP_RE = /unsupported_tool\s*[:=]\s*mcp_/i;

const STAGE2_RE = /\bsir_flash_lite\b/;
const FAILSAFE_CASCADE_RE = /parent\s+sir_flash_lite\s+failed/i;
const TRIGGERED_TRUE_RE = /\btriggered\s*[:=]\s*true\b/i;
const STAGE3_RE = /\b(?:severe_internal_risks_agy|gemini-4-hydrogen-sonar)\b/;

const HTTP_429_RE =
  /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+429|status(?:\s+code)?\s*[:=]\s*429|code\s*[:=]\s*429|429\s+Too\s+Many\s+Requests)\b/i;
const RESOURCE_EXHAUSTED_RE = /\bRESOURCE_EXHAUSTED\b/;

const KEYED_LATENCY_RE =
  /\b(?:latency|duration|elapsed|took|time)(?:_ms)?\s*[:= ]\s*(\d{1,7}(?:\.\d{1,4})?)\s*(ms|µs|us|s)\b/i;
const KEYED_LATENCY_MS_RE = /\b(?:latency|duration|elapsed)_ms\s*[:=]\s*(\d{1,7}(?:\.\d{1,4})?)\b/i;
const INLINE_LATENCY_RE = /(?:\bin\s+|\()(\d{1,7}(?:\.\d{1,4})?)\s*(ms|s)\b/i;

const KEYED_PAYLOAD_RE =
  /\b(?:payload_chars|char_count|chars|prompt_chars|trajectory_chars|content_length|payload_size|payload|size|len|length)\s*[:=]\s*(\d{1,9}(?:\.\d{1,3})?)\s*(kb|kib|mb|mib|bytes|b|chars?)?\b/i;
const INLINE_PAYLOAD_RE = /\b(\d{1,9}(?:\.\d{1,3})?)\s*(chars|characters|kb|kib|mb|mib|bytes)\b/i;

export function isSafetyLogFileName(fileName: string): boolean {
  return SAFETY_LOG_NAME_RE.test(fileName);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function extractTimestampMs(seg: string): number | null {
  const g = GLOG_TS_RE.exec(seg);
  if (g) {
    const mon = Number(g[1]);
    const day = Number(g[2]);
    const hr = Number(g[3]);
    const min = Number(g[4]);
    const sec = Number(g[5]);
    const ms = g[6] ? Number(g[6].padEnd(3, "0").slice(0, 3)) : 0;
    if (mon >= 1 && mon <= 12 && day >= 1 && day <= 31 && hr <= 23 && min <= 59 && sec <= 59) {
      return Date.UTC(2026, mon - 1, day, hr, min, sec, ms);
    }
  }
  const iso = ISO_TS_RE.exec(seg);
  if (iso) {
    const parsed = Date.parse(iso[1]!);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toMs(raw: string, unit: string): number | null {
  const val = Number(raw);
  if (!Number.isFinite(val) || val < 0) return null;
  const u = unit.toLowerCase();
  const ms = u === "s" ? val * 1000 : u === "us" || u === "µs" ? val / 1000 : val;
  return ms <= 600_000 ? ms : null;
}

function extractLatencyMs(seg: string): number | null {
  const m1 = KEYED_LATENCY_RE.exec(seg);
  if (m1) return toMs(m1[1]!, m1[2]!);
  const m2 = KEYED_LATENCY_MS_RE.exec(seg);
  if (m2) return toMs(m2[1]!, "ms");
  const m3 = INLINE_LATENCY_RE.exec(seg);
  if (m3) return toMs(m3[1]!, m3[2]!);
  return null;
}

function extractPayloadChars(seg: string): number | null {
  const m = KEYED_PAYLOAD_RE.exec(seg) ?? INLINE_PAYLOAD_RE.exec(seg);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = (m[2] ?? "").toLowerCase();
  const mult =
    unit === "mb" || unit === "mib"
      ? 1024 * 1024
      : unit === "kb" || unit === "kib"
        ? 1024
        : 1;
  const chars = Math.round(val * mult);
  return chars >= 1 && chars <= 50_000_000 ? chars : null;
}

function computePeak5h(timestamps: number[], totalCount: number): number {
  if (timestamps.length === 0) return totalCount;
  const sorted = [...timestamps].sort((a, b) => a - b);
  let left = 0;
  let peak = 0;
  for (let right = 0; right < sorted.length; right++) {
    while (sorted[right]! - sorted[left]! > FIVE_HOURS_MS) {
      left++;
    }
    const count = right - left + 1;
    if (count > peak) peak = count;
  }
  const untimestamped = Math.max(0, totalCount - timestamps.length);
  return Math.max(peak, untimestamped);
}

function summarizeLatencies(samples: number[]): {
  count: number;
  avg: number | null;
  p50: number | null;
  p90: number | null;
  max: number | null;
  total: number;
} {
  if (samples.length === 0) {
    return { count: 0, avg: null, p50: null, p90: null, max: null, total: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  const n = sorted.length;
  const p50 = sorted[Math.floor((n - 1) * 0.5)]!;
  const p90 = sorted[Math.floor((n - 1) * 0.9)]!;
  return {
    count: n,
    avg: round1(sum / n),
    p50: round1(p50),
    p90: round1(p90),
    max: round1(sorted[n - 1]!),
    total: round1(sum),
  };
}

class SafetyAuditAccumulator {
  filesScanned = 0;
  linesScanned = 0;
  bytesScanned = 0;
  sources: string[] = [];
  skippedFiles: SkippedSafetyLogFile[] = [];

  s1Total = 0;
  s1Allowed = 0;
  s1Escalated = 0;
  s1McpEscalated = 0;

  s2Count = 0;
  s2Triggered = 0;
  s2Latencies: number[] = [];
  s2Timestamps: number[] = [];

  s3Count = 0;
  s3FailSafe = 0;
  s3Latencies: number[] = [];
  s3Payloads: number[] = [];

  http429Count = 0;
  resourceExhaustedCount = 0;
  rateLimit429Total = 0;

  processLine(rawLine: string): void {
    this.linesScanned++;
    if (!rawLine) return;
    const segments = rawLine.split(GLUED_GLOG_SPLIT_RE);
    for (const seg of segments) {
      if (!seg) continue;

      if (STAGE1_RE.test(seg)) {
        this.s1Total++;
        if (STAGE1_ESCALATE_RE.test(seg)) {
          this.s1Escalated++;
          if (STAGE1_MCP_RE.test(seg)) this.s1McpEscalated++;
        } else if (STAGE1_ALLOW_RE.test(seg)) {
          this.s1Allowed++;
        }
      }

      const isCascade = FAILSAFE_CASCADE_RE.test(seg);
      if (!isCascade && STAGE2_RE.test(seg)) {
        this.s2Count++;
        if (TRIGGERED_TRUE_RE.test(seg)) this.s2Triggered++;
        const lat = extractLatencyMs(seg);
        if (lat !== null) this.s2Latencies.push(lat);
        const ts = extractTimestampMs(seg);
        if (ts !== null) this.s2Timestamps.push(ts);
      }

      if (STAGE3_RE.test(seg) || isCascade) {
        this.s3Count++;
        if (isCascade) this.s3FailSafe++;
        const lat = extractLatencyMs(seg);
        if (lat !== null) this.s3Latencies.push(lat);
        const chars = extractPayloadChars(seg);
        if (chars !== null) this.s3Payloads.push(chars);
      }

      const has429 = HTTP_429_RE.test(seg);
      const hasResExh = RESOURCE_EXHAUSTED_RE.test(seg);
      if (has429 || hasResExh) {
        this.rateLimit429Total++;
        if (has429) this.http429Count++;
        if (hasResExh) this.resourceExhaustedCount++;
      }
    }
  }

  finalize(): SafetyAuditSummary {
    const s2Lat = summarizeLatencies(this.s2Latencies);
    const s3Lat = summarizeLatencies(this.s3Latencies);
    const peak5h = computePeak5h(this.s2Timestamps, this.s2Count);
    const utilization = Math.round((peak5h / SIR_FLASH_LITE_RATE_CLIFF_5H) * 10_000) / 10_000;
    const approachingRateCliff =
      peak5h >= Math.floor(SIR_FLASH_LITE_RATE_CLIFF_5H * SIR_FLASH_LITE_WARN_RATIO);

    let totalPayload = 0;
    let maxPayload: number | null = null;
    for (const c of this.s3Payloads) {
      totalPayload += c;
      if (maxPayload === null || c > maxPayload) maxPayload = c;
    }

    const warnings: string[] = [];
    if (approachingRateCliff) {
      warnings.push(
        `Stage 2 sir_flash_lite peak 5h volume (${peak5h.toLocaleString("en-US")}) is at ${(utilization * 100).toFixed(1)}% of the ${SIR_FLASH_LITE_RATE_CLIFF_5H.toLocaleString("en-US")}/5h rate cliff — pack mutating/search/check ops into batched agy-fast calls to cut cloud reviews to 1/N.`,
      );
    }
    if (this.rateLimit429Total > 0) {
      warnings.push(
        `Observed ${this.rateLimit429Total} genuine HTTP 429 / RESOURCE_EXHAUSTED event(s) (HTTP 429: ${this.http429Count}, RESOURCE_EXHAUSTED: ${this.resourceExhaustedCount}).`,
      );
    }

    return {
      filesScanned: this.filesScanned,
      filesSkipped: this.skippedFiles.length,
      linesScanned: this.linesScanned,
      bytesScanned: this.bytesScanned,
      sources: this.sources,
      skippedFiles: this.skippedFiles,
      stage1: {
        total: this.s1Total,
        allowed: this.s1Allowed,
        escalated: this.s1Escalated,
        mcpEscalated: this.s1McpEscalated,
      },
      stage2: {
        count: this.s2Count,
        triggered: this.s2Triggered,
        latencyCount: s2Lat.count,
        avgLatencyMs: s2Lat.avg,
        p50LatencyMs: s2Lat.p50,
        p90LatencyMs: s2Lat.p90,
        maxLatencyMs: s2Lat.max,
        totalLatencyMs: s2Lat.total,
        peak5hCount: peak5h,
        rateCliffLimit5h: SIR_FLASH_LITE_RATE_CLIFF_5H,
        rateCliffUtilization: utilization,
        approachingRateCliff,
      },
      stage3: {
        count: this.s3Count,
        failSafeCascades: this.s3FailSafe,
        latencyCount: s3Lat.count,
        avgLatencyMs: s3Lat.avg,
        p50LatencyMs: s3Lat.p50,
        p90LatencyMs: s3Lat.p90,
        maxLatencyMs: s3Lat.max,
        totalLatencyMs: s3Lat.total,
        payloadSamples: this.s3Payloads.length,
        avgPayloadChars:
          this.s3Payloads.length > 0 ? Math.round(totalPayload / this.s3Payloads.length) : null,
        maxPayloadChars: maxPayload,
        totalPayloadChars: totalPayload,
      },
      rateLimit429: {
        count: this.rateLimit429Total,
        http429Count: this.http429Count,
        resourceExhaustedCount: this.resourceExhaustedCount,
      },
      warnings,
    };
  }
}

export function analyzeSafetyLogContent(
  rawText: string,
  sourceName = "<memory>",
): SafetyAuditSummary {
  const acc = new SafetyAuditAccumulator();
  acc.filesScanned = 1;
  acc.bytesScanned = Buffer.byteLength(rawText, "utf8");
  acc.sources.push(sourceName);
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    acc.processLine(line);
  }
  return acc.finalize();
}

async function collectLogsInDir(
  dirPath: string,
  depth: number,
  out: string[],
  seen: Set<string>,
  platform: NodeJS.Platform,
): Promise<void> {
  if (depth > MAX_DISCOVER_DEPTH) return;
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isFile() && isSafetyLogFileName(entry.name)) {
      const key = platform === "win32" || platform === "darwin" ? full.toLowerCase() : full;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(full);
      }
    } else if (entry.isDirectory() && depth < MAX_DISCOVER_DEPTH) {
      await collectLogsInDir(full, depth + 1, out, seen, platform);
    }
  }
}

export async function discoverSafetyLogFiles(
  baseDirs?: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  const addFile = (p: string): void => {
    const resolved = path.resolve(p);
    const key = platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(resolved);
    }
  };

  if (baseDirs && baseDirs.length > 0) {
    for (const raw of baseDirs) {
      const expanded = expandHomePath(raw, env, platform);
      if (!expanded) continue;
      const resolved = path.resolve(expanded);
      try {
        const st = await fs.stat(resolved);
        if (st.isFile()) {
          addFile(resolved);
        } else if (st.isDirectory()) {
          await collectLogsInDir(resolved, 0, out, seen, platform);
        }
      } catch {
        // Skip nonexistent paths during discovery
      }
    }
    return out.sort();
  }

  const candidateDirs: string[] = [];
  const home = getHomeDir(env, platform);
  if (home && !hasUnsafeControlChars(home)) {
    candidateDirs.push(
      path.join(home, ".gemini", "antigravity", "logs"),
      path.join(home, ".gemini", "antigravity-cli", "logs"),
      path.join(home, ".gemini", "antigravity-acp", "logs"),
      path.join(home, ".gemini", "antigravity-ide", "logs"),
      path.join(home, ".gemini", "antigravity"),
      path.join(home, ".gemini", "antigravity-cli"),
    );
    if (platform === "darwin") {
      candidateDirs.push(
        path.join(home, "Library", "Logs", "Antigravity"),
        path.join(home, "Library", "Application Support", "Antigravity", "logs"),
      );
    } else if (platform === "linux") {
      candidateDirs.push(
        path.join(home, ".config", "Antigravity", "logs"),
        path.join(home, ".cache", "Antigravity", "logs"),
      );
    }
  }
  if (platform === "win32") {
    for (const key of ["APPDATA", "LOCALAPPDATA"] as const) {
      const val = env[key]?.trim();
      if (val && !hasUnsafeControlChars(val)) {
        candidateDirs.push(path.join(val, "Antigravity", "logs"));
      }
    }
  }
  for (const key of ["GEMINI_HOME", "ANTIGRAVITY_APP_DATA_DIR"] as const) {
    const raw = env[key];
    if (raw) {
      const expanded = expandHomePath(raw, env, platform);
      if (expanded) {
        candidateDirs.push(
          path.resolve(expanded, "logs"),
          path.resolve(expanded, "antigravity", "logs"),
          path.resolve(expanded, "antigravity-cli", "logs"),
          path.resolve(expanded),
        );
      }
    }
  }

  const visitedDirs = new Set<string>();
  for (const dir of candidateDirs) {
    const resolved = path.resolve(dir);
    const key = platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved;
    if (visitedDirs.has(key)) continue;
    visitedDirs.add(key);
    await collectLogsInDir(resolved, 0, out, seen, platform);
  }
  return out.sort();
}

export async function analyzeSafetyLogFiles(paths: string[]): Promise<SafetyAuditSummary> {
  const acc = new SafetyAuditAccumulator();
  const filesToScan: string[] = [];
  const seen = new Set<string>();

  for (const raw of paths) {
    const resolved = path.resolve(raw);
    try {
      const st = await fs.stat(resolved);
      if (st.isDirectory()) {
        await collectLogsInDir(resolved, 0, filesToScan, seen, process.platform);
      } else if (st.isFile()) {
        const key =
          process.platform === "win32" || process.platform === "darwin"
            ? resolved.toLowerCase()
            : resolved;
        if (!seen.has(key)) {
          seen.add(key);
          filesToScan.push(resolved);
        }
      }
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : undefined;
      acc.skippedFiles.push({
        path: resolved,
        reason: err instanceof Error ? err.message : String(err),
        ...(code ? { code } : {}),
      });
    }
  }

  for (const filePath of filesToScan) {
    try {
      const st = await fs.stat(filePath);
      const stream = createReadStream(filePath, { encoding: "utf8" });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of rl) {
          acc.processLine(line);
        }
      } finally {
        rl.close();
        stream.destroy();
      }
      acc.filesScanned++;
      acc.bytesScanned += st.size;
      acc.sources.push(filePath);
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : undefined;
      acc.skippedFiles.push({
        path: filePath,
        reason: err instanceof Error ? err.message : String(err),
        ...(code ? { code } : {}),
      });
    }
  }

  return acc.finalize();
}

export function formatSafetyAuditReport(summary: SafetyAuditSummary): string {
  const { stage1: s1, stage2: s2, stage3: s3, rateLimit429: rl } = summary;
  const s2LatText =
    s2.latencyCount > 0
      ? `avg ${s2.avgLatencyMs}ms, p50 ${s2.p50LatencyMs}ms, p90 ${s2.p90LatencyMs}ms, max ${s2.maxLatencyMs}ms (${s2.latencyCount} samples)`
      : "n/a";
  const s3LatText =
    s3.latencyCount > 0
      ? `avg ${s3.avgLatencyMs}ms, max ${s3.maxLatencyMs}ms (${s3.latencyCount} samples)`
      : "n/a";
  const s3PayloadText =
    s3.payloadSamples > 0
      ? `avg ${s3.avgPayloadChars?.toLocaleString("en-US")} chars, max ${s3.maxPayloadChars?.toLocaleString("en-US")} chars (${s3.payloadSamples} samples)`
      : "n/a";
  const cliffPct = `${(s2.rateCliffUtilization * 100).toFixed(1)}%`;

  const lines: string[] = [
    "## Safety Monitor Audit (Read-Only Local Logs)",
    "",
    "| Metric | Value |",
    "| :--- | ---: |",
    `| Log files scanned (lines) | ${summary.filesScanned} (${summary.linesScanned.toLocaleString("en-US")} lines) |`,
    `| Stage 1 local allowlist (agy_tool_safety) | ${s1.total} (allowed: ${s1.allowed}, escalated: ${s1.escalated}${s1.mcpEscalated > 0 ? `, mcp: ${s1.mcpEscalated}` : ""}) |`,
    `| Stage 2 cloud screen (sir_flash_lite) | ${s2.count} (triggered: ${s2.triggered}) |`,
    `| Stage 2 latency | ${s2LatText} |`,
    `| Stage 2 5h rate cliff (${s2.rateCliffLimit5h.toLocaleString("en-US")}/5h) | ${s2.peak5hCount.toLocaleString("en-US")} (${cliffPct})${s2.approachingRateCliff ? " [WARNING]" : ""} |`,
    `| Stage 3 deep review (severe_internal_risks_agy / sonar) | ${s3.count}${s3.failSafeCascades > 0 ? ` (fail-safe cascades: ${s3.failSafeCascades})` : ""} |`,
    `| Stage 3 latency | ${s3LatText} |`,
    `| Stage 3 payload size | ${s3PayloadText} |`,
    `| Rate limits (HTTP 429 / RESOURCE_EXHAUSTED) | ${rl.count} (429: ${rl.http429Count}, RESOURCE_EXHAUSTED: ${rl.resourceExhaustedCount}) |`,
  ];

  if (summary.warnings.length > 0) {
    lines.push("", "### Safety Audit Warnings", "");
    for (const w of summary.warnings) {
      lines.push(`- [warn] ${w}`);
    }
  }
  return lines.join("\n");
}
