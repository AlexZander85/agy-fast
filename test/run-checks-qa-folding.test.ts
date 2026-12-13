import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { isStandardTestLintCommand, runChecks } from "../src/tools/run-checks.js";
import {
  formatCompactCommandOutput,
  formatCompactCommandOutputWithMeta,
  hasExitZeroWarnings,
} from "../src/utils/output-filter.js";

describe("run_checks QA verdict compaction & full-mode auto-folding", () => {
  const nodeBin = JSON.stringify(process.execPath);

  it("preserves up to 4 compact unique QA verdict lines (<=360 chars) in compact mode while keeping standard runners 1-line", () => {
    // 1. Custom QA script with PASS / WARN / SCORE / VERDICT preserves all 4 compact lines
    const qaStdout = [
      "Launching headless probe on 12 routes...",
      "Hydrating fixtures...",
      "PASS: home & pricing layout clean",
      "WARN: modal focus trap latency 140ms",
      "SCORE: 94/100",
      "VERDICT: GREEN (11 pass, 1 warn)",
      "Cleanup complete.",
    ].join("\n");

    const qaCompact = formatCompactCommandOutputWithMeta({
      stdout: qaStdout,
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 500,
    });
    const qaLines = qaCompact.text.split("\n");
    assert.equal(qaCompact.truncated, false);
    assert.equal(qaLines.length, 4, `Expected 4 verdict lines, got:\n${qaCompact.text}`);
    assert.ok(qaCompact.text.length <= 360, `Expected <=360 chars, got ${qaCompact.text.length}`);
    assert.equal(qaLines[0], "PASS: home & pricing layout clean");
    assert.equal(qaLines[1], "WARN: modal focus trap latency 140ms");
    assert.equal(qaLines[2], "SCORE: 94/100");
    assert.equal(qaLines[3], "VERDICT: GREEN (11 pass, 1 warn)");

    // 2. Custom QA script with >4 verdict lines and duplicates prioritizes WARN/RED/SCORE/VERDICT and caps at 4 unique lines
    const manyVerdicts = [
      "PASS: module-01 ok",
      "PASS: module-01 ok",
      "PASS: module-02 ok",
      "PASS: module-03 ok",
      "PASS: module-04 ok",
      "WARN: module-05 slow frame (44 fps)",
      "RED: module-06 missing touch target",
      "PASS: module-07 ok",
      "SCORE: 89/100",
      "VERDICT: 5 GREEN, 1 WARN, 1 RED",
    ].join("\n");
    const prioritized = formatCompactCommandOutput({
      stdout: manyVerdicts,
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 500,
    });
    const pLines = prioritized.split("\n");
    assert.equal(pLines.length, 4, `Expected 4 lines, got:\n${prioritized}`);
    assert.ok(prioritized.length <= 360);
    assert.deepEqual(pLines, [
      "WARN: module-05 slow frame (44 fps)",
      "RED: module-06 missing touch target",
      "SCORE: 89/100",
      "VERDICT: 5 GREEN, 1 WARN, 1 RED",
    ]);

    // 3. Oversized 4 QA verdict lines water-fill cleanly within <=360 chars without losing SCORE/VERDICT
    const oversizedQa = [
      `PASS: checked 120 routes across desktop and mobile viewports ${"a".repeat(170)}`,
      `WARN: slow layout shift detected on checkout summary widget ${"b".repeat(170)}`,
      "SCORE: 92/100",
      "VERDICT: GREEN",
    ].join("\n");
    const fittedQa = formatCompactCommandOutput({
      stdout: oversizedQa,
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 500,
    });
    assert.ok(fittedQa.length <= 360, `Expected <=360 chars, got ${fittedQa.length}`);
    assert.equal(fittedQa.split("\n").length, 4);
    assert.match(fittedQa, /^SCORE: 92\/100$/m);
    assert.match(fittedQa, /^VERDICT: GREEN$/m);

    // 4. Key-value count summary lines from a custom audit script are preserved
    const kvAudit = [
      "Starting custom asset audit...",
      "checked: 42 files",
      "errors: 0",
      "warnings: 1",
      "score: 97/100",
    ].join("\n");
    const kvCompact = formatCompactCommandOutput({
      stdout: kvAudit,
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 500,
    });
    assert.deepEqual(kvCompact.split("\n"), [
      "checked: 42 files",
      "errors: 0",
      "warnings: 1",
      "score: 97/100",
    ]);

    // 5. Standard recognized runners (vitest, tsc, jest, pytest, cargo, eslint, node --test) stay strictly 1-line
    const standardOutputs: Array<{ label: string; stdout: string; expectMatch: RegExp }> = [
      {
        label: "vitest",
        stdout: [
          " ✓ test/a.test.ts (12 tests) 45ms",
          " ✓ test/b.test.ts (30 tests) 98ms",
          " Test Files  2 passed (2)",
          "      Tests  42 passed (42)",
          "   Duration  1.20s",
        ].join("\n"),
        expectMatch: /^Test Files  2 passed \(2\) \| Tests  42 passed \(42\)$/,
      },
      {
        label: "tsc-empty",
        stdout: "",
        expectMatch: /^OK$/,
      },
      {
        label: "tsc-zero-errors",
        stdout: "Found 0 errors.\n",
        expectMatch: /^Found 0 errors\.$/,
      },
      {
        label: "pytest",
        stdout: "tests/test_app.py .... [100%]\n=== 18 passed in 0.42s ===\n",
        expectMatch: /^18 passed in 0\.42s$/,
      },
      {
        label: "cargo-test",
        stdout: "running 12 tests\ntest a::b ... ok\ntest result: ok. 12 passed; 0 failed; 0 ignored; finished in 0.05s\n",
        expectMatch: /^test result: ok\. 12 passed; 0 failed/,
      },
      {
        label: "node-test",
        stdout: "✔ ok (1ms)\nℹ tests 10\nℹ suites 0\nℹ pass 10\nℹ fail 0\nℹ duration_ms 14.2\n",
        expectMatch: /^tests 10 \| pass 10 \| fail 0$/,
      },
    ];
    for (const c of standardOutputs) {
      const out = formatCompactCommandOutput({
        stdout: c.stdout,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        maxChars: 500,
      });
      assert.ok(!out.includes("\n"), `${c.label} must stay 1-line, got:\n${out}`);
      assert.match(out, c.expectMatch, `${c.label}: got ${JSON.stringify(out)}`);
    }
  });

  it("classifies standard build/test/lint commands vs custom scripts and detects exit-0 warnings accurately", () => {
    for (const cmd of [
      "npx vitest run",
      "vitest run test/a.test.ts",
      "jest --ci",
      "pytest -q",
      "python -m pytest tests/",
      "uv run pytest",
      "cargo test",
      "cargo check --all-targets",
      "cargo clippy -- -D warnings",
      "npx tsc --noEmit",
      "tsc --noEmit",
      "npx eslint src/",
      "biome check .",
      "npm run check",
      "npm run check:pr",
      "npm test",
      "pnpm run typecheck",
      "node --test test/a.test.ts",
      `"C:\\Program Files\\nodejs\\node.exe" --test test/a.test.ts`,
      "CI=1 npx vitest run",
      "cd packages/app && npx vitest run",
    ]) {
      assert.equal(isStandardTestLintCommand(cmd), true, `Expected standard test/lint command: ${cmd}`);
    }

    for (const cmd of [
      "node scripts/qa-audit.mjs",
      "node packages/app/tools/arcade.mjs",
      `node -e "console.log('vitest passed')"`,
      "npm run qa",
      "npm run audit:games",
      "npm run build && node scripts/qa-audit.mjs",
      "python scripts/audit.py",
      "git status --short",
    ]) {
      assert.equal(isStandardTestLintCommand(cmd), false, `Expected custom/non-standard command: ${cmd}`);
    }

    assert.equal(hasExitZeroWarnings("Test Files 2 passed (2)\n0 warnings, 0 errors"), false);
    assert.equal(hasExitZeroWarnings("✔ emits warning on invalid json (1.1ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0"), false);
    assert.equal(hasExitZeroWarnings("Warnings: 0\nErrors: 0"), false);
    assert.equal(hasExitZeroWarnings("src/a.ts:12:5 warning TS6133: unused"), true);
    assert.equal(hasExitZeroWarnings("  12:5  warning  'x' is unused  no-unused-vars\n✖ 1 problem (0 errors, 1 warning)"), true);
    assert.equal(hasExitZeroWarnings("WARN: deprecated hook used"), true);
    assert.equal(hasExitZeroWarnings("12 passed, 2 warnings in 0.4s"), true);
    assert.equal(hasExitZeroWarnings("collected 0 items\nno tests ran in 0.01s"), true);
  });

  it("preserves custom QA verdict lines end-to-end in run_checks compact mode alongside 1-line standard runners", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-qa-compact-"));
    const prevSpill = process.env.AGY_FAST_SPILL;
    const prevNodeTestCtx = process.env.NODE_TEST_CONTEXT;
    process.env.AGY_FAST_SPILL = "off";
    delete process.env.NODE_TEST_CONTEXT;
    try {
      const qaScript = path.join(tmpDir, "qa-audit.mjs");
      await fs.writeFile(
        qaScript,
        [
          "console.log('Booting QA harness...');",
          "console.log('PASS: canvas render 60fps');",
          "console.log('WARN: mobile HUD spacing tight');",
          "console.log('SCORE: 93/100');",
          "console.log('VERDICT: GREEN');",
          "console.log('Done cleaning up.');",
        ].join("\n"),
        "utf8",
      );
      const passTestFile = path.join(tmpDir, "unit.test.mjs");
      await fs.writeFile(
        passTestFile,
        [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'test("adds numbers", () => { assert.equal(1 + 1, 2); });',
        ].join("\n"),
        "utf8",
      );

      const res = await runChecks({
        cwd: tmpDir,
        outputMode: "compact",
        commands: [
          { name: "qa-audit", command: `${nodeBin} ${JSON.stringify(qaScript)}` },
          { name: "unit-tests", command: `${nodeBin} --test ${JSON.stringify(passTestFile)}` },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /Checks: 2\/2 passed/);
      // Custom QA script preserves all 4 verdict lines
      assert.match(res.text, /PASS: canvas render 60fps/);
      assert.match(res.text, /WARN: mobile HUD spacing tight/);
      assert.match(res.text, /SCORE: 93\/100/);
      assert.match(res.text, /VERDICT: GREEN/);
      // Standard node --test stays 1-line
      const unitLine = res.text.split("\n").find((l) => l.includes("] unit-tests")) ?? "";
      assert.match(unitLine, /^- \[PASS \d+ms\] unit-tests \(.*\): tests 1 \| pass 1 \| fail 0$/);
    } finally {
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
      if (prevNodeTestCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = prevNodeTestCtx;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-folds passing warning-free test/lint commands in full mode ONLY on overflow, never folding warnings or failures", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-full-fold-"));
    const prevSpill = process.env.AGY_FAST_SPILL;
    const prevNodeTestCtx = process.env.NODE_TEST_CONTEXT;
    process.env.AGY_FAST_SPILL = "off";
    delete process.env.NODE_TEST_CONTEXT;
    try {
      // Fixture 1: Verbose passing warning-free `node --test` (~2.6 KB stdout)
      const cleanVerboseTest = path.join(tmpDir, "clean-verbose.test.mjs");
      await fs.writeFile(
        cleanVerboseTest,
        [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'for (let i = 1; i <= 35; i++) {',
          '  test(`passing spec number ${String(i).padStart(2, "0")} validates deterministic payload cleanly`, () => {',
          '    assert.equal(i > 0, true);',
          '  });',
          '}',
        ].join("\n"),
        "utf8",
      );

      // Fixture 2: Passing `node --test` that emits a real warning diagnostic
      const warnTest = path.join(tmpDir, "with-warning.test.mjs");
      await fs.writeFile(
        warnTest,
        [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'console.warn("WARN: DEPRECATED_API_MUST_STAY_VISIBLE in auth middleware");',
          'for (let i = 1; i <= 25; i++) {',
          '  test(`warn-bearing suite case ${String(i).padStart(2, "0")} verifies fallback behavior`, () => {',
          '    assert.equal(true, true);',
          '  });',
          '}',
        ].join("\n"),
        "utf8",
      );

      // Fixture 3: Small passing test for under-budget check
      const smallCleanTest = path.join(tmpDir, "small-clean.test.mjs");
      await fs.writeFile(
        smallCleanTest,
        [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'test("SMALL_UNDER_BUDGET_SPEC_VISIBLE", () => { assert.equal(2 + 2, 4); });',
        ].join("\n"),
        "utf8",
      );

      // Fixture 4: Custom QA script emitting detailed structured report (~1.1 KB)
      const qaReportScript = path.join(tmpDir, "qa-report.mjs");
      await fs.writeFile(
        qaReportScript,
        [
          'console.log("QA_REPORT_START_MARKER");',
          'for (let i = 1; i <= 18; i++) {',
          '  console.log(`CHECK_${String(i).padStart(2, "0")}: PASS route=/page-${i} lcp=${100 + i}ms`);',
          '}',
          'console.log("QA_REPORT_FINAL_VERDICT: SCORE 96/100 GREEN");',
        ].join("\n"),
        "utf8",
      );

      // Fixture 5: Failing command with rich diagnostics (~1.1 KB)
      const failScript = path.join(tmpDir, "failing-check.mjs");
      await fs.writeFile(
        failScript,
        [
          'console.error("FAIL_DIAG_HEAD: schema mismatch in checkout");',
          'for (let i = 1; i <= 16; i++) {',
          '  console.error(`FAIL_DETAIL_${String(i).padStart(2, "0")}: field_${i} expected string got number`);',
          '}',
          'console.error("FAIL_DIAG_TAIL: 16 schema violations found");',
          'process.exitCode = 1;',
        ].join("\n"),
        "utf8",
      );

      // Case A: Under budget in full mode -> NOTHING is folded!
      const underBudget = await runChecks({
        cwd: tmpDir,
        outputMode: "full",
        maxChars: 8_000,
        commands: [
          { name: "small-tests", command: `${nodeBin} --test ${JSON.stringify(smallCleanTest)}` },
          { name: "qa-report", command: `${nodeBin} ${JSON.stringify(qaReportScript)}` },
        ],
      });
      assert.equal(underBudget.isError, false);
      assert.doesNotMatch(underBudget.text, /\[full-mode auto-folded/);
      assert.match(underBudget.text, /## \[PASS\] small-tests/);
      assert.match(underBudget.text, /SMALL_UNDER_BUDGET_SPEC_VISIBLE/);
      assert.match(underBudget.text, /QA_REPORT_FINAL_VERDICT/);

      // Case B: Over budget in full mode (passing warning-free test + failing command) ->
      // passing warning-free test folds so the failing command survives 100% intact!
      const overWithFail = await runChecks({
        cwd: tmpDir,
        outputMode: "full",
        maxChars: 2_200,
        commands: [
          { name: "unit-tests", command: `${nodeBin} --test ${JSON.stringify(cleanVerboseTest)}` },
          { name: "schema-check", command: `${nodeBin} ${JSON.stringify(failScript)}` },
        ],
      });
      assert.equal(overWithFail.isError, false);
      assert.ok(overWithFail.text.length <= 2_200, `Exceeded 2200 chars: ${overWithFail.text.length}`);
      assert.match(
        overWithFail.text,
        /\[full-mode auto-folded 1 passing warning-free test\/lint command\(s\) to preserve remaining output\]/,
      );
      assert.match(overWithFail.text, /- \[PASS \d+ms\] unit-tests \(.*\): tests 35 \| pass 35 \| fail 0/);
      assert.doesNotMatch(overWithFail.text, /passing spec number 01/);
      // Failure output survived completely without middle truncation!
      assert.match(overWithFail.text, /FAIL_DIAG_HEAD: schema mismatch in checkout/);
      assert.match(overWithFail.text, /FAIL_DETAIL_08:/);
      assert.match(overWithFail.text, /FAIL_DIAG_TAIL: 16 schema violations found/);
      assert.doesNotMatch(overWithFail.text, /\[truncated: folded \d+ middle/);

      // Case C: Over budget in full mode (passing warning-free test + large custom QA output) ->
      // passing warning-free test folds so the custom QA output survives 100% intact!
      const overWithQa = await runChecks({
        cwd: tmpDir,
        outputMode: "full",
        maxChars: 2_200,
        commands: [
          { name: "unit-tests", command: `${nodeBin} --test ${JSON.stringify(cleanVerboseTest)}` },
          { name: "qa-report", command: `${nodeBin} ${JSON.stringify(qaReportScript)}` },
        ],
      });
      assert.equal(overWithQa.isError, false);
      assert.ok(overWithQa.text.length <= 2_200, `Exceeded 2200 chars: ${overWithQa.text.length}`);
      assert.match(
        overWithQa.text,
        /\[full-mode auto-folded 1 passing warning-free test\/lint command\(s\) to preserve remaining output\]/,
      );
      assert.match(overWithQa.text, /- \[PASS \d+ms\] unit-tests \(.*\): tests 35 \| pass 35 \| fail 0/);
      // Custom QA output survived completely intact!
      assert.match(overWithQa.text, /QA_REPORT_START_MARKER/);
      assert.match(overWithQa.text, /CHECK_09: PASS/);
      assert.match(overWithQa.text, /QA_REPORT_FINAL_VERDICT: SCORE 96\/100 GREEN/);
      assert.doesNotMatch(overWithQa.text, /\[truncated: folded \d+ middle/);

      // Case D: Over budget in full mode where passing test command HAS warnings -> NEVER folded!
      const overWithWarnings = await runChecks({
        cwd: tmpDir,
        outputMode: "full",
        maxChars: 2_000,
        commands: [
          { name: "warn-tests", command: `${nodeBin} --test ${JSON.stringify(warnTest)}` },
          { name: "qa-report", command: `${nodeBin} ${JSON.stringify(qaReportScript)}` },
        ],
      });
      assert.equal(overWithWarnings.isError, false);
      assert.ok(overWithWarnings.text.length <= 2_000, `Exceeded 2000 chars: ${overWithWarnings.text.length}`);
      assert.doesNotMatch(overWithWarnings.text, /\[full-mode auto-folded/);
      assert.match(overWithWarnings.text, /## \[PASS\] warn-tests/);
      assert.match(overWithWarnings.text, /WARN: DEPRECATED_API_MUST_STAY_VISIBLE/);

      // Case E: Mixed batch over budget (1 warning-free test + 1 warning-bearing test + 1 QA script) ->
      // ONLY the warning-free test folds (count = 1); warning-bearing test stays unfolded!
      const mixedOver = await runChecks({
        cwd: tmpDir,
        outputMode: "full",
        maxChars: 3_600,
        commands: [
          { name: "clean-tests", command: `${nodeBin} --test ${JSON.stringify(cleanVerboseTest)}` },
          { name: "warn-tests", command: `${nodeBin} --test ${JSON.stringify(warnTest)}` },
          { name: "qa-report", command: `${nodeBin} ${JSON.stringify(qaReportScript)}` },
        ],
      });
      assert.equal(mixedOver.isError, false);
      assert.ok(mixedOver.text.length <= 3_600, `Exceeded 3600 chars: ${mixedOver.text.length}`);
      assert.match(
        mixedOver.text,
        /\[full-mode auto-folded 1 passing warning-free test\/lint command\(s\) to preserve remaining output\]/,
      );
      assert.match(mixedOver.text, /- \[PASS \d+ms\] clean-tests \(.*\): tests 35 \| pass 35 \| fail 0/);
      assert.match(mixedOver.text, /## \[PASS\] warn-tests/);
      assert.match(mixedOver.text, /WARN: DEPRECATED_API_MUST_STAY_VISIBLE/);
      assert.match(mixedOver.text, /QA_REPORT_FINAL_VERDICT: SCORE 96\/100 GREEN/);

      // Case F: Failing standard test command NEVER folds on overflow
      const failingTest = path.join(tmpDir, "failing-unit.test.mjs");
      await fs.writeFile(
        failingTest,
        [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'for (let i = 1; i <= 25; i++) {',
          '  test(`pass before boom ${i}`, () => { assert.equal(i > 0, true); });',
          '}',
          'test("FAILING_STD_TEST_BOOM", () => { assert.equal(1, 2, "FAILING_STD_TEST_BOOM"); });',
        ].join("\n"),
        "utf8",
      );
      const failingStdOver = await runChecks({
        cwd: tmpDir,
        outputMode: "full",
        maxChars: 2_000,
        commands: [
          { name: "failing-unit", command: `${nodeBin} --test ${JSON.stringify(failingTest)}` },
          { name: "qa-report", command: `${nodeBin} ${JSON.stringify(qaReportScript)}` },
        ],
      });
      assert.equal(failingStdOver.isError, false);
      assert.doesNotMatch(failingStdOver.text, /\[full-mode auto-folded/);
      assert.match(failingStdOver.text, /## \[FAIL \(exit 1\)\] failing-unit/);
      assert.match(failingStdOver.text, /ERR_ASSERTION/);

      // Case G: With spill enabled, full-mode auto-folding persists raw folded test output to spill file
      const spillCacheDir = path.join(tmpDir, "spill-cache");
      const prevCacheDir = process.env.AGY_FAST_CACHE_DIR;
      const prevGeminiHome = process.env.GEMINI_HOME;
      process.env.AGY_FAST_CACHE_DIR = spillCacheDir;
      delete process.env.AGY_FAST_SPILL;
      delete process.env.GEMINI_HOME;
      try {
        const spillFold = await runChecks({
          cwd: tmpDir,
          outputMode: "full",
          maxChars: 2_400,
          commands: [
            { name: "unit-tests", command: `${nodeBin} --test ${JSON.stringify(cleanVerboseTest)}` },
            { name: "qa-report", command: `${nodeBin} ${JSON.stringify(qaReportScript)}` },
          ],
        });
        assert.equal(spillFold.isError, false);
        assert.ok(spillFold.text.length <= 2_400);
        assert.match(
          spillFold.text,
          /\[full-mode auto-folded 1 passing warning-free test\/lint command\(s\) to preserve remaining output\]/,
        );
        assert.match(spillFold.text, /QA_REPORT_FINAL_VERDICT: SCORE 96\/100 GREEN/);
        const spillMatch = /Full output saved: (.+?) \(/.exec(spillFold.text);
        assert.ok(spillMatch, `Expected spill footer when auto-folding occurred:\n${spillFold.text}`);
        const spillRaw = await fs.readFile(spillMatch[1]!, "utf8");
        assert.match(spillRaw, /passing spec number 01/);
        assert.match(spillRaw, /QA_REPORT_FINAL_VERDICT: SCORE 96\/100 GREEN/);
      } finally {
        if (prevCacheDir === undefined) delete process.env.AGY_FAST_CACHE_DIR;
        else process.env.AGY_FAST_CACHE_DIR = prevCacheDir;
        if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
        else process.env.GEMINI_HOME = prevGeminiHome;
      }
    } finally {
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
      if (prevNodeTestCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = prevNodeTestCtx;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
