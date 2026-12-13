import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { runChecks } from "../src/tools/run-checks.js";
import {
  PIPE_HELD_OPEN_NOTICE,
  runShellCommandAsync,
} from "../src/utils/exec-utils.js";
import {
  formatCompactCommandOutputWithMeta,
  isFailureSectionBoundary,
  shouldRestoreRaw,
  sliceSafeSurrogates,
  truncateLineCentered,
} from "../src/utils/output-filter.js";

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const HOOK_SCRIPT = path.resolve(process.cwd(), "dist", "session-start.mjs");

function runSessionStartHook(
  stdinText: string,
): Promise<{ code: number | null; stdout: string; stderr: string; durationMs: number }> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, AGY_FAST_AUTO_UPDATE: "off" };
    delete env.ANTIGRAVITY_LS_VERSION;
    delete env.ANTIGRAVITY_APP_DATA_DIR;
    delete env.AGY_FAST_HOST;
    delete env.AGY_FAST_EDITS_FORMAT;
    delete env.AGY_FAST_CACHE_DIR;
    delete env.NODE_USE_ENV_PROXY;
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ code, stdout, stderr, durationMs: Date.now() - start }),
    );
    child.stdin.end(stdinText);
  });
}

async function killPidFile(pidFile: string): Promise<void> {
  try {
    const raw = (await fs.readFile(pidFile, "utf8")).trim();
    const pid = Number.parseInt(raw, 10);
    if (Number.isFinite(pid) && pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited
      }
    }
  } catch {
    // No pidfile written
  }
}

describe("run-checks resilience, output-filter safety nets, and SessionStart resume gating", () => {
  it("A: resolves promptly on pipe-drain grace when a background child holds stdout open", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-pipe-grace-"));
    const pidFile1 = path.join(tmpDir, "holder1.pid");
    const pidFile2 = path.join(tmpDir, "holder2.pid");
    const pidFile3 = path.join(tmpDir, "holder3.pid");
    const holderScript = path.join(tmpDir, "spawn-holder.mjs");

    // Spawns a background sleeper inheriting stdout/stderr, writes its PID, prints marker, and exits immediately
    await fs.writeFile(
      holderScript,
      [
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        'import os from "node:os";',
        "const pidFile = process.argv[2];",
        "const exitCode = Number(process.argv[3] || 0);",
        'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {',
        "  cwd: os.tmpdir(),",
        '  stdio: ["ignore", 1, 2],',
        "  detached: true,",
        "  windowsHide: true,",
        "});",
        "child.unref();",
        'fs.writeFileSync(pidFile, String(child.pid || ""), "utf8");',
        'process.stdout.write("PARENT_EXITED_EARLY\\n");',
        "process.exit(exitCode);",
      ].join("\n"),
      "utf8",
    );

    const nodeBin = JSON.stringify(process.execPath);
    const scriptArg = JSON.stringify(holderScript);

    try {
      // 1. Direct runShellCommandAsync finishes well under 1500ms (not 5s) with pipeHeldOpen: true
      const start1 = Date.now();
      const directRes = await runShellCommandAsync(
        `${nodeBin} ${scriptArg} ${JSON.stringify(pidFile1)} 0`,
        {
          cwd: tmpDir,
          timeoutMs: 5_000,
          pipeDrainGraceMs: 120,
        },
      );
      const elapsed1 = Date.now() - start1;
      assert.equal(directRes.exitCode, 0);
      assert.equal(directRes.timedOut, false);
      assert.equal(directRes.pipeHeldOpen, true);
      assert.match(directRes.stdout, /PARENT_EXITED_EARLY/);
      assert.ok(
        elapsed1 < 1500,
        `Expected pipe-drain grace to resolve in <1500ms, got ${elapsed1}ms`,
      );

      // 2. runChecks (compact mode, exit 0) finishes promptly and surfaces PIPE_HELD_OPEN_NOTICE
      const start2 = Date.now();
      const passChecks = await runChecks({
        cwd: tmpDir,
        timeoutSec: 5,
        commands: [
          {
            name: "bg-pass",
            command: `${nodeBin} ${scriptArg} ${JSON.stringify(pidFile2)} 0`,
          },
        ],
      });
      const elapsed2 = Date.now() - start2;
      assert.equal(passChecks.isError, false);
      assert.ok(
        elapsed2 < 1500,
        `Expected runChecks compact PASS with held pipe to resolve in <1500ms, got ${elapsed2}ms`,
      );
      assert.ok(
        passChecks.text.includes(PIPE_HELD_OPEN_NOTICE),
        `Expected pipe-held-open notice in compact PASS output:\n${passChecks.text}`,
      );

      // 3. runChecks (compact mode, exit 1) also surfaces PIPE_HELD_OPEN_NOTICE
      const start3 = Date.now();
      const failChecks = await runChecks({
        cwd: tmpDir,
        timeoutSec: 5,
        commands: [
          {
            name: "bg-fail",
            command: `${nodeBin} ${scriptArg} ${JSON.stringify(pidFile3)} 1`,
          },
        ],
      });
      const elapsed3 = Date.now() - start3;
      assert.equal(failChecks.isError, false);
      assert.ok(
        elapsed3 < 1500,
        `Expected runChecks compact FAIL with held pipe to resolve in <1500ms, got ${elapsed3}ms`,
      );
      assert.ok(
        failChecks.text.includes(PIPE_HELD_OPEN_NOTICE),
        `Expected pipe-held-open notice in compact FAIL output:\n${failChecks.text}`,
      );

      // 4. Clean normal command does NOT set pipeHeldOpen or emit the notice
      const cleanRes = await runShellCommandAsync(
        `${nodeBin} -e "console.log('CLEAN_OK')"`,
        { cwd: tmpDir, timeoutMs: 5_000 },
      );
      assert.equal(cleanRes.exitCode, 0);
      assert.equal(cleanRes.pipeHeldOpen, undefined);
      const cleanChecks = await runChecks({
        cwd: tmpDir,
        commands: [{ name: "clean", command: `${nodeBin} -e "console.log('CLEAN_OK')"` }],
      });
      assert.equal(cleanChecks.text.includes(PIPE_HELD_OPEN_NOTICE), false);
    } finally {
      await Promise.all([
        killPidFile(pidFile1),
        killPidFile(pidFile2),
        killPidFile(pidFile3),
      ]);
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("B: terminal failure-section state machine protects captured stdout inside failures:/--- FAIL:/Traceback blocks", () => {
    // 1. Passing test lines mentioning AssertionError do NOT trip failure-section boundary
    assert.equal(
      isFailureSectionBoundary("✔ handles AssertionError cleanly (1ms)"),
      false,
    );
    assert.equal(isFailureSectionBoundary("failures:"), true);
    assert.equal(isFailureSectionBoundary("--- FAIL: TestAuth (0.01s)"), true);
    assert.equal(isFailureSectionBoundary("FAIL src/auth.test.ts"), true);
    assert.equal(isFailureSectionBoundary("FAILED (failures=1)"), true);
    assert.equal(
      isFailureSectionBoundary("Traceback (most recent call last):"),
      true,
    );
    assert.equal(
      isFailureSectionBoundary("  AssertionError [ERR_ASSERTION]: expected 1 to equal 2"),
      true,
    );

    // 2. Cargo test output: pre-failure passing tests fold, while captured stdout inside `failures:`
    //    that prints `... ok` and `PASS` lines is NEVER folded even outside the final 15 tail lines
    const cargoLog = [
      "running 9 tests",
      ...Array.from({ length: 7 }, (_, i) => `test suite::pre_ok_${i} ... ok`),
      "test suite::panicking_case ... FAILED",
      "",
      "failures:",
      "",
      "---- suite::panicking_case stdout ----",
      "test inner::captured_1 ... ok",
      "test inner::captured_2 ... ok",
      "test inner::captured_3 ... ok",
      "test inner::captured_4 ... ok",
      "PASS inner/captured_suite_a.test.ts",
      "PASS inner/captured_suite_b.test.ts",
      "PASS inner/captured_suite_c.test.ts",
      "PASS inner/captured_suite_d.test.ts",
      "✓ inner diagnostic checkmark line",
      "thread 'suite::panicking_case' panicked at 'assertion failed: left == right'",
      // Pad > 15 trailing lines so the captured stdout sits inside the foldable zone
      ...Array.from({ length: 18 }, (_, i) => `note: backtrace frame #${i}`),
      "test result: FAILED. 7 passed; 1 failed",
    ].join("\n");

    const cargoMeta = formatCompactCommandOutputWithMeta({
      stdout: cargoLog,
      stderr: "",
      exitCode: 101,
      timedOut: false,
      maxChars: 4000,
    });
    assert.equal(cargoMeta.collapsedLines, 8);
    assert.match(cargoMeta.text, /collapsed 8 build\/pass lines/);
    assert.match(cargoMeta.text, /test inner::captured_1 \.\.\. ok/);
    assert.match(cargoMeta.text, /test inner::captured_4 \.\.\. ok/);
    assert.match(cargoMeta.text, /PASS inner\/captured_suite_a\.test\.ts/);
    assert.match(cargoMeta.text, /PASS inner\/captured_suite_d\.test\.ts/);
    assert.match(cargoMeta.text, /✓ inner diagnostic checkmark line/);
    assert.match(cargoMeta.text, /panicked at 'assertion failed: left == right'/);

    // 3. Go test output: --- PASS lines before --- FAIL fold; --- PASS/PASS lines after --- FAIL stay intact
    const goLog = [
      ...Array.from({ length: 6 }, (_, i) => `--- PASS: TestBefore${i} (0.00s)`),
      "--- FAIL: TestBroken (0.02s)",
      "    --- PASS: inner_sub_1 (0.00s)",
      "    --- PASS: inner_sub_2 (0.00s)",
      "    --- PASS: inner_sub_3 (0.00s)",
      "    --- PASS: inner_sub_4 (0.00s)",
      "    auth_test.go:42: expected token to match",
      ...Array.from({ length: 18 }, (_, i) => `    extra failure detail ${i}`),
      "FAIL\tgithub.com/org/repo/auth\t0.04s",
    ].join("\n");

    const goMeta = formatCompactCommandOutputWithMeta({
      stdout: goLog,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 4000,
    });
    assert.equal(goMeta.collapsedLines, 6);
    assert.match(goMeta.text, /inner_sub_1/);
    assert.match(goMeta.text, /inner_sub_4/);
    assert.match(goMeta.text, /auth_test\.go:42: expected token to match/);
  });

  it("C: shouldRestoreRaw prevents non-empty raw output from collapsing to an empty string", () => {
    assert.equal(shouldRestoreRaw("", "raw output"), true);
    assert.equal(shouldRestoreRaw("   \n\t  ", "raw output"), true);
    assert.equal(shouldRestoreRaw("", "   \n  "), false);
    assert.equal(shouldRestoreRaw("kept", "raw output"), false);

    // 1. Raw failure output composed ONLY of normally-filtered noise lines + blank lines
    const noiseOnlyRaw = [
      "(node:4242) ExperimentalWarning: Custom loader hook is experimental",
      "(Use `node --trace-warnings ...` to show where the warning was created)",
      '{"level":30,"msg":"booting worker"}',
      "",
      "   ",
    ].join("\n");
    const restoredNoise = formatCompactCommandOutputWithMeta({
      stdout: noiseOnlyRaw,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 2000,
    });
    assert.ok(
      restoredNoise.text.trim().length > 0,
      "Noise-only non-empty raw failure output must never collapse to empty string",
    );
    assert.match(restoredNoise.text, /ExperimentalWarning/);
    assert.match(restoredNoise.text, /booting worker/);

    // 2. Tight budget on noise-only long output falls back to bounded slice within maxChars
    const longNoiseOnly = Array.from(
      { length: 40 },
      (_, i) => `{"level":30,"msg":"verbose noise entry #${i} ${"n".repeat(40)}"}`,
    ).join("\n");
    const restoredTight = formatCompactCommandOutputWithMeta({
      stdout: longNoiseOnly,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 300,
    });
    assert.ok(restoredTight.text.trim().length > 0);
    assert.ok(
      restoredTight.text.length <= 300,
      `Expected <= 300 chars, got ${restoredTight.text.length}`,
    );

    // 3. Failure output whose only visible line was ANSI-erased restores stripped raw text
    const erasedOnly = "FATAL_HIDDEN_BY_SPINNER\r\x1B[2K";
    const restoredErased = formatCompactCommandOutputWithMeta({
      stdout: erasedOnly,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 500,
    });
    assert.match(restoredErased.text, /FATAL_HIDDEN_BY_SPINNER/);
  });

  it("D: sliceSafeSurrogates and truncateLineCentered center matches and never split UTF-16 surrogates", async () => {
    // 1. Exhaustive boundary sweep of sliceSafeSurrogates across emoji + CJK
    const mixed = "a🚀🔥中文🎯b😀c";
    for (let s = 0; s <= mixed.length; s++) {
      for (let e = s; e <= mixed.length; e++) {
        const sliced = sliceSafeSurrogates(mixed, s, e);
        assert.equal(
          LONE_SURROGATE_RE.test(sliced),
          false,
          `sliceSafeSurrogates(${s}, ${e}) produced lone surrogate: ${JSON.stringify(sliced)}`,
        );
      }
    }

    // 2. 600-char ASCII line with match at offset 420 keeps match visible in centered window
    const longAscii = `${"a".repeat(420)}NEEDLE_AT_420${"b".repeat(167)}`;
    assert.equal(longAscii.length, 600);
    const centered = truncateLineCentered(longAscii, 120, 420, "NEEDLE_AT_420".length);
    assert.match(centered, /^\.\.\..*NEEDLE_AT_420.*\.\.\.$/);
    assert.ok(centered.length <= 126, `Expected ~120+6 chars, got ${centered.length}`);
    assert.equal(LONE_SURROGATE_RE.test(centered), false);

    // 3. 600+ char emoji/CJK surrogate-pair line with match past col 400
    const emojiLine = `${"🚀".repeat(210)}🎯SURROGATE_MATCH🎉${"🔥".repeat(120)}`;
    const matchIdx = emojiLine.indexOf("🎯SURROGATE_MATCH🎉");
    assert.ok(matchIdx >= 420);
    const emojiCentered = truncateLineCentered(
      emojiLine,
      100,
      matchIdx,
      "🎯SURROGATE_MATCH🎉".length,
    );
    assert.match(emojiCentered, /^\.\.\..*🎯SURROGATE_MATCH🎉.*\.\.\.$/);
    assert.equal(
      LONE_SURROGATE_RE.test(emojiCentered),
      false,
      "truncateLineCentered must never produce lone UTF-16 surrogates",
    );

    // 4. Prefix match keeps prefix truncation; end match drops trailing "..."; no matchIndex prefixes cleanly
    assert.match(
      truncateLineCentered(`EARLY_HIT ${"x".repeat(300)}`, 80, 0, 9),
      /^EARLY_HIT x+\.\.\.$/,
    );
    assert.match(
      truncateLineCentered(`${"x".repeat(300)}TAIL_HIT`, 80, 300, 8),
      /^\.\.\.x+TAIL_HIT$/,
    );
    assert.equal(
      LONE_SURROGATE_RE.test(truncateLineCentered("🚀".repeat(80), 41)),
      false,
    );

    // 5. End-to-end batch_search integration on a minified-like 600-char line
    const searchDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-c9-search-"));
    try {
      await fs.writeFile(
        path.join(searchDir, "bundle.txt"),
        `${"🚀".repeat(220)}CENTERED_TOKEN_440${"🎉".repeat(120)}\n`,
        "utf8",
      );
      const res = await runBatchSearch({
        cwd: searchDir,
        queries: [{ type: "text", pattern: "CENTERED_TOKEN_440", path: "bundle.txt" }],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /\.\.\..*CENTERED_TOKEN_440.*\.\.\./);
      assert.equal(LONE_SURROGATE_RE.test(res.text), false);
    } finally {
      await fs.rm(searchDir, { recursive: true, force: true });
    }
  });

  it("E: SessionStart emits compact 1-line resume note only when source='resume' and full snapshot otherwise", async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-c9-resume-"));
    try {
      await fs.writeFile(
        path.join(repoDir, "package.json"),
        JSON.stringify({ name: "c9-demo", scripts: { test: "node --test" } }),
        "utf8",
      );
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      execFileSync("git", ["add", "package.json"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "feat: init"], { cwd: repoDir });

      // 1. source === "resume": compact 1-line resume note only
      const resumeRes = await runSessionStartHook(
        JSON.stringify({ source: "resume", cwd: repoDir }),
      );
      assert.equal(resumeRes.code, 0);
      assert.equal(resumeRes.stderr, "");
      const resumeMsg: string =
        JSON.parse(resumeRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.equal(
        resumeMsg,
        `[agy-fast session resumed] Workspace: ${repoDir} (use batch_search / quick_outline / read_slices)`,
      );
      assert.equal(resumeMsg.includes("\n"), false);
      assert.doesNotMatch(resumeMsg, /Git: branch/);
      assert.doesNotMatch(resumeMsg, /Layout/);

      // 2. source === "startup", "compact", "clear", and omitted: full snapshot
      for (const payload of [
        { source: "startup", cwd: repoDir },
        { source: "compact", cwd: repoDir },
        { source: "clear", cwd: repoDir },
        { cwd: repoDir },
      ]) {
        const res = await runSessionStartHook(JSON.stringify(payload));
        assert.equal(res.code, 0);
        assert.equal(res.stderr, "");
        const msg: string =
          JSON.parse(res.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
        assert.match(
          msg,
          /\[agy-fast startup snapshot\]/,
          `Expected full snapshot for ${JSON.stringify(payload)}, got:\n${msg}`,
        );
        assert.match(msg, /Git: branch `main`/);
        assert.match(msg, /package\.json \(c9-demo\)/);
      }
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });
});
