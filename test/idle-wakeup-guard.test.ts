import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  IDLE_WAKEUP_NOTICE_RE,
  MAX_UNDELIVERED_FILES,
  evaluateIdleWakeupGuard,
  inspectTranscriptTailForIdleWakeup,
  inspectUndeliveredIdleNotice,
  isIdleWakeupGuardEnabled,
} from "../src/utils/idle-wakeup-guard.js";
import { applyNodeCommandToHooksConfig } from "../src/utils/updater-core.js";

const REPO_ROOT = process.cwd();
const HOOK_SCRIPT = path.resolve(REPO_ROOT, "dist", "pre-invocation-idle-guard.mjs");
const INSTALL_SCRIPT = path.resolve(REPO_ROOT, "scripts", "install.mjs");

const SAMPLE_IDLE_NOTICE =
  "[Notice] The conversation has been idle for 5m with background tasks or subagents still running. Check on them or wait for completion.";

function runGuardSubprocess(
  stdinText: string,
  extraEnv: Record<string, string | undefined> = {},
  options: { closeStdin?: boolean } = {},
): Promise<{ code: number | null; stdout: string; stderr: string; durationMs: number }> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.AGY_FAST_IDLE_GUARD;
    delete env.AGY_FAST_CACHE_DIR;
    delete env.GEMINI_HOME;
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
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
    if (options.closeStdin === false) {
      child.stdin.write(stdinText);
    } else {
      child.stdin.end(stdinText);
    }
  });
}

describe("idle-wakeup-guard (PreInvocation)", () => {
  it("matches expected Antigravity idle notice variants with IDLE_WAKEUP_NOTICE_RE", () => {
    assert.equal(IDLE_WAKEUP_NOTICE_RE.test(SAMPLE_IDLE_NOTICE), true);
    assert.equal(
      IDLE_WAKEUP_NOTICE_RE.test(
        "[notice] The conversation has been idle for 120s with a background task still running",
      ),
      true,
    );
    assert.equal(
      IDLE_WAKEUP_NOTICE_RE.test(
        "[Notice] The conversation has been idle for 2h with subagents still running...",
      ),
      true,
    );
    assert.equal(
      IDLE_WAKEUP_NOTICE_RE.test(
        "[Notice] The conversation has been idle for 15 minutes with subagent still running",
      ),
      true,
    );
    assert.equal(IDLE_WAKEUP_NOTICE_RE.test("Please check on my background tasks"), false);
    assert.equal(IDLE_WAKEUP_NOTICE_RE.test("/compact"), false);
  });

  it("respects AGY_FAST_IDLE_GUARD env and config.json idleWakeupGuard setting", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-fast-idle-cfg-"));
    try {
      const cacheDir = path.join(tmpDir, "cache");
      await fsp.mkdir(cacheDir, { recursive: true });
      const baseEnv: NodeJS.ProcessEnv = {
        HOME: tmpDir,
        USERPROFILE: tmpDir,
        AGY_FAST_CACHE_DIR: cacheDir,
      };

      // Default enabled when neither env nor config disables it
      assert.equal(isIdleWakeupGuardEnabled(baseEnv), true);

      // Disabled via env variants
      for (const val of ["0", "off", "false", "no", "OFF", " False "]) {
        assert.equal(
          isIdleWakeupGuardEnabled({ ...baseEnv, AGY_FAST_IDLE_GUARD: val }),
          false,
          `Expected AGY_FAST_IDLE_GUARD=${val} to disable guard`,
        );
      }

      // Disabled via config.json idleWakeupGuard: false
      await fsp.writeFile(
        path.join(cacheDir, "config.json"),
        JSON.stringify({ idleWakeupGuard: false }),
        "utf8",
      );
      assert.equal(isIdleWakeupGuardEnabled(baseEnv), false);
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: SAMPLE_IDLE_NOTICE },
          { env: baseEnv },
        ),
        {},
      );

      // Explicit env enable overrides config.json false
      assert.equal(
        isIdleWakeupGuardEnabled({ ...baseEnv, AGY_FAST_IDLE_GUARD: "1" }),
        true,
      );
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: SAMPLE_IDLE_NOTICE },
          { env: { ...baseEnv, AGY_FAST_IDLE_GUARD: "1" } },
        ),
        { terminationBehavior: "terminate" },
      );

      // Env disable overrides default
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: SAMPLE_IDLE_NOTICE },
          { env: { ...baseEnv, AGY_FAST_IDLE_GUARD: "0" } },
        ),
        {},
      );
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks direct lastUserInput, systemNotice, and triggerMessage idle notices on PreInvocation", () => {
    const cleanEnv: NodeJS.ProcessEnv = {};

    assert.deepEqual(
      evaluateIdleWakeupGuard(
        { hookEventName: "PreInvocation", lastUserInput: SAMPLE_IDLE_NOTICE },
        { env: cleanEnv },
      ),
      { terminationBehavior: "terminate" },
    );

    assert.deepEqual(
      evaluateIdleWakeupGuard(
        { hook_event_name: "PreInvocation", system_notice: SAMPLE_IDLE_NOTICE },
        { env: cleanEnv },
      ),
      { terminationBehavior: "terminate" },
    );

    assert.deepEqual(
      evaluateIdleWakeupGuard(
        { hookEventName: "PreInvocation", lastUserInput: "", triggerMessage: SAMPLE_IDLE_NOTICE },
        { env: cleanEnv },
      ),
      { terminationBehavior: "terminate" },
    );

    // Non-PreInvocation hook event always fails open
    assert.deepEqual(
      evaluateIdleWakeupGuard(
        { hookEventName: "SessionStart", lastUserInput: SAMPLE_IDLE_NOTICE },
        { env: cleanEnv },
      ),
      {},
    );
  });

  it("blocks empty lastUserInput when undelivered/ has only an idle notice, and NEVER blocks when a real message co-exists", async () => {
    const convDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-fast-idle-undeliv-"));
    try {
      const undelivDir = path.join(convDir, ".system_generated", "messages", "undelivered");
      await fsp.mkdir(undelivDir, { recursive: true });

      // Empty undelivered/ -> does not trigger
      assert.equal(inspectUndeliveredIdleNotice(convDir), false);
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: "", artifactDirectoryPath: convDir },
          { env: {} },
        ),
        {},
      );

      // Single idle-notice JSON -> terminates
      const noticePath = path.join(undelivDir, "001-idle.json");
      await fsp.writeFile(
        noticePath,
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          sender: "system",
          content: SAMPLE_IDLE_NOTICE,
        }),
        "utf8",
      );
      assert.equal(inspectUndeliveredIdleNotice(convDir), true);
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: "", artifactDirectoryPath: convDir },
          { env: {} },
        ),
        { terminationBehavior: "terminate" },
      );

      // Co-existing real subagent completion message -> NEVER terminates (even if transcript tail also has idle notice!)
      const logsDir = path.join(convDir, ".system_generated", "logs");
      await fsp.mkdir(logsDir, { recursive: true });
      const transcriptPath = path.join(logsDir, "transcript.jsonl");
      await fsp.writeFile(
        transcriptPath,
        `${JSON.stringify({ type: "SYSTEM_MESSAGE", content: SAMPLE_IDLE_NOTICE })}\n`,
        "utf8",
      );
      const subagentPath = path.join(undelivDir, "002-subagent.json");
      await fsp.writeFile(
        subagentPath,
        JSON.stringify({
          sender: "7f7d583e-7b63-4eb6-b79d-ee398a42caa4",
          content: "[Message] Build finished with 0 errors.",
        }),
        "utf8",
      );
      assert.equal(inspectUndeliveredIdleNotice(convDir), false);
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          {
            hookEventName: "PreInvocation",
            lastUserInput: "",
            artifactDirectoryPath: convDir,
            transcriptPath,
          },
          { env: {} },
        ),
        {},
      );

      // Replace subagent message with a queued real human message -> NEVER terminates
      await fsp.writeFile(
        subagentPath,
        JSON.stringify({ role: "user", content: "Please stop and summarize." }),
        "utf8",
      );
      assert.equal(inspectUndeliveredIdleNotice(convDir), false);
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", artifactDirectoryPath: convDir },
          { env: {} },
        ),
        {},
      );

      // Oversized (> 32 KB) file in undelivered/ -> fail-open (NEVER terminates)
      await fsp.writeFile(
        subagentPath,
        JSON.stringify({ content: `${SAMPLE_IDLE_NOTICE} ${"x".repeat(35_000)}` }),
        "utf8",
      );
      assert.equal(inspectUndeliveredIdleNotice(convDir), false);
      await fsp.unlink(subagentPath);

      // Too many files (> MAX_UNDELIVERED_FILES) -> fail-open
      for (let i = 0; i < MAX_UNDELIVERED_FILES; i++) {
        await fsp.writeFile(
          path.join(undelivDir, `extra-${i}.json`),
          JSON.stringify({ type: "SYSTEM_MESSAGE", content: SAMPLE_IDLE_NOTICE }),
          "utf8",
        );
      }
      assert.equal(inspectUndeliveredIdleNotice(convDir), false);
    } finally {
      await fsp.rm(convDir, { recursive: true, force: true });
    }
  });

  it("handles real Antigravity 0-byte undelivered/<uuid> markers (IG-1), invocationNum > 0, and initialNumSteps flush-gap (IG-2)", async () => {
    const convDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-fast-idle-real-layout-"));
    try {
      const msgsDir = path.join(convDir, ".system_generated", "messages");
      const undelivDir = path.join(msgsDir, "undelivered");
      const logsDir = path.join(convDir, ".system_generated", "logs");
      await fsp.mkdir(undelivDir, { recursive: true });
      await fsp.mkdir(logsDir, { recursive: true });

      const idleUuid = "11111111-2222-3333-4444-555555555555";
      const realUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

      // Real Antigravity layout: 0-byte marker in undelivered/<uuid> + JSON payload in messages/<uuid>.json
      await fsp.writeFile(path.join(undelivDir, idleUuid), "", "utf8");
      await fsp.writeFile(
        path.join(msgsDir, `${idleUuid}.json`),
        JSON.stringify({
          id: idleUuid,
          sender: "system",
          content: SAMPLE_IDLE_NOTICE,
        }),
        "utf8",
      );
      assert.equal(inspectUndeliveredIdleNotice(convDir), true);
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: "", artifactDirectoryPath: convDir, invocationNum: 0 },
          { env: {} },
        ),
        { terminationBehavior: "terminate" },
      );

      // IG-2: invocationNum > 0 must NEVER terminate even with idle notice
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: SAMPLE_IDLE_NOTICE, invocationNum: 1 },
          { env: {} },
        ),
        {},
      );

      // IG-1 critical safety: co-existing real subagent message marker in undelivered/<realUuid> MUST block termination
      const transcriptPath = path.join(logsDir, "transcript.jsonl");
      await fsp.writeFile(
        transcriptPath,
        `${JSON.stringify({ step_index: 50, type: "SYSTEM_MESSAGE", content: SAMPLE_IDLE_NOTICE })}\n`,
        "utf8",
      );
      await fsp.writeFile(path.join(undelivDir, realUuid), "", "utf8");
      await fsp.writeFile(
        path.join(msgsDir, `${realUuid}.json`),
        JSON.stringify({
          id: realUuid,
          sender: "conv/task-5",
          content: "[Message] Task finished successfully.",
        }),
        "utf8",
      );
      assert.equal(inspectUndeliveredIdleNotice(convDir), false);
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: "", artifactDirectoryPath: convDir, transcriptPath },
          { env: {} },
        ),
        {},
      );

      // Remove undelivered markers to test IG-2 flush-gap guard
      await fsp.unlink(path.join(undelivDir, idleUuid));
      await fsp.unlink(path.join(undelivDir, realUuid));

      // Flush-consistent (initialNumSteps === lastStepIndex + 1 = 51) -> terminates
      assert.equal(inspectTranscriptTailForIdleWakeup(transcriptPath, 51), true);
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: "", transcriptPath, initialNumSteps: 51 },
          { env: {} },
        ),
        { terminationBehavior: "terminate" },
      );

      // Flush-gap (initialNumSteps = 52 > 51 -> newer step in memory not yet flushed) -> MUST fail open ({})
      assert.equal(inspectTranscriptTailForIdleWakeup(transcriptPath, 52), false);
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: "", transcriptPath, initialNumSteps: 52 },
          { env: {} },
        ),
        {},
      );

      // Genuine prompt field (even when lastUserInput omitted) -> MUST fail open ({})
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", prompt: "Inspect build failure", transcriptPath, initialNumSteps: 51 },
          { env: {} },
        ),
        {},
      );
    } finally {
      await fsp.rm(convDir, { recursive: true, force: true });
    }
  });

  it("inspects only <= 16 KB tail of large transcripts and NEVER blocks genuine user input or /compact", async () => {
    const convDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-fast-idle-transcript-"));
    try {
      const logsDir = path.join(convDir, ".system_generated", "logs");
      await fsp.mkdir(logsDir, { recursive: true });
      const transcriptPath = path.join(logsDir, "transcript.jsonl");

      // Create a large (~1.5 MB) transcript ending in an idle-wakeup SYSTEM_MESSAGE
      const padLine = JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        content: "x".repeat(2048),
      });
      const fd = fs.openSync(transcriptPath, "w");
      try {
        const chunk = `${padLine}\n`.repeat(64); // ~134 KB per write
        for (let i = 0; i < 12; i++) {
          fs.writeSync(fd, chunk);
        }
        fs.writeSync(
          fd,
          `${JSON.stringify({
            step_index: 999,
            type: "SYSTEM_MESSAGE",
            content: SAMPLE_IDLE_NOTICE,
          })}\n`,
        );
      } finally {
        fs.closeSync(fd);
      }

      const stat = await fsp.stat(transcriptPath);
      assert.ok(stat.size > 1_000_000, `Expected >1MB transcript, got ${stat.size}`);

      const t0 = performance.now();
      assert.equal(inspectTranscriptTailForIdleWakeup(transcriptPath), true);
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 100, `Tail read took too long: ${elapsedMs.toFixed(1)}ms`);

      // Empty lastUserInput + transcript tail idle notice -> terminates
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: "", transcriptPath },
          { env: {} },
        ),
        { terminationBehavior: "terminate" },
      );

      // CRITICAL: Genuine human prompt MUST NOT be blocked even when transcript tail has an idle notice!
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          {
            hookEventName: "PreInvocation",
            lastUserInput: "Check the test failures and fix them.",
            transcriptPath,
          },
          { env: {} },
        ),
        {},
      );

      // CRITICAL: Slash commands like /compact MUST NOT be blocked!
      for (const cmd of ["/compact", "/plan", "/status check"]) {
        assert.deepEqual(
          evaluateIdleWakeupGuard(
            {
              hookEventName: "PreInvocation",
              lastUserInput: cmd,
              systemNotice: SAMPLE_IDLE_NOTICE,
              transcriptPath,
            },
            { env: {} },
          ),
          {},
        );
      }

      // Appending a USER_INPUT step after the idle notice -> transcript tail returns false
      await fsp.appendFile(
        transcriptPath,
        `${JSON.stringify({ step_index: 1000, type: "USER_INPUT", content: "Continue" })}\n`,
        "utf8",
      );
      assert.equal(inspectTranscriptTailForIdleWakeup(transcriptPath), false);
      assert.deepEqual(
        evaluateIdleWakeupGuard(
          { hookEventName: "PreInvocation", lastUserInput: "", transcriptPath },
          { env: {} },
        ),
        {},
      );

      // Appending a PLANNER_RESPONSE after another idle notice -> transcript tail returns false
      await fsp.appendFile(
        transcriptPath,
        `${JSON.stringify({ step_index: 1001, type: "SYSTEM_MESSAGE", content: SAMPLE_IDLE_NOTICE })}\n` +
          `${JSON.stringify({ step_index: 1002, type: "PLANNER_RESPONSE", content: "Waiting..." })}\n`,
        "utf8",
      );
      assert.equal(inspectTranscriptTailForIdleWakeup(transcriptPath), false);
    } finally {
      await fsp.rm(convDir, { recursive: true, force: true });
    }
  });

  it("runs end-to-end via dist/pre-invocation-idle-guard.mjs (including open stdin without EOF) and hooks.json loader", async () => {
    // 1. Direct subprocess: terminates on idle notice
    const termRes = await runGuardSubprocess(
      JSON.stringify({ hookEventName: "PreInvocation", lastUserInput: SAMPLE_IDLE_NOTICE }),
    );
    assert.equal(termRes.code, 0, termRes.stderr);
    assert.equal(termRes.stderr, "");
    assert.deepEqual(JSON.parse(termRes.stdout), { terminationBehavior: "terminate" });

    // 2. Direct subprocess: open stdin without EOF exits promptly once complete JSON arrives
    const openStdinRes = await runGuardSubprocess(
      JSON.stringify({ hookEventName: "PreInvocation", lastUserInput: SAMPLE_IDLE_NOTICE }),
      {},
      { closeStdin: false },
    );
    assert.equal(openStdinRes.code, 0, openStdinRes.stderr);
    assert.deepEqual(JSON.parse(openStdinRes.stdout), { terminationBehavior: "terminate" });
    assert.ok(openStdinRes.durationMs < 900, `Expected fast exit on open stdin, got ${openStdinRes.durationMs}ms`);

    // 3. Direct subprocess: genuine user prompt + malformed/empty stdin fail open with {}
    for (const input of [
      "",
      "{not-valid-json",
      JSON.stringify({ hookEventName: "PreInvocation", lastUserInput: "Refactor parser" }),
      JSON.stringify({ hookEventName: "PreInvocation", lastUserInput: "/compact" }),
    ]) {
      const res = await runGuardSubprocess(input);
      assert.equal(res.code, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout), {});
    }

    // 4. Direct subprocess: respects AGY_FAST_IDLE_GUARD=0
    const disabledRes = await runGuardSubprocess(
      JSON.stringify({ hookEventName: "PreInvocation", lastUserInput: SAMPLE_IDLE_NOTICE }),
      { AGY_FAST_IDLE_GUARD: "0" },
    );
    assert.equal(disabledRes.code, 0);
    assert.deepEqual(JSON.parse(disabledRes.stdout), {});

    // 5. hooks.json loader: validates structure, portability (no unsafe shell metacharacters), and runtime execution
    const hooksConfig = JSON.parse(
      await fsp.readFile(path.join(REPO_ROOT, "hooks.json"), "utf8"),
    ) as {
      "agy-fast-idle-guard"?: {
        PreInvocation?: Array<{ type: string; command: string; timeout: number }>;
      };
    };
    const entry = hooksConfig["agy-fast-idle-guard"]?.PreInvocation?.[0];
    assert.ok(entry, "Expected agy-fast-idle-guard.PreInvocation entry in hooks.json");
    assert.equal(entry.type, "command");
    assert.equal(entry.timeout, 3);
    assert.doesNotMatch(entry.command, /[$%!<>|&`\\]/);

    const runShellHook = (
      cwd: string,
      stdinText: string,
      extraEnv: Record<string, string | undefined>,
    ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const env: NodeJS.ProcessEnv = { ...process.env };
        delete env.PLUGIN_ROOT;
        delete env.AGY_PLUGIN_ROOT;
        delete env.GEMINI_HOME;
        delete env.AGY_FAST_IDLE_GUARD;
        for (const [k, v] of Object.entries(extraEnv)) {
          if (v === undefined) delete env[k];
          else env[k] = v;
        }
        const child = spawn(entry.command, {
          cwd,
          env,
          shell: true,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(stdinText);
      });

    const unrelatedWs = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-fast-idle-ws-"));
    const fakeHome = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-fast-idle-home-"));
    try {
      // With PLUGIN_ROOT pointing at repo from an unrelated CWD
      const loaderTerm = await runShellHook(
        unrelatedWs,
        JSON.stringify({ hookEventName: "PreInvocation", lastUserInput: SAMPLE_IDLE_NOTICE }),
        { PLUGIN_ROOT: REPO_ROOT, HOME: fakeHome, USERPROFILE: fakeHome },
      );
      assert.equal(loaderTerm.code, 0, loaderTerm.stderr);
      assert.deepEqual(JSON.parse(loaderTerm.stdout), { terminationBehavior: "terminate" });

      // When plugin directory cannot be found -> fails open with {}
      const loaderMissing = await runShellHook(
        unrelatedWs,
        JSON.stringify({ hookEventName: "PreInvocation", lastUserInput: SAMPLE_IDLE_NOTICE }),
        { HOME: fakeHome, USERPROFILE: fakeHome },
      );
      assert.equal(loaderMissing.code, 0, loaderMissing.stderr);
      assert.deepEqual(JSON.parse(loaderMissing.stdout), {});
    } finally {
      await fsp.rm(unrelatedWs, { recursive: true, force: true });
      await fsp.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("installs dist/pre-invocation-idle-guard.mjs and rewrites --node-path across both hooks in installer and updater", async () => {
    const tmpHome = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-fast-idle-inst-"));
    try {
      const cacheDir = path.join(tmpHome, ".gemini", "cache", "agy-fast");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AGY_FAST_AUTO_UPDATE: "off",
        AGY_FAST_CACHE_DIR: cacheDir,
      };
      delete env.GEMINI_HOME;
      delete env.AGY_FAST_NODE_PATH;

      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );

      const pluginDir = path.join(tmpHome, ".gemini", "config", "plugins", "agy-fast");
      const guardStat = await fsp.stat(path.join(pluginDir, "dist", "pre-invocation-idle-guard.mjs"));
      assert.ok(guardStat.isFile());

      const installedHooks = JSON.parse(
        await fsp.readFile(path.join(pluginDir, "hooks.json"), "utf8"),
      ) as {
        "agy-fast-snapshot": { SessionStart: Array<{ command: string }> };
        "agy-fast-idle-guard": { PreInvocation: Array<{ command: string }> };
      };
      assert.equal(
        installedHooks["agy-fast-snapshot"].SessionStart[0]!.command.startsWith("node "),
        false,
      );
      assert.equal(
        installedHooks["agy-fast-idle-guard"].PreInvocation[0]!.command.startsWith("node "),
        false,
      );

      // Revert to bare "node" via installer config --node-path node -> rewrites BOTH hooks
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--no-acp", "--node-path", "node"],
        { env, encoding: "utf8" },
      );
      const bareHooks = JSON.parse(
        await fsp.readFile(path.join(pluginDir, "hooks.json"), "utf8"),
      ) as {
        "agy-fast-snapshot": { SessionStart: Array<{ command: string }> };
        "agy-fast-idle-guard": { PreInvocation: Array<{ command: string }> };
      };
      assert.match(bareHooks["agy-fast-snapshot"].SessionStart[0]!.command, /^node -e /);
      assert.match(bareHooks["agy-fast-idle-guard"].PreInvocation[0]!.command, /^node -e /);

      // Updater applyNodeCommandToHooksConfig rewrites BOTH hooks cleanly
      const updated = await applyNodeCommandToHooksConfig(pluginDir, process.execPath);
      assert.equal(updated, true);
      const pinnedByUpdater = JSON.parse(
        await fsp.readFile(path.join(pluginDir, "hooks.json"), "utf8"),
      ) as {
        "agy-fast-snapshot": { SessionStart: Array<{ command: string }> };
        "agy-fast-idle-guard": { PreInvocation: Array<{ command: string }> };
      };
      assert.equal(
        pinnedByUpdater["agy-fast-snapshot"].SessionStart[0]!.command.startsWith("node "),
        false,
      );
      assert.equal(
        pinnedByUpdater["agy-fast-idle-guard"].PreInvocation[0]!.command.startsWith("node "),
        false,
      );
    } finally {
      await fsp.rm(tmpHome, { recursive: true, force: true });
    }
  });
});
