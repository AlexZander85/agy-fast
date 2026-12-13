import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { extractSymbols, runQuickOutline, runReadSlices } from "../src/tools/read-slices.js";
import {
  SIR_FLASH_LITE_RATE_CLIFF_5H,
  analyzeSafetyLogContent,
  analyzeSafetyLogFiles,
  discoverSafetyLogFiles,
  formatSafetyAuditReport,
} from "../src/utils/safety-audit.js";

const BENCHMARK_SCRIPT = path.resolve(process.cwd(), "dist", "benchmark.mjs");

describe("diff/patch outliner (quick_outline & read_slices)", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-diff-outliner-"));
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("extracts multi-file git diff files, nested hunks, binary files, renames, and exact line spans", async () => {
    const gitDiff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 1111111..2222222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,4 +1,5 @@ export function main() {",
      " const a = 1;",
      "--- old comment marker",
      "+++ new comment marker",
      "+const b = 2;",
      " return a;",
      "@@ -20,2 +21,2 @@ export function helper() {",
      "-return false;",
      "+return true;",
      " }",
      "\\ No newline at end of file",
      "diff --git a/src/removed.ts b/src/removed.ts",
      "deleted file mode 100644",
      "index 3333333..0000000",
      "--- a/src/removed.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-export const dead = 1;",
      "-export const gone = 2;",
      "diff --git a/src/old-name.ts b/src/new-name.ts",
      "similarity index 100%",
      "rename from src/old-name.ts",
      "rename to src/new-name.ts",
      "diff --git a/assets/logo.png b/assets/logo.png",
      "new file mode 100644",
      "index 0000000..abcdef1",
      "Binary files /dev/null and b/assets/logo.png differ",
      "",
    ].join("\n");

    const symbols = extractSymbols("changes.diff", gitDiff);
    assert.deepEqual(symbols, [
      { kind: "file", name: "src/app.ts", startLine: 1, endLine: 15, depth: 0, detail: "(+3/-2)" },
      {
        kind: "hunk",
        name: "@@ -1,4 +1,5 @@",
        startLine: 5,
        endLine: 10,
        depth: 1,
        detail: "export function main() { (+2/-1)",
      },
      {
        kind: "hunk",
        name: "@@ -20,2 +21,2 @@",
        startLine: 11,
        endLine: 15,
        depth: 1,
        detail: "export function helper() { (+1/-1)",
      },
      { kind: "file", name: "src/removed.ts", startLine: 16, endLine: 23, depth: 0, detail: "(+0/-2)" },
      { kind: "hunk", name: "@@ -1,2 +0,0 @@", startLine: 21, endLine: 23, depth: 1, detail: "(+0/-2)" },
      { kind: "file", name: "src/new-name.ts", startLine: 24, endLine: 27, depth: 0, detail: "(+0/-0)" },
      { kind: "file", name: "assets/logo.png", startLine: 28, endLine: 31, depth: 0, detail: "(binary)" },
    ]);

    const diffPath = path.join(tmpDir, "changes.diff");
    await fs.writeFile(diffPath, gitDiff, "utf8");

    const outlineRes = await runQuickOutline({ cwd: tmpDir, paths: ["changes.diff"], mode: "outline" });
    assert.equal(outlineRes.isError, false);
    assert.match(outlineRes.text, /L1-L15 \[file\] src\/app\.ts \(\+3\/-2\)/);
    assert.match(outlineRes.text, /  L5-L10 \[hunk\] @@ -1,4 \+1,5 @@ export function main\(\) \{ \(\+2\/-1\)/);
    assert.match(outlineRes.text, /  L11-L15 \[hunk\] @@ -20,2 \+21,2 @@ export function helper\(\) \{ \(\+1\/-1\)/);
    assert.match(outlineRes.text, /L28-L31 \[file\] assets\/logo\.png \(binary\)/);

    const skelRes = await runQuickOutline({ cwd: tmpDir, paths: ["changes.diff"], mode: "skeleton" });
    assert.equal(skelRes.isError, false);
    assert.match(skelRes.text, /L1-L15 \[file\] src\/app\.ts \(\+3\/-2\)/);
    assert.match(skelRes.text, /L28-L31 \[file\] assets\/logo\.png \(binary\)/);

    // read_slices integration: outlines + symbol lookup by file path, hunk header, context, and parent.hunk
    const sliceRes = await runReadSlices({
      cwd: tmpDir,
      outlines: ["changes.diff"],
      symbols: [
        "changes.diff::src/removed.ts",
        "changes.diff::export function helper",
        { path: "changes.diff", names: ["@@ -1,4 +1,5 @@", "src/app.ts.@@ -20,2 +21,2 @@"] },
      ],
    });
    assert.equal(sliceRes.isError, false);
    assert.match(sliceRes.text, /\[file\] src\/removed\.ts \(\+0\/-2\) L16-L23/);
    assert.match(sliceRes.text, /export const dead = 1;/);
    assert.match(sliceRes.text, /\[hunk\] src\/app\.ts\.@@ -20,2 \+21,2 @@ export function helper\(\) \{ \(\+1\/-1\) L11-L15/);
    assert.match(sliceRes.text, /\[hunk\] src\/app\.ts\.@@ -1,4 \+1,5 @@ export function main\(\) \{ \(\+2\/-1\) L5-L10/);
  });

  it("parses standalone ---/+++ .patch files, timestamps, omitted hunk counts, and detects unified diffs by content", async () => {
    const standalonePatch = [
      "--- a/lib/math.ts\t2026-04-10 10:00:00 +0000",
      "+++ b/lib/math.ts\t2026-04-10 10:05:00 +0000",
      "@@ -1 +1,2 @@",
      "-export const pi = 3.14;",
      "+export const pi = 3.14159;",
      "+export const tau = pi * 2;",
      "--- a/lib/util.ts\t2026-04-10 10:00:00 +0000",
      "+++ b/lib/util.ts\t2026-04-10 10:05:00 +0000",
      "@@ -5,2 +5,2 @@ function id()",
      " return x;",
      "-// old",
      "+// new",
      "Binary files a/bin/data.dat and b/bin/data.dat differ",
      "",
    ].join("\n");

    const patchPath = path.join(tmpDir, "fix.patch");
    await fs.writeFile(patchPath, standalonePatch, "utf8");

    const symbols = extractSymbols("fix.patch", standalonePatch);
    assert.deepEqual(symbols, [
      { kind: "file", name: "lib/math.ts", startLine: 1, endLine: 6, depth: 0, detail: "(+2/-1)" },
      { kind: "hunk", name: "@@ -1 +1,2 @@", startLine: 3, endLine: 6, depth: 1, detail: "(+2/-1)" },
      { kind: "file", name: "lib/util.ts", startLine: 7, endLine: 12, depth: 0, detail: "(+1/-1)" },
      { kind: "hunk", name: "@@ -5,2 +5,2 @@", startLine: 9, endLine: 12, depth: 1, detail: "function id() (+1/-1)" },
      { kind: "file", name: "bin/data.dat", startLine: 13, endLine: 13, depth: 0, detail: "(binary)" },
    ]);

    // Unknown extension falls back to unified-diff content detection
    const detected = extractSymbols("raw-diff.txt", standalonePatch);
    assert.equal(detected.length, symbols.length);
    assert.equal(detected[0]?.name, "lib/math.ts");

    const res = await runQuickOutline({ cwd: tmpDir, paths: ["fix.patch"] });
    assert.equal(res.isError, false);
    assert.match(res.text, /L1-L6 \[file\] lib\/math\.ts \(\+2\/-1\)/);
    assert.match(res.text, /L7-L12 \[file\] lib\/util\.ts \(\+1\/-1\)/);
    assert.match(res.text, /L13 \[file\] bin\/data\.dat \(binary\)/);
  });
});

describe("safety-audit read-only log scanner & benchmark CLI", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-safety-audit-"));
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("counts Stage 1/2/3 events, glued Windows glog lines, latencies, payloads, and genuine HTTP 429s without false positives", () => {
    const rawLog = [
      // Glued Windows glog line combining Stage 1 allow + Stage 1 MCP escalation + Stage 2 completion
      "I0412 10:15:22.123456 12345 safety.go:42] agy_tool_safety triggered=false reason=allowed_tool" +
        "I0412 10:15:22.124000 12345 safety.go:42] agy_tool_safety triggered=true reason=unsupported_tool: mcp_agy-fast_fast_apply_edits" +
        "I0412 10:15:23.300000 12345 safety.go:110] sir_flash_lite completed latency=1176ms Triggered: false Severity=0 Confidence=10",
      // Stage 2 triggered escalation -> Stage 3 deep review with payload size in KB and latency in seconds
      "I0412 10:16:01.000000 12345 safety.go:110] sir_flash_lite completed duration=1.5s Triggered: true Severity=4",
      "I0412 10:16:06.200000 12345 safety.go:220] severe_internal_risks_agy model=gemini-4-hydrogen-sonar latency=5200ms size=300KB Triggered: false",
      // Tier 2 failure cascade to Tier 3 (must count as Stage 3 cascade, NOT a normal Stage 2 call)
      "W0412 10:17:10.000000 12345 safety.go:235] severe_internal_risks_agy: parent sir_flash_lite failed, running it anyway payload_chars=280000 elapsed=5800ms",
      // Genuine HTTP 429 and RESOURCE_EXHAUSTED events
      "E0412 10:18:00.000000 12345 client.go:88] request failed: HTTP 429 Too Many Requests (RESOURCE_EXHAUSTED)",
      "E0412 10:18:05.000000 12345 client.go:88] grpc status=429 rate limit exceeded",
      // Non-429 line containing digits "429" must NOT false-positive
      "I0412 10:18:10.000000 12345 safety.go:42] agy_tool_safety triggered=false allowed_command latency=429us line 429",
    ].join("\n");

    const summary = analyzeSafetyLogContent(rawLog, "synthetic.log");
    assert.equal(summary.filesScanned, 1);
    assert.equal(summary.stage1.total, 3);
    assert.equal(summary.stage1.allowed, 2);
    assert.equal(summary.stage1.escalated, 1);
    assert.equal(summary.stage1.mcpEscalated, 1);

    assert.equal(summary.stage2.count, 2);
    assert.equal(summary.stage2.triggered, 1);
    assert.equal(summary.stage2.latencyCount, 2);
    assert.equal(summary.stage2.avgLatencyMs, 1338);
    assert.equal(summary.stage2.maxLatencyMs, 1500);
    assert.equal(summary.stage2.rateCliffLimit5h, SIR_FLASH_LITE_RATE_CLIFF_5H);
    assert.equal(summary.stage2.approachingRateCliff, false);

    assert.equal(summary.stage3.count, 2);
    assert.equal(summary.stage3.failSafeCascades, 1);
    assert.equal(summary.stage3.latencyCount, 2);
    assert.equal(summary.stage3.avgLatencyMs, 5500);
    assert.equal(summary.stage3.payloadSamples, 2);
    assert.equal(summary.stage3.maxPayloadChars, 307200); // 300 * 1024
    assert.equal(summary.stage3.avgPayloadChars, Math.round((307200 + 280000) / 2));

    assert.equal(summary.rateLimit429.count, 2);
    assert.equal(summary.rateLimit429.http429Count, 2);
    assert.equal(summary.rateLimit429.resourceExhaustedCount, 1);
    assert.ok(summary.warnings.some((w) => w.includes("HTTP 429 / RESOURCE_EXHAUSTED")));

    const report = formatSafetyAuditReport(summary);
    assert.match(report, /## Safety Monitor Audit/);
    assert.match(report, /agy_tool_safety/);
    assert.match(report, /sir_flash_lite/);
    assert.match(report, /severe_internal_risks_agy/);
    assert.match(report, /HTTP 429 \/ RESOURCE_EXHAUSTED/);
  });

  it("warns when Stage 2 approaches the 4,400 / 5h rate cliff and stays linear-time on adversarial lines", () => {
    const burstLines: string[] = [];
    for (let i = 0; i < 3400; i++) {
      const mm = String(Math.floor(i / 60) % 60).padStart(2, "0");
      const ss = String(i % 60).padStart(2, "0");
      burstLines.push(`I0412 10:${mm}:${ss}.000000 100 s.go:1] sir_flash_lite latency=1050ms Triggered: false`);
    }
    const burst = analyzeSafetyLogContent(burstLines.join("\n"));
    assert.equal(burst.stage2.count, 3400);
    assert.equal(burst.stage2.peak5hCount, 3400);
    assert.equal(burst.stage2.approachingRateCliff, true);
    assert.ok(burst.warnings.some((w) => w.includes("4,400/5h")));

    // Adversarial long line ReDoS check
    const start = performance.now();
    const evil = `${"I0412 ".repeat(5000)}latency=${"9".repeat(5000)} ${"a".repeat(20000)}`;
    analyzeSafetyLogContent(evil);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 100, `Expected linear-time scan (<100ms), took ${elapsed.toFixed(1)}ms`);
  });

  it("discovers language_server.log + cli.log, streams files, and integrates cleanly with dist/benchmark.mjs CLI", async () => {
    const logsDir = path.join(tmpDir, "logs");
    const brainDir = path.join(tmpDir, "brain", "session-1");
    await fs.mkdir(logsDir, { recursive: true });
    await fs.mkdir(brainDir, { recursive: true });

    const lsLogPath = path.join(logsDir, "language_server.log");
    const cliLogPath = path.join(logsDir, "cli.log");
    const ignoredLogPath = path.join(logsDir, "unrelated.log");

    await fs.writeFile(
      lsLogPath,
      [
        "I0412 09:00:01.000000 10 s.go:1] agy_tool_safety triggered=false allowed_tool",
        "I0412 09:00:02.000000 10 s.go:2] agy_tool_safety triggered=true unsupported_tool: mcp_agy-fast_fast_batch_search",
        "I0412 09:00:03.200000 10 s.go:3] sir_flash_lite latency=1200ms Triggered: false",
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(
      cliLogPath,
      [
        "I0412 09:05:00.000000 20 s.go:1] sir_flash_lite latency=1400ms Triggered: true",
        "I0412 09:05:06.000000 20 s.go:2] gemini-4-hydrogen-sonar elapsed=5600ms chars=305000",
        "E0412 09:05:07.000000 20 c.go:9] HTTP/2 429 RESOURCE_EXHAUSTED",
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(ignoredLogPath, "sir_flash_lite latency=999ms\n", "utf8");

    // Minimal valid transcript for analyze backward-compatibility + --safety-logs integration
    const transcript = [
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-04-12T09:00:00.000Z",
        content: "hello",
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-04-12T09:00:05.000Z",
        input_tokens: 10000,
        cache_read_tokens: 9000,
        output_tokens: 200,
        response: "done",
      }),
    ].join("\n") + "\n";
    await fs.writeFile(path.join(brainDir, "transcript.jsonl"), transcript, "utf8");

    const discovered = await discoverSafetyLogFiles([logsDir]);
    assert.deepEqual(
      discovered.map((p) => path.basename(p)).sort(),
      ["cli.log", "language_server.log"],
    );

    const directSummary = await analyzeSafetyLogFiles(discovered);
    assert.equal(directSummary.filesScanned, 2);
    assert.equal(directSummary.stage1.total, 2);
    assert.equal(directSummary.stage2.count, 2);
    assert.equal(directSummary.stage3.count, 1);
    assert.equal(directSummary.stage3.maxPayloadChars, 305000);
    assert.equal(directSummary.rateLimit429.count, 1);

    // 1. Standalone `safety-audit` subcommand with comma-separated --safety-logs and --json
    const standaloneJsonOut = execFileSync(
      process.execPath,
      [BENCHMARK_SCRIPT, "safety-audit", `--safety-logs=${lsLogPath},${cliLogPath}`, "--json"],
      { encoding: "utf8" },
    );
    const standaloneParsed = JSON.parse(standaloneJsonOut);
    assert.equal(standaloneParsed.safetyAudit.filesScanned, 2);
    assert.equal(standaloneParsed.safetyAudit.stage1.total, 2);
    assert.equal(standaloneParsed.safetyAudit.stage2.count, 2);
    assert.equal(standaloneParsed.safetyAudit.stage3.count, 1);
    assert.equal(standaloneParsed.safetyAudit.rateLimit429.count, 1);

    // 2. Standalone `safety-audit` markdown output on directory
    const standaloneMdOut = execFileSync(
      process.execPath,
      [BENCHMARK_SCRIPT, "safety-audit", logsDir],
      { encoding: "utf8" },
    );
    assert.match(standaloneMdOut, /## Safety Monitor Audit/);
    assert.match(standaloneMdOut, /305,000 chars/);

    // 3. `analyze` with repeatable --safety-logs and --json
    const analyzeWithAuditJson = execFileSync(
      process.execPath,
      [
        BENCHMARK_SCRIPT,
        "analyze",
        brainDir,
        "--safety-logs",
        lsLogPath,
        "--safety-logs",
        cliLogPath,
        "--json",
      ],
      { encoding: "utf8" },
    );
    const analyzeWithAuditParsed = JSON.parse(analyzeWithAuditJson);
    assert.equal(analyzeWithAuditParsed.sessions, 1);
    assert.equal(analyzeWithAuditParsed.safetyAudit.stage2.count, 2);
    assert.equal(analyzeWithAuditParsed.safetyAudit.stage3.count, 1);

    // 4. `analyze` markdown with --safety-logs
    const analyzeWithAuditMd = execFileSync(
      process.execPath,
      [BENCHMARK_SCRIPT, "analyze", brainDir, "--safety-logs", logsDir],
      { encoding: "utf8" },
    );
    assert.match(analyzeWithAuditMd, /# agy-fast Transcript Benchmark/);
    assert.match(analyzeWithAuditMd, /## Safety Monitor Audit/);

    // 5. Existing `analyze` WITHOUT --safety-logs remains 100% backward-compatible (no safetyAudit key)
    const plainAnalyzeJson = execFileSync(
      process.execPath,
      [BENCHMARK_SCRIPT, "analyze", brainDir, "--json"],
      { encoding: "utf8" },
    );
    const plainParsed = JSON.parse(plainAnalyzeJson);
    assert.equal(plainParsed.sessions, 1);
    assert.equal("safetyAudit" in plainParsed, false);
  });
});
