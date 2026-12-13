import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { runReadSlices } from "../src/tools/read-slices.js";
import { runBatchSearch } from "../src/tools/batch-search.js";
import {
  internRepeatedPaths,
  pruneLowSignalLines,
} from "../src/utils/compact-wire.js";

describe("compact-wire", () => {
  describe("pruneLowSignalLines", () => {
    it("is a no-op when lines < 16 or already within targetMaxChars", () => {
      const shortLines = Array.from({ length: 15 }, (_, i) => `  const pad_${i} = "aaaa aaaa aaaa";`);
      const shortRes = pruneLowSignalLines(shortLines, 50);
      assert.equal(shortRes.pruned, false);
      assert.deepEqual(shortRes.lines, shortLines);

      const underBudget = Array.from({ length: 20 }, (_, i) => `  const v${i} = 1;`);
      const totalChars = underBudget.join("\n").length;
      const fitRes = pruneLowSignalLines(underBudget, totalChars);
      assert.equal(fitRes.pruned, false);
      assert.deepEqual(fitRes.lines, underBudget);
    });

    it("preserves signatures, control-flow/exits, annotations, boundary lines, and adjacent braces while eliding boilerplate", () => {
      const lines = [
        "export async function reconcileOrders(batch: Order[]): Promise<number> {",
        "  const startedAt = Date.now();",
        "  let processed = 0;",
        ...Array.from({ length: 12 }, (_, i) => `  const padA_${i} = "aaaa aaaa aaaa aaaa aaaa";`),
        "  if (batch.length === 0) {",
        '    throw new Error("empty batch");',
        "  }",
        "",
        ...Array.from({ length: 12 }, (_, i) => `  const padB_${i} = "bbbb bbbb bbbb bbbb bbbb";`),
        "  // INVARIANT: processed count matches non-empty entries",
        "  for (const item of batch) {",
        "    await persistItem(item);",
        "    assert(item.id.length > 0);",
        "  }",
        ...Array.from({ length: 10 }, (_, i) => `  const padC_${i} = "cccc cccc cccc cccc cccc";`),
        "  return processed;",
        "}",
      ];

      const origText = lines.join("\n");
      const targetMaxChars = Math.floor(origText.length * 0.45);
      const res = pruneLowSignalLines(lines, targetMaxChars);
      const outText = res.lines.join("\n");

      assert.equal(res.pruned, true);
      assert.ok(outText.length < origText.length);
      assert.ok(Buffer.byteLength(outText, "utf8") < Buffer.byteLength(origText, "utf8"));

      // Keystones preserved
      assert.ok(res.lines.includes(lines[0]!));
      assert.ok(res.lines.includes(lines[1]!));
      assert.ok(res.lines.includes(lines[2]!));
      assert.ok(res.lines.includes("  if (batch.length === 0) {"));
      assert.ok(res.lines.includes('    throw new Error("empty batch");'));
      assert.ok(res.lines.includes("  }"));
      assert.ok(res.lines.includes("  // INVARIANT: processed count matches non-empty entries"));
      assert.ok(res.lines.includes("  for (const item of batch) {"));
      assert.ok(res.lines.includes("    await persistItem(item);"));
      assert.ok(res.lines.includes("    assert(item.id.length > 0);"));
      assert.ok(res.lines.includes("  return processed;"));
      assert.ok(res.lines.includes("}"));

      // Boilerplate collapsed into elision marker
      assert.match(outText, /  … \d+ low-signal lines elided …/);
    });

    it("ranks high-entropy logic lines above repetitive low-entropy boilerplate", () => {
      const highSignalLine =
        "  const digest = computeHmacSha256(signingSecret, canonicalPayload, requestNonce, timestampMs);";
      const lines = [
        "function processPayload() {",
        "  const init = 1;",
        "  const state = 2;",
        ...Array.from({ length: 10 }, () => '  pad("x x x x x x x x x x x x");'),
        highSignalLine,
        ...Array.from({ length: 10 }, () => '  pad("y y y y y y y y y y y y");'),
        "  return state;",
        "}",
      ];

      // Give enough room for keystones + elision markers + the single high-signal line
      const res = pruneLowSignalLines(lines, 320);
      assert.equal(res.pruned, true);
      assert.ok(
        res.lines.includes(highSignalLine),
        `Expected high-entropy line to be kept:\n${res.lines.join("\n")}`,
      );
      assert.match(res.lines.join("\n"), /low-signal lines elided/);
    });

    it("enforces strict shorter-than-original invariant when all lines are keystones or blank", () => {
      const allKeystones = Array.from(
        { length: 20 },
        (_, i) => `export function fn_${i}(x: number) { return x + ${i}; }`,
      );
      const ksRes = pruneLowSignalLines(allKeystones, 100);
      assert.equal(ksRes.pruned, false);
      assert.deepEqual(ksRes.lines, allKeystones);

      // Runs of 3 short blank lines are cheaper verbatim than a 31-char marker
      const tinyBlanks = [
        "function a() {",
        "  if (x) {",
        "    return 1;",
        "",
        "",
        "",
        "  if (y) {",
        "",
        "",
        "",
        "  if (z) {",
        "",
        "",
        "",
        "  return 2;",
        "}",
      ];
      const blankRes = pruneLowSignalLines(tinyBlanks, 40);
      assert.equal(blankRes.pruned, false);
      assert.deepEqual(blankRes.lines, tinyBlanks);
    });

    it("preserves numbered slice prefixes while scoring and protecting underlying code", () => {
      const raw = [
        " 1: export class Engine {",
        " 2:   start() {",
        " 3:     const boot = true;",
        ...Array.from(
          { length: 14 },
          (_, i) => `${String(i + 4).padStart(2, " ")}:     const filler_${i} = "zzzz zzzz zzzz zzzz";`,
        ),
        "18:     if (!boot) {",
        '19:       throw new Error("boot failed");',
        "20:     }",
        "21:     return boot;",
        "22:   }",
        "23: }",
      ];
      const res = pruneLowSignalLines(raw, 280);
      assert.equal(res.pruned, true);
      const out = res.lines.join("\n");
      assert.ok(out.length < raw.join("\n").length);
      assert.match(out, /18:     if \(!boot\) \{/);
      assert.match(out, /19:       throw new Error\("boot failed"\);/);
      assert.match(out, /21:     return boot;/);
      assert.match(out, /  … \d+ low-signal lines elided …/);
    });
  });

  describe("internRepeatedPaths", () => {
    it("activates when net UTF-8 byte savings >= 15% and strictly shrinks output", () => {
      const lines = Array.from(
        { length: 12 },
        (_, i) => `packages/workspace/services/billing/handlers/handler_${i}.ts`,
      );
      const input = lines.join("\n");
      const res = internRepeatedPaths(input);

      assert.equal(res.interned, true);
      assert.ok(
        res.text.startsWith("[paths: @1=packages/workspace/services/billing/handlers/]\n"),
        res.text,
      );
      assert.match(res.text, /@1\/handler_0\.ts/);
      assert.match(res.text, /@1\/handler_11\.ts/);
      const inBytes = Buffer.byteLength(input, "utf8");
      const outBytes = Buffer.byteLength(res.text, "utf8");
      assert.ok(outBytes < inBytes);
      assert.ok((inBytes - outBytes) / inBytes >= 0.15);

      // Idempotent on already-interned text
      const second = internRepeatedPaths(res.text);
      assert.equal(second.interned, false);
      assert.equal(second.text, res.text);
    });

    it("stays no-op below 15% savings, with URLs, absolute paths, @N/ tokens, or short/unique paths", () => {
      // Below 15% savings (lots of prose, only 3 occurrences)
      const proseHeavy = [
        "packages/core/src/utils/alpha.ts",
        "packages/core/src/utils/beta.ts",
        "packages/core/src/utils/gamma.ts",
        "x".repeat(600),
      ].join("\n");
      const proseRes = internRepeatedPaths(proseHeavy);
      assert.equal(proseRes.interned, false);
      assert.equal(proseRes.text, proseHeavy);

      // URLs only
      const urlsOnly = Array.from(
        { length: 10 },
        (_, i) => `https://example.com/packages/workspace/services/billing/item_${i}.json`,
      ).join("\n");
      const urlRes = internRepeatedPaths(urlsOnly);
      assert.equal(urlRes.interned, false);
      assert.equal(urlRes.text, urlsOnly);

      // Already-interned @1/ tokens
      const alreadyInterned = Array.from(
        { length: 10 },
        (_, i) => `@1/packages/workspace/services/billing/item_${i}.ts`,
      ).join("\n");
      const internedRes = internRepeatedPaths(alreadyInterned);
      assert.equal(internedRes.interned, false);
      assert.equal(internedRes.text, alreadyInterned);

      // Unique paths (no prefix repeated >= 3 times)
      const uniquePaths = [
        "alpha/service/handlers/one/file.ts",
        "beta/service/handlers/two/file.ts",
        "gamma/service/handlers/three/file.ts",
        "delta/service/handlers/four/file.ts",
      ].join("\n");
      const uniqueRes = internRepeatedPaths(uniquePaths);
      assert.equal(uniqueRes.interned, false);
      assert.equal(uniqueRes.text, uniquePaths);

      // Short prefix (< 14 chars) or single-slash prefix
      const shortPrefix = Array.from({ length: 10 }, (_, i) => `src/a/file_${i}.ts`).join("\n");
      const shortRes = internRepeatedPaths(shortPrefix);
      assert.equal(shortRes.interned, false);
      assert.equal(shortRes.text, shortPrefix);
    });

    it("preserves URLs untouched when relative paths with the same suffix are interned and caps aliases at 6", () => {
      const dirs = Array.from(
        { length: 8 },
        (_, d) => `service_${d}/workspace/domain/internal/handlers/`,
      );
      const lines: string[] = [
        "https://docs.example.com/service_0/workspace/domain/internal/handlers/spec.md",
      ];
      for (const dir of dirs) {
        for (let f = 0; f < 4; f++) {
          lines.push(`${dir}file_${f}.ts`);
        }
      }
      const input = lines.join("\n");
      const res = internRepeatedPaths(input);
      assert.equal(res.interned, true);
      // URL must stay verbatim
      assert.ok(
        res.text.includes(
          "https://docs.example.com/service_0/workspace/domain/internal/handlers/spec.md",
        ),
      );
      // At most 6 aliases (@1..@6), never @7
      assert.match(res.text, /@6=/);
      assert.doesNotMatch(res.text, /@7=/);
      assert.ok(Buffer.byteLength(res.text, "utf8") < Buffer.byteLength(input, "utf8"));
    });
  });

  describe("integration with runReadSlices and runBatchSearch", () => {
    let tmpDir: string;

    before(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-compact-wire-"));
    });

    after(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it("prunes oversized read_slices block preserving keystones while leaving under-budget slices verbatim", async () => {
      const fileLines = [
        "export function validateAndCompute(input: number): number {",
        "  const initial = input;",
        "  let accumulator = 0;",
        ...Array.from(
          { length: 40 },
          (_, i) => `  const boilerplate_row_${i} = "aaaa aaaa aaaa aaaa aaaa aaaa aaaa";`,
        ),
        "  if (initial < 0) {",
        '    throw new Error("negative input not allowed");',
        "  }",
        ...Array.from(
          { length: 40 },
          (_, i) => `  const trailing_pad_${i} = "bbbb bbbb bbbb bbbb bbbb bbbb bbbb";`,
        ),
        "  return accumulator + initial;",
        "}",
      ];
      await fs.writeFile(path.join(tmpDir, "oversized.ts"), fileLines.join("\n"), "utf8");

      // Tight maxChars -> triggers entropy pruning on oversized slice
      const tight = await runReadSlices({
        cwd: tmpDir,
        slices: [{ path: "oversized.ts", ranges: [[1, fileLines.length]] }],
        maxChars: 1_200,
      });
      assert.equal(tight.isError, false);
      assert.ok(tight.text.length <= 1_200, `Expected <= 1200 chars, got ${tight.text.length}`);
      assert.ok(Buffer.byteLength(tight.text, "utf8") <= 8_800);
      assert.match(tight.text, /## Slice: oversized\.ts/);
      assert.match(tight.text, /--- L1-L88 \(of 88\) ---/);
      assert.match(tight.text, /export function validateAndCompute/);
      assert.match(tight.text, /if \(initial < 0\)/);
      assert.match(tight.text, /throw new Error\("negative input not allowed"\)/);
      assert.match(tight.text, /return accumulator \+ initial;/);
      assert.match(tight.text, /low-signal lines elided/);

      // Normal under-budget slice -> 100% verbatim (no elision, no path interning)
      const normal = await runReadSlices({
        cwd: tmpDir,
        slices: [{ path: "oversized.ts", ranges: [[1, 10]] }],
      });
      assert.equal(normal.isError, false);
      assert.doesNotMatch(normal.text, /low-signal lines elided/);
      assert.doesNotMatch(normal.text, /^\[paths:/);
      assert.match(normal.text, / 1: export function validateAndCompute/);
      assert.match(normal.text, /10:   const boilerplate_row_6 =/);
    });

    it("interns repeated deep paths on budget overflow in batch_search glob results", async () => {
      const deepDir = path.join(
        tmpDir,
        "packages",
        "workspace",
        "services",
        "payments",
        "internal",
        "handlers",
      );
      await fs.mkdir(deepDir, { recursive: true });
      for (let i = 0; i < 35; i++) {
        await fs.writeFile(
          path.join(deepDir, `payment_handler_${String(i).padStart(2, "0")}.ts`),
          `export const id = ${i};\n`,
          "utf8",
        );
      }

      const res = await runBatchSearch({
        cwd: tmpDir,
        queries: [{ type: "glob", pattern: "packages/**/*.ts", maxResults: 50 }],
        maxChars: 1_000,
      });
      assert.equal(res.isError, false);
      assert.ok(res.text.length <= 1_000, `Expected <= 1000 chars, got ${res.text.length}`);
      assert.ok(
        res.text.startsWith("[paths: @1=packages/workspace/services/payments/internal/handlers/]\n"),
        res.text,
      );
      assert.match(res.text, /@1\/payment_handler_00\.ts/);
    });

    it("interns repeated deep paths in read_slices when multi-file slices overflow budget", async () => {
      const deepSliceDir = path.join(
        tmpDir,
        "packages",
        "workspace",
        "features",
        "invoicing",
        "internal",
        "controllers",
      );
      await fs.mkdir(deepSliceDir, { recursive: true });
      const sliceReqs: Array<{ path: string; ranges: Array<[number, number]> }> = [];
      for (let i = 0; i < 14; i++) {
        const rel = `packages/workspace/features/invoicing/internal/controllers/ctrl_${String(i).padStart(2, "0")}.ts`;
        await fs.writeFile(path.join(tmpDir, rel), `export const c${i} = ${i};\n`, "utf8");
        sliceReqs.push({ path: rel, ranges: [[1, 1]] });
      }

      const res = await runReadSlices({
        cwd: tmpDir,
        slices: sliceReqs,
        maxChars: 1_400,
      });
      assert.equal(res.isError, false);
      assert.ok(res.text.length <= 1_400, `Expected <= 1400 chars, got ${res.text.length}`);
      assert.ok(
        res.text.startsWith("[paths: @1=packages/workspace/features/invoicing/internal/controllers/]\n"),
        res.text,
      );
      assert.match(res.text, /## Slice: @1\/ctrl_00\.ts/);
      assert.match(res.text, /## Slice: @1\/ctrl_13\.ts/);
      assert.doesNotMatch(res.text, /\[truncated: showed/);
    });
  });
});
