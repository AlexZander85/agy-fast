import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import { runAgyFastCli } from "../src/cli-runner.js";
import { ALL_MCP_TOOLS, createAgyFastServer } from "../src/mcp-server-core.js";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import { runReadSlices } from "../src/tools/read-slices.js";
import { runChecks } from "../src/tools/run-checks.js";
import {
  buildLineDeltaHunks,
  clearDeltaCache,
  DELTA_CACHE_MAX_ENTRIES,
  DELTA_CACHE_MAX_RANGES_PER_FILE,
  getDeltaCacheStats,
  resolveSliceDelta,
  seedDeltaSnapshot,
} from "../src/utils/delta-cache.js";
import {
  autoRecordLedgerEvent,
  clearLedger,
  LEDGER_MAX_SUMMARY_CHARS,
  readFreshLedgerSummary,
  readWorkspaceLedger,
  resolveLedgerPath,
  sealLedgerTask,
} from "../src/utils/state-ledger.js";
import { clearWorkspaceCaches } from "../src/utils/workspace-cache.js";

const HOOK_SCRIPT = path.resolve(process.cwd(), "dist", "session-start.mjs");
const MCP_SERVER_SCRIPT = path.resolve(process.cwd(), "dist", "mcp-server.mjs");

function makeNumberedFile(lineCount: number, prefix = "export const item"): string {
  return (
    Array.from(
      { length: lineCount },
      (_, i) => `${prefix}_${i + 1} = "value_payload_line_${String(i + 1).padStart(3, "0")}";`,
    ).join("\n") + "\n"
  );
}

function runSubprocess(
  scriptPath: string,
  args: string[],
  options: {
    stdinText?: string;
    cwd?: string;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, AGY_FAST_AUTO_UPDATE: "off" };
    delete env.ANTIGRAVITY_LS_VERSION;
    delete env.ANTIGRAVITY_APP_DATA_DIR;
    delete env.AGY_FAST_HOST;
    delete env.AGY_FAST_EDITS_FORMAT;
    delete env.AGY_FAST_CACHE_DIR;
    delete env.AGY_FAST_LEDGER;
    delete env.AGY_FAST_SLICE_DELTA;
    delete env.NODE_USE_ENV_PROXY;
    for (const [k, v] of Object.entries(options.env ?? {})) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (options.stdinText !== undefined) {
      child.stdin.end(options.stdinText);
    } else {
      child.stdin.end();
    }
  });
}

async function runCliInProcess(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (d) => (out += d.toString("utf8")));
  stderr.on("data", (d) => (err += d.toString("utf8")));
  stdin.end();
  const code = await runAgyFastCli(args, { stdin, stdout, stderr, cwd });
  return { code, stdout: out, stderr: err };
}

describe("delta-cache and read_slices incremental delta reading", () => {
  let tmpDir: string;
  let cacheDir: string;
  let prevCacheEnv: string | undefined;
  let prevDeltaEnv: string | undefined;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-delta-"));
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-delta-cache-"));
    prevCacheEnv = process.env.AGY_FAST_CACHE_DIR;
    prevDeltaEnv = process.env.AGY_FAST_SLICE_DELTA;
    process.env.AGY_FAST_CACHE_DIR = cacheDir;
    delete process.env.AGY_FAST_SLICE_DELTA;
  });

  after(async () => {
    clearWorkspaceCaches();
    if (prevCacheEnv === undefined) delete process.env.AGY_FAST_CACHE_DIR;
    else process.env.AGY_FAST_CACHE_DIR = prevCacheEnv;
    if (prevDeltaEnv === undefined) delete process.env.AGY_FAST_SLICE_DELTA;
    else process.env.AGY_FAST_SLICE_DELTA = prevDeltaEnv;
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  });

  it("folds unchanged re-reads, small edits (+/-2 hunks), and falls back on >=65% edits or <400B slices", async () => {
    clearWorkspaceCaches();
    const bigFile = path.join(tmpDir, "service.ts");
    const lines = Array.from(
      { length: 40 },
      (_, i) => `export const entry_${i + 1} = "stable_payload_data_${String(i + 1).padStart(3, "0")}";`,
    );
    await fs.writeFile(bigFile, lines.join("\n") + "\n", "utf8");

    // 1. Cold read emits full numbered lines
    const first = await runReadSlices({ cwd: tmpDir, lineRanges: ["service.ts:1-40"] });
    assert.equal(first.isError, false);
    assert.match(first.text, /--- L1-L40 \(of 41\) ---/);
    assert.match(first.text, /20: export const entry_20/);

    // 2. Unchanged re-read folds into 1-line [unchanged: ...]
    const unchanged = await runReadSlices({ cwd: tmpDir, lineRanges: ["service.ts:1-40"] });
    assert.equal(unchanged.isError, false);
    assert.match(
      unchanged.text,
      /\[unchanged: service\.ts L1-L40 \(40 lines, saved [0-9.]+ (?:B|KB)\)\]/,
    );
    assert.doesNotMatch(unchanged.text, /export const entry_20/);

    // 3. Small 1-line edit emits [delta: ...] with @@ L18-L22 @@ (+/-2 context)
    const editedSmall = [...lines];
    editedSmall[19] = 'export const entry_20 = "UPDATED_PAYLOAD_020";';
    await fs.writeFile(bigFile, editedSmall.join("\n") + "\n", "utf8");

    const delta = await runReadSlices({ cwd: tmpDir, lineRanges: ["service.ts:1-40"] });
    assert.equal(delta.isError, false);
    assert.match(delta.text, /\[delta: service\.ts L1-L40 \(saved \d+%, [0-9.]+ (?:B|KB)\)\]/);
    assert.match(delta.text, /@@ L18-L22 @@/);
    assert.match(delta.text, /-20: export const entry_20 = "stable_payload_data_020";/);
    assert.match(delta.text, /\+20: export const entry_20 = "UPDATED_PAYLOAD_020";/);
    assert.match(delta.text, / 18: export const entry_18/);
    assert.match(delta.text, / 22: export const entry_22/);
    assert.doesNotMatch(delta.text, /export const entry_1 =/);

    // 4. Re-read after delta is now unchanged (cache updated)
    const afterDelta = await runReadSlices({ cwd: tmpDir, lineRanges: ["service.ts:1-40"] });
    assert.match(afterDelta.text, /\[unchanged: service\.ts L1-L40/);

    // 5. Large edit (>= 65% changed) falls back cleanly to full content
    const heavilyRewritten = Array.from(
      { length: 40 },
      (_, i) => `export const rewritten_${i + 1} = "completely_new_body_content_${i + 100}";`,
    );
    await fs.writeFile(bigFile, heavilyRewritten.join("\n") + "\n", "utf8");
    const fullFallback = await runReadSlices({ cwd: tmpDir, lineRanges: ["service.ts:1-40"] });
    assert.equal(fullFallback.isError, false);
    assert.match(fullFallback.text, /--- L1-L40 \(of 41\) ---/);
    assert.match(fullFallback.text, /1: export const rewritten_1/);
    assert.doesNotMatch(fullFallback.text, /\[delta:/);

    // 6. Tiny slice (< 400 B) always returns full content on repeated reads
    const tinyFile = path.join(tmpDir, "tiny.ts");
    await fs.writeFile(tinyFile, "const a = 1;\nconst b = 2;\nconst c = 3;\n", "utf8");
    const tiny1 = await runReadSlices({ cwd: tmpDir, lineRanges: ["tiny.ts:1-3"] });
    const tiny2 = await runReadSlices({ cwd: tmpDir, lineRanges: ["tiny.ts:1-3"] });
    assert.match(tiny1.text, /1: const a = 1;/);
    assert.match(tiny2.text, /1: const a = 1;/);
    assert.doesNotMatch(tiny2.text, /\[unchanged:/);

    // 7. AGY_FAST_SLICE_DELTA=0 kill-switch disables folding completely
    process.env.AGY_FAST_SLICE_DELTA = "0";
    try {
      const disabledRead = await runReadSlices({ cwd: tmpDir, lineRanges: ["service.ts:1-40"] });
      assert.match(disabledRead.text, /--- L1-L40 \(of 41\) ---/);
      assert.doesNotMatch(disabledRead.text, /\[unchanged:|\[delta:/);
    } finally {
      delete process.env.AGY_FAST_SLICE_DELTA;
    }
  });

  it("seeds delta snapshot in apply_edits so the very first post-edit read_slices emits a delta", async () => {
    clearWorkspaceCaches();
    const targetFile = path.join(tmpDir, "seeded.ts");
    await fs.writeFile(targetFile, makeNumberedFile(35, "export const seed"), "utf8");

    // dryRun must NOT seed delta cache
    const dryRes = await runApplyEdits({
      cwd: tmpDir,
      dryRun: true,
      edits: [
        {
          path: "seeded.ts",
          hunks: [
            {
              target: 'export const seed_15 = "value_payload_line_015";',
              replacement: 'export const seed_15 = "dry_run_only";',
            },
          ],
        },
      ],
    });
    assert.equal(dryRes.isError, false);
    assert.equal(getDeltaCacheStats().files, 0);

    // Real edit seeds pre-edit snapshot before writing
    const editRes = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "seeded.ts",
          hunks: [
            {
              target: 'export const seed_15 = "value_payload_line_015";',
              replacement:
                'export const seed_15 = "patched_line_015";\nexport const seed_15b = "added_line_015b";',
            },
          ],
        },
      ],
    });
    assert.equal(editRes.isError, false);

    // First post-edit read_slices (even though line count grew 36 -> 37) immediately emits a delta
    const firstPostEdit = await runReadSlices({ cwd: tmpDir, lineRanges: ["seeded.ts:1-37"] });
    assert.equal(firstPostEdit.isError, false);
    assert.match(firstPostEdit.text, /\[delta: seeded\.ts L1-L37/);
    assert.match(firstPostEdit.text, /-15: export const seed_15 = "value_payload_line_015";/);
    assert.match(firstPostEdit.text, /\+15: export const seed_15 = "patched_line_015";/);
    assert.match(firstPostEdit.text, /\+16: export const seed_15b = "added_line_015b";/);
    assert.doesNotMatch(firstPostEdit.text, /export const seed_1 =/);
  });

  it("enforces bounded LRU limits, max ranges per file, clearWorkspaceCaches isolation, and bounded DP fallback", () => {
    clearWorkspaceCaches();
    assert.equal(buildLineDeltaHunks(["a", "b"], ["a", "b"]), "");
    assert.match(buildLineDeltaHunks([], ["added"]), /\+1: added/);
    assert.match(buildLineDeltaHunks(["gone"], []), /-1: gone/);

    // Bounded DP fallback when aMid * bMid > 250_000 (510 x 510 = 260,100)
    const bigPrev = Array.from({ length: 510 }, (_, i) => `old_line_${i}`);
    const bigNext = Array.from({ length: 510 }, (_, i) => `new_line_${i}`);
    const bigHunk = buildLineDeltaHunks(bigPrev, bigNext, 1, 2);
    assert.match(bigHunk, /^@@ L1-L510 @@/m);
    assert.match(bigHunk, /-  1: old_line_0/);
    assert.match(bigHunk, /\+510: new_line_509/);

    // LRU cap across files (MAX_ENTRIES = 128)
    const bigContent = makeNumberedFile(20, "const lru");
    for (let i = 0; i < DELTA_CACHE_MAX_ENTRIES + 10; i++) {
      seedDeltaSnapshot(path.join(tmpDir, `lru-${i}.ts`), bigContent);
    }
    assert.equal(getDeltaCacheStats().files, DELTA_CACHE_MAX_ENTRIES);

    // Max 8 ranges per file
    clearDeltaCache();
    const multiPath = path.join(tmpDir, "multi-ranges.ts");
    const sampleLines = Array.from({ length: 20 }, (_, i) => `const range_line_${i} = "${"z".repeat(25)}";`);
    for (let r = 0; r < DELTA_CACHE_MAX_RANGES_PER_FILE + 4; r++) {
      const start = r * 20 + 1;
      const end = start + 19;
      resolveSliceDelta(multiPath, start, end, sampleLines);
    }
    assert.equal(getDeltaCacheStats().ranges, DELTA_CACHE_MAX_RANGES_PER_FILE);

    // clearWorkspaceCaches clears delta cache as well
    clearWorkspaceCaches();
    assert.equal(getDeltaCacheStats().files, 0);
  });
});

describe("passive state ledger, SessionStart recovery, CLI ledger, and MCP schema budget", () => {
  let wsDir: string;
  let cacheDir: string;
  let prevCacheEnv: string | undefined;
  let prevLedgerEnv: string | undefined;

  before(async () => {
    wsDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ledger-ws-"));
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ledger-cache-"));
    prevCacheEnv = process.env.AGY_FAST_CACHE_DIR;
    prevLedgerEnv = process.env.AGY_FAST_LEDGER;
    process.env.AGY_FAST_CACHE_DIR = cacheDir;
    delete process.env.AGY_FAST_LEDGER;

    await fs.mkdir(path.join(wsDir, "src"), { recursive: true });
    await fs.writeFile(path.join(wsDir, "package.json"), '{"name":"ledger-demo"}\n', "utf8");
    await fs.writeFile(
      path.join(wsDir, "src", "alpha.ts"),
      "export const alpha = 1;\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(wsDir, "src", "beta.ts"),
      "export const beta = 1;\n",
      "utf8",
    );
  });

  after(async () => {
    if (prevCacheEnv === undefined) delete process.env.AGY_FAST_CACHE_DIR;
    else process.env.AGY_FAST_CACHE_DIR = prevCacheEnv;
    if (prevLedgerEnv === undefined) delete process.env.AGY_FAST_LEDGER;
    else process.env.AGY_FAST_LEDGER = prevLedgerEnv;
    await fs.rm(wsDir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  });

  it("passively records apply_edits + run_checks, upserts check status, and respects staleness & kill-switch", async () => {
    clearLedger(wsDir);

    // 1. apply_edits passively records changed files (and unverified)
    const editRes = await runApplyEdits({
      cwd: wsDir,
      edits: [
        {
          path: "src/alpha.ts",
          hunks: [{ target: "alpha = 1", replacement: "alpha = 2" }],
        },
        {
          path: "src/beta.ts",
          hunks: [{ target: "beta = 1", replacement: "beta = 2" }],
        },
      ],
    });
    assert.equal(editRes.isError, false);

    let ledger = readWorkspaceLedger(wsDir);
    assert.ok(ledger);
    assert.deepEqual(ledger.changed, ["src/alpha.ts", "src/beta.ts"]);
    assert.deepEqual(ledger.unverified, ["src/alpha.ts", "src/beta.ts"]);

    // 2. Failing check records FAIL(exit 1)
    const failCmd = 'node -e "process.exit(1)"';
    const checkFail = await runChecks({
      cwd: wsDir,
      commands: [{ name: "unit", command: failCmd }],
    });
    assert.equal(checkFail.isError, false);
    ledger = readWorkspaceLedger(wsDir);
    assert.ok(ledger);
    assert.equal(ledger.verified.length, 1);
    assert.equal(ledger.verified[0], `${failCmd} -> FAIL(exit 1)`);

    // 3. Upsert same command key: FAIL replaced by PASS, clearing unverified
    const passCmd = 'node -e "console.log(123)"';
    const checkPass = await runChecks({
      cwd: wsDir,
      commands: [{ name: "smoke", command: passCmd }],
    });
    assert.equal(checkPass.isError, false);
    autoRecordLedgerEvent({
      cwd: wsDir,
      verified: [`${failCmd} -> PASS`],
      clearUnverifiedOnPass: true,
    });
    ledger = readWorkspaceLedger(wsDir);
    assert.ok(ledger);
    assert.equal(
      ledger.verified.filter((v) => v.startsWith(`${failCmd} ->`)).length,
      1,
      "same command key should be upserted without duplicate",
    );
    assert.ok(ledger.verified.includes(`${failCmd} -> PASS`));
    assert.ok(ledger.verified.includes(`${passCmd} -> PASS`));
    assert.deepEqual(ledger.unverified, []);

    // 4. Inline verify inside apply_edits records both changed and verified outcome
    const verifyEdit = await runApplyEdits({
      cwd: wsDir,
      edits: [
        {
          path: "src/alpha.ts",
          hunks: [{ target: "alpha = 2", replacement: "alpha = 3" }],
        },
      ],
      verify: 'node -e "console.log(\'ok\')"',
    });
    assert.equal(verifyEdit.isError, false);
    ledger = readWorkspaceLedger(wsDir);
    assert.ok(ledger);
    assert.ok(ledger.verified.some((v) => v.includes("-> PASS")));

    // 5. Fresh summary stays compact <= 480 chars; stale >24h returns null
    const freshSummary = readFreshLedgerSummary(wsDir);
    assert.ok(freshSummary);
    assert.ok(freshSummary.length <= LEDGER_MAX_SUMMARY_CHARS);
    assert.match(freshSummary, /^Ledger \(recent\):/);
    assert.match(freshSummary, /Changed \(2\):/);
    assert.match(freshSummary, /Verified \(\d+\):/);

    const staleSummary = readFreshLedgerSummary(wsDir, {
      nowMs: Date.now() + 25 * 3600 * 1000,
    });
    assert.equal(staleSummary, null);

    // 6. Kill-switch AGY_FAST_LEDGER=0 disables reads and writes
    assert.equal(
      readFreshLedgerSummary(wsDir, { env: { ...process.env, AGY_FAST_LEDGER: "0" } }),
      null,
    );
    assert.equal(
      autoRecordLedgerEvent({
        cwd: wsDir,
        changed: ["src/ignored.ts"],
        env: { ...process.env, AGY_FAST_LEDGER: "0" },
      }),
      null,
    );
    const afterDisabled = readWorkspaceLedger(wsDir);
    assert.ok(afterDisabled);
    assert.ok(!afterDisabled.changed.includes("src/ignored.ts"));
  });

  it("injects Ledger (recent) in SessionStart on fresh primary startup (<=4h) and compact/resume (<=24h), omitting for subagents & stale cold starts", async () => {
    clearLedger(wsDir);
    autoRecordLedgerEvent({
      cwd: wsDir,
      changed: ["src/alpha.ts", "src/beta.ts"],
      verified: ["npm test -> PASS"],
    });
    const ledgerPath = resolveLedgerPath(wsDir);
    assert.ok(ledgerPath);

    // 1. Fresh primary startup (<=4h, no source or source: "startup") -> INCLUDES Ledger (recent)
    for (const payload of [{ cwd: wsDir }, { cwd: wsDir, source: "startup" }]) {
      const freshStartup = await runSubprocess(HOOK_SCRIPT, [], {
        stdinText: JSON.stringify(payload),
        env: { AGY_FAST_CACHE_DIR: cacheDir },
      });
      assert.equal(freshStartup.code, 0, freshStartup.stderr);
      const msg = JSON.parse(freshStartup.stdout).injectSteps[0].systemMessage
        .systemMessage as string;
      assert.ok(Buffer.byteLength(msg, "utf8") <= 1500);
      assert.match(msg, /Ledger \(recent\):/);
      assert.match(msg, /Changed \(2\): src\/alpha\.ts, src\/beta\.ts/);
    }

    // 1b. Subagent startup -> MUST omit Ledger (recent) so Turn-0 prefix stays byte-identical
    const subagentStart = await runSubprocess(HOOK_SCRIPT, [], {
      stdinText: JSON.stringify({ cwd: wsDir, source: "startup" }),
      env: { AGY_FAST_CACHE_DIR: cacheDir, ANTIGRAVITY_PARENT_CONVERSATION_ID: "parent-1" },
    });
    assert.equal(subagentStart.code, 0, subagentStart.stderr);
    const subMsg = JSON.parse(subagentStart.stdout).injectSteps[0].systemMessage
      .systemMessage as string;
    assert.doesNotMatch(subMsg, /Ledger \(recent\):/);

    // 1c. Stale (>4h, <24h) ledger -> omitted on cold startup, STILL shown on compact/resume
    const sixHoursAgoMs = Date.now() - 6 * 60 * 60 * 1000;
    const rawLedger = JSON.parse(await fs.readFile(ledgerPath, "utf8")) as { updatedAtMs: number };
    rawLedger.updatedAtMs = sixHoursAgoMs;
    await fs.writeFile(ledgerPath, JSON.stringify(rawLedger, null, 2), "utf8");

    const staleCold = await runSubprocess(HOOK_SCRIPT, [], {
      stdinText: JSON.stringify({ cwd: wsDir, source: "startup" }),
      env: { AGY_FAST_CACHE_DIR: cacheDir },
    });
    assert.equal(staleCold.code, 0, staleCold.stderr);
    const staleColdMsg = JSON.parse(staleCold.stdout).injectSteps[0].systemMessage
      .systemMessage as string;
    assert.doesNotMatch(staleColdMsg, /Ledger \(recent\):/);

    // 2. source: "compact" -> includes Ledger (recent) block within 1500 bytes (even when 6h old)
    const compact = await runSubprocess(HOOK_SCRIPT, [], {
      stdinText: JSON.stringify({ cwd: wsDir, source: "compact" }),
      env: { AGY_FAST_CACHE_DIR: cacheDir },
    });
    assert.equal(compact.code, 0, compact.stderr);
    const compactMsg = JSON.parse(compact.stdout).injectSteps[0].systemMessage
      .systemMessage as string;
    assert.ok(Buffer.byteLength(compactMsg, "utf8") <= 1500);
    assert.match(compactMsg, /Ledger \(recent\):/);
    assert.match(compactMsg, /Changed \(2\): src\/alpha\.ts, src\/beta\.ts/);
    assert.match(compactMsg, /Verified \(1\): npm test -> PASS/);

    // 3. source: "resume" -> includes Ledger (recent) block (even when 6h old)
    const resume = await runSubprocess(HOOK_SCRIPT, [], {
      stdinText: JSON.stringify({ cwd: wsDir, source: "resume" }),
      env: { AGY_FAST_CACHE_DIR: cacheDir },
    });
    assert.equal(resume.code, 0, resume.stderr);
    const resumeMsg = JSON.parse(resume.stdout).injectSteps[0].systemMessage
      .systemMessage as string;
    assert.match(resumeMsg, /Ledger \(recent\):/);

    // 4. AGY_FAST_LEDGER=0 suppresses Ledger block even on compact
    const disabled = await runSubprocess(HOOK_SCRIPT, [], {
      stdinText: JSON.stringify({ cwd: wsDir, source: "compact" }),
      env: { AGY_FAST_CACHE_DIR: cacheDir, AGY_FAST_LEDGER: "0" },
    });
    assert.equal(disabled.code, 0, disabled.stderr);
    const disabledMsg = JSON.parse(disabled.stdout).injectSteps[0].systemMessage
      .systemMessage as string;
    assert.doesNotMatch(disabledMsg, /Ledger \(recent\):/);
  });

  it("supports --cli ledger snapshot|seal|clear in-process and via built dist/mcp-server.mjs", async () => {
    clearLedger(wsDir);
    autoRecordLedgerEvent({
      cwd: wsDir,
      changed: ["src/alpha.ts"],
      verified: ["npm run typecheck -> PASS"],
    });

    // snapshot
    const snap = await runCliInProcess(["ledger", "snapshot", "--cwd", wsDir], wsDir);
    assert.equal(snap.code, 0, snap.stderr);
    assert.match(snap.stdout, /Ledger \(recent\):/);
    assert.match(snap.stdout, /Changed \(1\): src\/alpha\.ts/);
    assert.match(snap.stdout, /Verified \(1\): npm run typecheck -> PASS/);

    // seal via built CLI binary
    const sealed = await runSubprocess(
      MCP_SERVER_SCRIPT,
      ["--cli", "ledger", "seal", "--cwd", wsDir, "--summary", "Finished E4 wiring"],
      { cwd: wsDir, env: { AGY_FAST_CACHE_DIR: cacheDir } },
    );
    assert.equal(sealed.code, 0, sealed.stderr);
    assert.match(sealed.stdout, /Ledger sealed: Finished E4 wiring \(changed: 1, verified: 1\)/);

    const afterSealSnap = await runCliInProcess(["ledger", "snapshot", "--cwd", wsDir], wsDir);
    assert.equal(afterSealSnap.code, 0);
    assert.match(afterSealSnap.stdout, /Sealed \(1\): Finished E4 wiring/);
    assert.doesNotMatch(afterSealSnap.stdout, /Changed \(/);

    // seal without --summary fails with exit 1
    const badSeal = await runCliInProcess(["ledger", "seal", "--cwd", wsDir], wsDir);
    assert.equal(badSeal.code, 1);
    assert.match(badSeal.stderr, /requires '--summary <text>'/);

    // clear
    const cleared = await runCliInProcess(["ledger", "clear", "--cwd", wsDir], wsDir);
    assert.equal(cleared.code, 0, cleared.stderr);
    assert.match(cleared.stdout, /Ledger cleared:/);

    const emptySnap = await runCliInProcess(["ledger", "--cwd", wsDir], wsDir);
    assert.equal(emptySnap.code, 0);
    assert.match(emptySnap.stdout, /Ledger: \(empty\)/);

    // sealLedgerTask direct check
    const directSeal = sealLedgerTask(wsDir, "Direct seal check");
    assert.ok(directSeal);
    assert.equal(directSeal.sealed.length, 1);
    assert.equal(directSeal.sealed[0]!.summary, "Direct seal check");
  });

  it("keeps tools/list unchanged (5 tools, 0 new MCP tools, every entry <= 1280 B)", async () => {
    const server = createAgyFastServer();
    const input = new PassThrough();
    const output = new PassThrough();
    let rawOut = "";
    output.on("data", (d) => (rawOut += d.toString("utf8")));
    server.listen(input, output);

    const req = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    input.write(`${req}\n`);
    input.end();

    await new Promise((r) => setTimeout(r, 50));
    const parsed = JSON.parse(rawOut.trim()) as {
      result: { tools: Array<{ name: string }> };
    };
    const tools = parsed.result.tools;
    assert.equal(tools.length, ALL_MCP_TOOLS.length);
    for (const tool of tools) {
      const byteLen = Buffer.byteLength(JSON.stringify(tool), "utf8");
      assert.ok(
        byteLen <= 1280,
        `MCP tool '${tool.name}' serialized to ${byteLen} bytes (> 1280 B)`,
      );
    }
  });
});
