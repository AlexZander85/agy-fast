import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { runChecks } from "../src/tools/run-checks.js";
import {
  detectMaskedRunnerFailure,
  formatCompactCommandOutput,
} from "../src/utils/output-filter.js";
import { tryBuildShapeDigest } from "../src/utils/shape-digest.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-wave-a-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("Wave A: shape digest, masked runner verdict, and cross-query dedup", () => {
  it("digests oversized JSON arrays by dominant schema + rare outliers and numeric extremes", () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({
      id: i,
      status: i === 33 ? "error" : i === 61 ? "timeout" : "ok",
      region: "us-east",
      latencyMs: i === 61 ? 9400 : 12 + (i % 5),
    }));
    const raw = JSON.stringify(rows, null, 2);
    assert.ok(raw.length > 2000);

    const digest = tryBuildShapeDigest(raw, 900, 900);
    assert.ok(digest !== null, "Expected JSON array digest");
    assert.ok(digest.length <= 900);
    assert.ok(Buffer.byteLength(digest, "utf8") <= 900);
    assert.match(digest, /\[json-digest: 80 items;/);
    assert.match(digest, /status="ok" \(78\/80\)/);
    assert.match(digest, /#33:.*"status":"error"/);
    assert.match(digest, /#61:.*"status":"timeout"/);

    // Numeric extremes without categorical skew (and skipping monotonic id 0..49)
    const metricRows = Array.from({ length: 50 }, (_, i) => ({
      id: i,
      latencyMs: i === 17 ? 1 : i === 41 ? 8888 : 50,
    }));
    const metricRaw = JSON.stringify(metricRows, null, 2);
    const metricDigest = tryBuildShapeDigest(metricRaw, 700, 700);
    assert.ok(metricDigest !== null, "Expected numeric extreme digest");
    assert.match(metricDigest, /latencyMs=\[1\.\.8888\]/);
    assert.doesNotMatch(metricDigest, /id=\[0\.\.49\]/);
    assert.match(metricDigest, /#17:/);
    assert.match(metricDigest, /#41:/);
  });

  it("clusters noisy Drain-like logs and surfaces rare mid-log anomalies while skipping diffs", () => {
    const logLines: string[] = [];
    for (let i = 1; i <= 220; i++) {
      if (i === 110) {
        logLines.push(
          "2026-12-13T10:15:01.000Z ERROR Database connection refused on primary-db-01",
        );
      } else if (i === 165) {
        logLines.push(
          "2026-12-13T10:15:42.500Z WARN Circuit breaker opened for billing-service",
        );
      } else {
        logLines.push(
          `2026-12-13T10:15:${String(i % 60).padStart(2, "0")}.${String(i % 999).padStart(3, "0")}Z INFO GET /api/health req=550e8400-e29b-41d4-a716-44665544${String(i).padStart(4, "0")} status=200 latency=${10 + (i % 15)}ms`,
        );
      }
    }
    const raw = logLines.join("\n");
    const digest = tryBuildShapeDigest(raw, 1200, 1200);
    assert.ok(digest !== null, "Expected Drain log digest");
    assert.ok(digest.length <= 1200);
    assert.ok(Buffer.byteLength(digest, "utf8") <= 1200);
    assert.match(digest, /\[log-digest: 220 lines -> 1 repeated template \(218 lines\), 2 rare\]/);
    assert.match(digest, /\(x218\)/);
    assert.match(digest, /L110:.*Database connection refused on primary-db-01/);
    assert.match(digest, /L165:.*Circuit breaker opened for billing-service/);

    // Unified diffs must NEVER be Drain-clustered
    const diffLines = [
      "diff --git a/src/a.ts b/src/a.ts",
      "@@ -1,30 +1,30 @@",
      ...Array.from({ length: 40 }, (_, i) => `+const item${i} = ${i};`),
    ].join("\n");
    assert.equal(tryBuildShapeDigest(diffLines, 400, 400), null);

    // Strict UTF-8 maxBytes < maxChars guard (CJK lines)
    const cjkLog = Array.from({ length: 60 }, (_, i) =>
      i === 30
        ? "ERROR 致命错误 数据库连接中断 999"
        : `INFO 处理请求编号 ${i} 耗时 ${i}ms 状态 200`,
    ).join("\n");
    const cjkDigest = tryBuildShapeDigest(cjkLog, 900, 450);
    if (cjkDigest !== null) {
      assert.ok(Buffer.byteLength(cjkDigest, "utf8") <= 450);
    }

    // Compact failure output with no error: markers uses Drain digest instead of blind tail
    const noiseFail = Array.from({ length: 180 }, (_, i) =>
      i === 88
        ? "UNEXPECTED_ANOMALY_TOKEN_IN_MIDDLE_OF_STREAM"
        : `worker-${i % 4} processed batch ${i} in ${20 + (i % 9)}ms`,
    ).join("\n");
    const compactOut = formatCompactCommandOutput({
      stdout: noiseFail,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 900,
    });
    assert.ok(compactOut.length <= 900);
    assert.match(compactOut, /\[log-digest:/);
    assert.match(compactOut, /UNEXPECTED_ANOMALY_TOKEN_IN_MIDDLE_OF_STREAM/);
  });

  it("detects masked runner failures behind exit 0 with zero false positives on passing runs", () => {
    // True positives
    assert.deepEqual(detectMaskedRunnerFailure("ℹ tests 10\nℹ pass 8\nℹ fail 2\n", ""), {
      runner: "node:test",
      summary: "2 failed",
    });
    assert.deepEqual(
      detectMaskedRunnerFailure("====== 2 failed, 14 passed in 1.21s ======\n", ""),
      { runner: "pytest", summary: "2 failed" },
    );
    assert.deepEqual(
      detectMaskedRunnerFailure(" Tests  3 failed | 12 passed (15)\n", ""),
      { runner: "vitest/jest", summary: "3 failed" },
    );
    assert.deepEqual(
      detectMaskedRunnerFailure(
        "test result: FAILED. 5 passed; 1 failed; 0 ignored; 0 measured\n",
        "",
      ),
      { runner: "cargo test", summary: "1 failed" },
    );
    assert.deepEqual(
      detectMaskedRunnerFailure("--- FAIL: TestLoginFlow (0.02s)\nFAIL\tpkg/auth\t0.10s\n", ""),
      { runner: "go test", summary: "2 failed" },
    );
    assert.deepEqual(
      detectMaskedRunnerFailure("  4 passing (12ms)\n  2 failing\n", ""),
      { runner: "mocha", summary: "2 failing" },
    );
    assert.deepEqual(
      detectMaskedRunnerFailure("FAILED (failures=2)\n", ""),
      { runner: "unittest", summary: "2 failed" },
    );
    assert.deepEqual(
      detectMaskedRunnerFailure("12 examples, 3 failures\n", ""),
      { runner: "rspec", summary: "3 failures" },
    );
    assert.deepEqual(
      detectMaskedRunnerFailure("TAP version 13\n1..2\nok 1 - a\nnot ok 2 - b\n", ""),
      { runner: "TAP", summary: "1 not ok" },
    );

    // Zero false positives
    assert.equal(detectMaskedRunnerFailure("ℹ tests 10\nℹ pass 10\nℹ fail 0\n", ""), null);
    assert.equal(detectMaskedRunnerFailure("====== 0 failed, 14 passed in 0.5s ======\n", ""), null);
    assert.equal(detectMaskedRunnerFailure(" Tests  0 failed | 12 passed (12)\n", ""), null);
    assert.equal(
      detectMaskedRunnerFailure("test result: ok. 12 passed; 0 failed; 0 ignored\n", ""),
      null,
    );
    assert.equal(detectMaskedRunnerFailure("12 examples, 0 failures\n", ""), null);
    assert.equal(detectMaskedRunnerFailure("not ok 1 - just prose without tap header\n", ""), null);
    assert.equal(detectMaskedRunnerFailure("2 failing items in backlog note\n", ""), null);
  });

  it("catches masked exit-0 runner failures in run_checks and apply_edits(verify) and digests full-mode logs", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(
        path.join(dir, "broken.ts"),
        "export function add(a: number, b: number) {\n  return a - b;\n}\n",
        "utf8",
      );

      // 1. run_checks catches masked pytest failure (exit 0) and respects failFast
      const maskedScript =
        "console.log('broken.ts:2:1: error: wrong operator'); console.log('=== 1 failed, 3 passed in 0.2s ==='); process.exit(0);";
      const res = await runChecks({
        cwd: dir,
        failFast: true,
        concurrency: 1,
        commands: [
          {
            name: "masked-pytest",
            command: `"${process.execPath}" -e "${maskedScript}"`,
          },
          {
            name: "second-check",
            command: `"${process.execPath}" -e "console.log('should skip')"`,
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /0\/2 passed, 1 failed, 1 skipped \(failFast\)/);
      assert.match(res.text, /\[FAIL \(exit 0, masked pytest: 1 failed\)/);
      assert.match(res.text, /return a - b;/);

      // 2. run_checks compact mode uses shape digest on oversized noisy failing log (no error: prefix)
      const noisyCmd = `"${process.execPath}" -e "for(let i=1;i<=180;i++){console.log(i===90?'MID_LOG_ANOMALY_XYZ_90':'INFO 2026-12-13T10:00:00Z job '+i+' done in 12ms');} process.exit(1);"`;
      const compactNoisyRes = await runChecks({
        cwd: dir,
        maxChars: 1200,
        commands: [{ name: "noisy", command: noisyCmd }],
      });
      assert.match(compactNoisyRes.text, /\[log-digest:/);
      assert.match(compactNoisyRes.text, /MID_LOG_ANOMALY_XYZ_90/);

      // 3. apply_edits(verify) catches masked exit-0 runner failure and hydrates source
      const editRes = await runApplyEdits({
        cwd: dir,
        edits: [
          {
            path: "broken.ts",
            hunks: [{ target: "return a - b;", replacement: "return a * b;" }],
          },
        ],
        verify: `"${process.execPath}" -e "${maskedScript}"`,
      });
      assert.equal(editRes.isError, false);
      assert.match(editRes.text, /VERIFY FAIL \(exit 0, masked pytest: 1 failed\)/);
      assert.match(editRes.text, /return a \* b;/);
    });
  });

  it("deduplicates overlapping content lines across batch_search queries safely without dangling refs", async () => {
    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "src", "service.ts"),
        [
          "export function processOrderBillingPayment(orderId: string, currency: string) {",
          "  const validatedBillingPayload = validateOrderPayload(orderId, currency);",
          "  const settledBillingReceipt = submitBillingCharge(validatedBillingPayload);",
          "  return settledBillingReceipt;",
          "}",
          "export function uniqueHelper() {",
          "  return 'specialUniqueMarker';",
          "}",
          "}",
          // Long line (>200 chars) with two distinct tokens far apart
          `const longConfig = { alphaTokenTarget: "firstValue", padding: "${"x".repeat(220)}", omegaTokenTarget: "secondValue" };`,
        ].join("\n") + "\n",
        "utf8",
      );

      // 1. Under budget pressure, overlapping multi-line matches across different path scopes
      // (`src` vs `.`) collapse into `[same as Query 1: ...]` to save budget and avoid truncation
      const dedupRes = await runBatchSearch({
        cwd: dir,
        maxChars: 550,
        queries: [
          { type: "text", pattern: "Billing", path: "src" },
          { type: "regex", pattern: "Billing|specialUniqueMarker" },
        ],
      });
      assert.equal(dedupRes.isError, false);
      assert.ok(dedupRes.text.length <= 550);
      assert.match(dedupRes.text, /## Query 1[\s\S]*processOrderBillingPayment/);
      assert.match(dedupRes.text, /## Query 2[\s\S]*\[same as Query 1: L1-L4\]/);
      assert.match(dedupRes.text, /## Query 2[\s\S]*specialUniqueMarker/);

      // 1b. Small self-contained batches that already fit maxChars remain verbatim
      const smallVerbatimRes = await runBatchSearch({
        cwd: dir,
        queries: [
          { type: "text", pattern: "Billing", path: "src" },
          { type: "regex", pattern: "Billing|specialUniqueMarker" },
        ],
      });
      assert.doesNotMatch(smallVerbatimRes.text, /\[same as Query 1:/);

      // 2. Short 1-line duplicate (`}`) must NOT be expanded into a longer `[same as ...]` ref
      const shortRes = await runBatchSearch({
        cwd: dir,
        maxChars: 500,
        queries: [
          { type: "text", pattern: "}" },
          { type: "regex", pattern: "^\\}$" },
        ],
      });
      assert.doesNotMatch(shortRes.text, /\[same as Query 1: L9\]/);

      // 3. Long line with different snippet windows around distinct matches must NOT collapse
      const longRes = await runBatchSearch({
        cwd: dir,
        maxChars: 500,
        queries: [
          { type: "text", pattern: "alphaTokenTarget" },
          { type: "text", pattern: "omegaTokenTarget" },
        ],
      });
      assert.match(longRes.text, /alphaTokenTarget/);
      assert.match(longRes.text, /omegaTokenTarget/);
      assert.doesNotMatch(longRes.text, /\[same as Query 1:/);

      // 4. Dangling-ref safety: if Query 1 is truncated by tight maxChars, Query 2 must NOT reference it
      const bigLines = Array.from(
        { length: 45 },
        (_, i) => `export const repeatedBillingRecord_${i} = "payload_${"z".repeat(45)}_${i}";`,
      ).join("\n");
      await fs.writeFile(path.join(dir, "src", "big.ts"), bigLines + "\n", "utf8");
      const tightRes = await runBatchSearch({
        cwd: dir,
        maxChars: 900,
        queries: [
          { type: "text", pattern: "repeatedBillingRecord_", path: "src/big.ts" },
          { type: "text", pattern: "repeatedBillingRecord_40", path: "src/big.ts" },
        ],
      });
      assert.ok(tightRes.text.length <= 900);
      assert.doesNotMatch(tightRes.text, /\[same as Query 1:/);
      assert.match(tightRes.text, /repeatedBillingRecord_40/);
    });
  });
});
