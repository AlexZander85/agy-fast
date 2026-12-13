import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  evaluateSessionHandoffHook,
  HANDOFF_INLINE_THRESHOLD_BYTES,
  HANDOFF_STATE_TTL_MS,
} from "../src/pre-invocation-handoff.js";
import {
  buildSessionDigest,
  DEFAULT_HANDOFF_MAX_BYTES,
  extractCandidateSessionUuids,
  hasLocalTranscriptSync,
  isSessionHandoffEnabled,
  listLocalSessions,
  loadActiveTranscript,
  searchLocalSessions,
} from "../src/utils/session-handoff.js";
import { SPILL_FILENAME_RE } from "../src/utils/spill.js";

const HOOK_SCRIPT = path.resolve(process.cwd(), "dist", "pre-invocation-handoff.mjs");
const MCP_SERVER_SCRIPT = path.resolve(process.cwd(), "dist", "mcp-server.mjs");

const UUID_A = "11111111-2222-3333-4444-555555555555";
const UUID_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const UUID_C = "99999999-8888-7777-6666-555555555555";
const CURRENT_CONV_ID = "00000000-1111-2222-3333-444444444444";

async function writeSessionTranscript(
  appDataDir: string,
  convId: string,
  lines: Array<Record<string, unknown> | string>,
  opts: { fileName?: "transcript.jsonl" | "transcript_full.jsonl"; mtimeMs?: number } = {},
): Promise<string> {
  const logsDir = path.join(appDataDir, "brain", convId, ".system_generated", "logs");
  await fs.mkdir(logsDir, { recursive: true });
  const filePath = path.join(logsDir, opts.fileName ?? "transcript.jsonl");
  const body =
    lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n";
  await fs.writeFile(filePath, body, "utf8");
  if (opts.mtimeMs !== undefined) {
    const dt = new Date(opts.mtimeMs);
    await fs.utimes(filePath, dt, dt);
  }
  return filePath;
}

function runSubprocess(
  command: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdin?: string;
    shell?: boolean;
  } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd ?? process.cwd(),
      env: opts.env ?? process.env,
      shell: opts.shell ?? false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Subprocess timed out"));
    }, 10_000);
    timer.unref();
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (opts.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

describe("session-handoff digest, PreInvocation hook, and CLI", () => {
  let tmpRoot: string;
  let appDataDir: string;
  let cacheDir: string;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-handoff-"));
    appDataDir = path.join(tmpRoot, "antigravity");
    cacheDir = path.join(tmpRoot, "cache");
    await fs.mkdir(appDataDir, { recursive: true });
    await fs.mkdir(cacheDir, { recursive: true });
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("extracts unique candidate UUIDs (bare & conversation://), excludes self, caps at 6", () => {
    const u1 = "11111111-1111-1111-1111-111111111111";
    const u2 = "22222222-2222-2222-2222-222222222222";
    const u3 = "33333333-3333-3333-3333-333333333333";
    const u4 = "44444444-4444-4444-4444-444444444444";
    const u5 = "55555555-5555-5555-5555-555555555555";
    const u6 = "66666666-6666-6666-6666-666666666666";
    const u7 = "77777777-7777-7777-7777-777777777777";
    const text = [
      `Continue from conversation://${u1.toUpperCase()} and ${u2}`,
      `ignore self ${CURRENT_CONV_ID}`,
      `dup ${u1} and more ${u3} ${u4} ${u5} ${u6} ${u7}`,
      `not a uuid: deadbeef11111111-1111-1111-1111-111111111111dead`,
    ].join("\n");

    const extracted = extractCandidateSessionUuids(text, CURRENT_CONV_ID);
    assert.deepEqual(extracted, [u1, u2, u3, u4, u5, u6]);
    assert.deepEqual(extractCandidateSessionUuids("normal prompt with no ids"), []);

    // SH-1: Never trigger on bare UUIDs inside file paths, URLs, logs, quotes, code fences, or non-session text
    assert.deepEqual(
      extractCandidateSessionUuids(
        `Inspect C:\\Users\\Alex\\.gemini\\antigravity\\brain\\${u1}\\.system_generated\\logs\\transcript.jsonl`,
      ),
      [],
    );
    assert.deepEqual(
      extractCandidateSessionUuids(
        `Check file:///C:/Users/Alex/brain/${u1}/state.json and ${u2}.json`,
      ),
      [],
    );
    assert.deepEqual(
      extractCandidateSessionUuids(
        [
          `> Resume session ${u1}`,
          `@[Quote] Continue ${u2}`,
          `{"conversationId": "${u3}", "sender": "system"}`,
          "```json",
          `Continue session ${u4}`,
          "```",
        ].join("\n"),
      ),
      [],
    );
    assert.deepEqual(
      extractCandidateSessionUuids(`Fix row id ${u1} in postgres users table`),
      [],
    );
    // Explicit RU session reference and explicit conversation:// protocol still match
    assert.deepEqual(extractCandidateSessionUuids(`Продолжи сессию ${u1}`), [u1]);
    assert.deepEqual(extractCandidateSessionUuids(`See conversation://${u2}`), [u2]);
  });

  it("honors AGY_FAST_SESSION_HANDOFF env kill-switch and config.json sessionHandoff flag", async () => {
    const cfgCache = path.join(tmpRoot, "cfg-cache");
    await fs.mkdir(cfgCache, { recursive: true });
    assert.equal(isSessionHandoffEnabled({ AGY_FAST_CACHE_DIR: cfgCache }), true);
    assert.equal(
      isSessionHandoffEnabled({ AGY_FAST_CACHE_DIR: cfgCache, AGY_FAST_SESSION_HANDOFF: "0" }),
      false,
    );
    assert.equal(
      isSessionHandoffEnabled({ AGY_FAST_CACHE_DIR: cfgCache, AGY_FAST_SESSION_HANDOFF: "off" }),
      false,
    );

    await fs.writeFile(
      path.join(cfgCache, "config.json"),
      JSON.stringify({ sessionHandoff: false }),
      "utf8",
    );
    assert.equal(isSessionHandoffEnabled({ AGY_FAST_CACHE_DIR: cfgCache }), false);
    assert.equal(
      isSessionHandoffEnabled({ AGY_FAST_CACHE_DIR: cfgCache, AGY_FAST_SESSION_HANDOFF: "1" }),
      true,
    );
  });

  it("loads active transcript fail-open, strips thinking & rewound branches, and hydrates truncated fields", async () => {
    const compactPath = await writeSessionTranscript(appDataDir, UUID_A, [
      "{malformed json line",
      {
        step_index: 0,
        type: "USER_INPUT",
        content: "Initial request\n<truncated 120 bytes>",
        truncated_fields: ["content"],
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        thinking: "SECRET_THOUGHT_REWOUND_BRANCH",
        response: "Wrong branch answer that will be rewound",
      },
      {
        step_index: 2,
        type: "GENERIC",
        rewound: true,
        content: "Explicitly marked rewound step",
      },
      {
        // Implicit rollback back to step_index 1
        step_index: 1,
        type: "PLANNER_RESPONSE",
        thinking: "SECRET_THOUGHT_ACTIVE_BRANCH",
        thought: "ANOTHER_SECRET_THOUGHT",
        response: "Clean active branch answer",
      },
    ]);

    const fullPath = await writeSessionTranscript(
      appDataDir,
      UUID_A,
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          content: "Initial request with full hydrated invariant details",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          thinking: "SECRET_THOUGHT_ACTIVE_BRANCH",
          response: "Clean active branch answer",
        },
      ],
      { fileName: "transcript_full.jsonl" },
    );

    assert.equal(hasLocalTranscriptSync(appDataDir, UUID_A), true);
    assert.equal(hasLocalTranscriptSync(appDataDir, "ffffffff-ffff-ffff-ffff-ffffffffffff"), false);

    const loaded = await loadActiveTranscript(compactPath, fullPath);
    assert.equal(loaded.malformedLines, 1);
    assert.equal(loaded.rewoundSteps, 2);
    assert.equal(loaded.steps.length, 2);
    assert.equal(loaded.steps[0]?.content, "Initial request with full hydrated invariant details");
    assert.equal(loaded.steps[1]?.response, "Clean active branch answer");
    assert.equal("thinking" in (loaded.steps[1] as Record<string, unknown>), false);
    assert.equal("thought" in (loaded.steps[1] as Record<string, unknown>), false);
  });

  it("builds bounded digest with CHECKPOINT, thinking stripped, read_file stripped, preserve & dropTopics, and qa mode", async () => {
    const verboseReadBody = Array.from(
      { length: 220 },
      (_, i) => `${i + 1}: const VERBOSE_READ_BODY_SECRET_${i} = ${i};`,
    ).join("\n");

    await writeSessionTranscript(appDataDir, UUID_B, [
      {
        step_index: 0,
        type: "USER_INPUT",
        content:
          "We MUST keep zero external dependencies in src/utils/session-handoff.ts. Also pin TOKEN_INVARIANT_42.",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        thinking: "HIDDEN_THINKING_PRE_CHECKPOINT_DO_NOT_LEAK",
        response: "Understood, keeping zero external deps and TOKEN_INVARIANT_42.",
        tool_calls: [
          {
            id: "tc1",
            name: "edit_file",
            args: { Path: '"src/utils/session-handoff.ts"' },
          },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        tool_call_id: "tc1",
        content: "Updated src/utils/session-handoff.ts",
      },
      {
        step_index: 3,
        type: "CHECKPOINT",
        content:
          "Checkpoint summary: completed parser design for src/utils/session-handoff.ts with zero external dependencies.",
      },
      {
        step_index: 4,
        type: "USER_INPUT",
        content: "Let us also discuss css-logo styling tweaks that are already done.",
      },
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        thinking: "HIDDEN_THINKING_DROPPED_TOPIC",
        response: "Finished the css-logo color update and closed that task.",
      },
      {
        step_index: 6,
        type: "USER_INPUT",
        content: "Now inspect src/cli-runner.ts and run tests.",
      },
      {
        step_index: 7,
        type: "PLANNER_RESPONSE",
        thinking: "HIDDEN_THINKING_POST_CHECKPOINT_DO_NOT_LEAK",
        response: "Checked cli-runner and ran the unit test suite.",
        tool_calls: [
          {
            id: "tc_read",
            name: "read_file",
            args: { Path: '"src/cli-runner.ts"', StartLine: "1", EndLine: "220" },
          },
          {
            id: "tc_cmd",
            name: "run_command",
            args: { CommandLine: '"npm run typecheck"' },
          },
        ],
      },
      {
        step_index: 8,
        type: "GENERIC",
        tool_call_id: "tc_read",
        content: `Showing lines 1-220 of 220\n${verboseReadBody}`,
      },
      {
        step_index: 9,
        type: "GENERIC",
        tool_call_id: "tc_cmd",
        content: "Created At: 2026-12-13\nCompleted At: 2026-12-13\nTypecheck passed cleanly.",
      },
      // Rewound step to verify counter in header
      {
        step_index: 10,
        type: "PLANNER_RESPONSE",
        isRewound: true,
        response: "REWOUND_RESPONSE_MUST_NOT_APPEAR",
      },
    ]);

    // 1. Default compact mode with preserve + dropTopics + conversation:// prefix
    const res = await buildSessionDigest({
      appDataDir,
      target: `conversation://${UUID_B}`,
      preserve: "TOKEN_INVARIANT_42",
      dropTopics: "css-logo",
    });

    assert.equal(res.ok, true, res.error);
    assert.equal(res.hasCheckpoint, true);
    assert.equal(res.rewoundSteps, 1);
    assert.ok(Buffer.byteLength(res.digest, "utf8") <= DEFAULT_HANDOFF_MAX_BYTES);
    assert.match(
      res.digest,
      /^\[agy-fast handoff\] id=aaaaaaaa \| raw .+ -> .+ \(~\d+ tok, -\d+%\) \| stripped 1 rewound/,
    );
    assert.match(res.digest, /## Pinned Invariants/);
    assert.match(res.digest, /TOKEN_INVARIANT_42/);
    assert.match(res.digest, /src\/utils\/session-handoff\.ts/);
    assert.match(res.digest, /## Pre-Checkpoint Requests/);
    assert.match(res.digest, /## Latest Checkpoint/);
    assert.match(res.digest, /## Post-Checkpoint Dialogue/);
    // Thinking & rewound branch stripped
    assert.doesNotMatch(res.digest, /HIDDEN_THINKING_/);
    assert.doesNotMatch(res.digest, /REWOUND_RESPONSE_MUST_NOT_APPEAR/);
    // Verbose read_file body stripped
    assert.doesNotMatch(res.digest, /VERBOSE_READ_BODY_SECRET_/);
    assert.match(res.digest, /read_file body stripped/);
    // Non-read_file command output preserved concisely
    assert.match(res.digest, /Typecheck passed cleanly/);
    // Finished topic folded to 1 line
    assert.match(res.digest, /\[folded topic "css-logo"\]/);
    assert.doesNotMatch(res.digest, /Finished the css-logo color update/);

    // 2. Prefix lookup works & mode: "qa" strips tool traces
    const qaRes = await buildSessionDigest({
      appDataDir,
      target: "aaaaaaaa",
      mode: "qa",
    });
    assert.equal(qaRes.ok, true, qaRes.error);
    assert.doesNotMatch(qaRes.digest, /run_command/);
    assert.doesNotMatch(qaRes.digest, /read_file body stripped/);
    assert.match(qaRes.digest, /Checked cli-runner and ran the unit test suite/);
  });

  it("enforces strict <= maxBytes UTF-8 cap even on huge multi-byte transcripts and falls back compact->qa", async () => {
    const hugeLines: Array<Record<string, unknown>> = [];
    for (let t = 0; t < 25; t++) {
      hugeLines.push({
        step_index: t * 3,
        type: "USER_INPUT",
        content: `Turn ${t}: Проверка UTF-8 кириллицы и 日本語 — ${"текст ".repeat(40)}`,
      });
      hugeLines.push({
        step_index: t * 3 + 1,
        type: "PLANNER_RESPONSE",
        thinking: `THOUGHT_${t}_${"x".repeat(400)}`,
        response: `Ответ ${t}: ${"результат ".repeat(30)}`,
        tool_calls: [
          {
            id: `cmd_${t}`,
            name: "run_command",
            args: { CommandLine: `"echo turn-${t}"` },
          },
        ],
      });
      hugeLines.push({
        step_index: t * 3 + 2,
        type: "GENERIC",
        tool_call_id: `cmd_${t}`,
        content: `STDOUT_${t}: ${"logline ".repeat(120)}`,
      });
    }
    await writeSessionTranscript(appDataDir, UUID_C, hugeLines);

    const res = await buildSessionDigest({
      appDataDir,
      target: UUID_C,
      mode: "compact",
      maxBytes: 8500,
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.fellBackToQa, true);
    assert.ok(
      Buffer.byteLength(res.digest, "utf8") <= 8500,
      `Expected <= 8500 bytes, got ${Buffer.byteLength(res.digest, "utf8")}`,
    );
    assert.doesNotMatch(res.digest, /THOUGHT_/);
  });

  it("evaluateSessionHandoffHook handles fast-path, /compact, self-UUID, kill-switch, dedupe, and inline vs spill", async () => {
    const hookCache = path.join(tmpRoot, "hook-cache");
    const stateDir = path.join(hookCache, "handoff-state");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGY_FAST_CACHE_DIR: hookCache,
    };
    delete env.AGY_FAST_SESSION_HANDOFF;
    delete env.AGY_FAST_SPILL;

    // 1. Fast-path no-UUID exit: zero disk I/O (stateDir must not be created!)
    const noUuidRes = await evaluateSessionHandoffHook(
      {
        conversationId: CURRENT_CONV_ID,
        lastUserInput: "Fix the failing test in src/cli-runner.ts",
        invocationNum: 0,
      },
      { appDataDir, stateDir, env },
    );
    assert.deepEqual(noUuidRes, {});
    await assert.rejects(fs.stat(stateDir));

    // 2. /compact skip even if UUID is present
    const compactSkip = await evaluateSessionHandoffHook(
      {
        conversationId: CURRENT_CONV_ID,
        lastUserInput: `/compact keep notes from ${UUID_B}`,
        invocationNum: 0,
      },
      { appDataDir, stateDir, env },
    );
    assert.deepEqual(compactSkip, {});

    // 3. Self-UUID exclusion
    const selfSkip = await evaluateSessionHandoffHook(
      {
        conversationId: UUID_B,
        lastUserInput: `Review conversation://${UUID_B}`,
        invocationNum: 0,
      },
      { appDataDir, stateDir, env },
    );
    assert.deepEqual(selfSkip, {});

    // 4. invocationNum > 0 skip
    const followUpSkip = await evaluateSessionHandoffHook(
      {
        conversationId: CURRENT_CONV_ID,
        lastUserInput: `Continue ${UUID_B}`,
        invocationNum: 1,
      },
      { appDataDir, stateDir, env },
    );
    assert.deepEqual(followUpSkip, {});

    // 5. Kill-switch AGY_FAST_SESSION_HANDOFF=0
    const killed = await evaluateSessionHandoffHook(
      {
        conversationId: CURRENT_CONV_ID,
        lastUserInput: `Continue ${UUID_B}`,
        invocationNum: 0,
      },
      {
        appDataDir,
        stateDir,
        env: { ...env, AGY_FAST_SESSION_HANDOFF: "0" },
      },
    );
    assert.deepEqual(killed, {});

    // 6. Inline delivery (digest <= 3500 B) + dedupe on repeated identical turn
    const nowMs = Date.now();
    // Pre-plant an expired (> 7d) state file to verify pruning
    await fs.mkdir(stateDir, { recursive: true });
    const staleFile = path.join(stateDir, "stale-old-conv.json");
    await fs.writeFile(staleFile, JSON.stringify({ updatedAtMs: 0, hashes: ["old"] }), "utf8");
    const oldDate = new Date(nowMs - HANDOFF_STATE_TTL_MS - 60_000);
    await fs.utimes(staleFile, oldDate, oldDate);

    const firstInline = await evaluateSessionHandoffHook(
      {
        conversationId: CURRENT_CONV_ID,
        lastUserInput: `Pick up work from conversation://${UUID_B}`,
        invocationNum: 0,
      },
      { appDataDir, stateDir, env, nowMs },
    );
    const msg1 = firstInline.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.ok(msg1.length > 0, "Expected inline handoff digest");
    assert.ok(Buffer.byteLength(msg1, "utf8") <= HANDOFF_INLINE_THRESHOLD_BYTES);
    assert.match(msg1, /^\[agy-fast handoff\] id=aaaaaaaa/);
    assert.match(msg1, /Latest Checkpoint/);
    // Stale >7d state file was pruned
    await assert.rejects(fs.stat(staleFile));

    // Repeated identical turn -> deduplicated ({})
    const dupRes = await evaluateSessionHandoffHook(
      {
        conversationId: CURRENT_CONV_ID,
        lastUserInput: `Pick up work from conversation://${UUID_B}`,
        invocationNum: 0,
      },
      { appDataDir, stateDir, env, nowMs: nowMs + 1000 },
    );
    assert.deepEqual(dupRes, {});

    // 7. Spill delivery when digest > 3500 B (UUID_C produces ~8 KB digest)
    const spillRes = await evaluateSessionHandoffHook(
      {
        conversationId: CURRENT_CONV_ID,
        lastUserInput: `Also check huge session ${UUID_C}`,
        invocationNum: 0,
      },
      { appDataDir, stateDir, env, nowMs: nowMs + 2000 },
    );
    const spillMsg = spillRes.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(spillMsg, /\[agy-fast handoff\] Pre-cleaned digest for session 99999999/);
    const pathMatch = /read_file\("([^"]+)"\)/.exec(spillMsg);
    assert.ok(pathMatch?.[1], `Expected read_file("<spillPath>") in: ${spillMsg}`);
    const spillFilePath = pathMatch[1];
    assert.match(path.basename(spillFilePath), SPILL_FILENAME_RE);
    assert.match(path.basename(spillFilePath), /-handoff-/);
    const spillContents = await fs.readFile(spillFilePath, "utf8");
    assert.ok(Buffer.byteLength(spillContents, "utf8") > HANDOFF_INLINE_THRESHOLD_BYTES);
    assert.ok(Buffer.byteLength(spillContents, "utf8") <= DEFAULT_HANDOFF_MAX_BYTES);
    assert.match(spillContents, /^\[agy-fast handoff\] id=99999999/);

    // 8. When spill is disabled (AGY_FAST_SPILL=0), > 3500 B digest falls back to inline truncated digest
    const noSpillConv = "12121212-3434-5656-7878-909090909090";
    const fallbackRes = await evaluateSessionHandoffHook(
      {
        conversationId: noSpillConv,
        lastUserInput: `Check huge session ${UUID_C}`,
        invocationNum: 0,
      },
      {
        appDataDir,
        stateDir,
        env: { ...env, AGY_FAST_SPILL: "0" },
        nowMs: nowMs + 3000,
      },
    );
    const fallbackMsg = fallbackRes.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(fallbackMsg, /^\[agy-fast handoff\] id=99999999/);
    assert.ok(Buffer.byteLength(fallbackMsg, "utf8") <= HANDOFF_INLINE_THRESHOLD_BYTES);
    assert.doesNotMatch(fallbackMsg, /read_file\("/);
  });

  it("supports listLocalSessions, searchLocalSessions (excluding thinking), and --cli handoff subcommands", async () => {
    const cliAppData = path.join(tmpRoot, "cli-appdata");
    const olderId = "10000000-0000-0000-0000-000000000001";
    const newerId = "20000000-0000-0000-0000-000000000002";

    await writeSessionTranscript(
      cliAppData,
      olderId,
      [
        { step_index: 0, type: "USER_INPUT", content: "Build auth middleware for API" },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          thinking: "UNIQUE_THINKING_ONLY_TOKEN_XYZ",
          response: "Implemented JWT middleware in src/auth.ts.",
          tool_calls: [
            {
              id: "c1",
              name: "run_command",
              args: { CommandLine: '"vitest run auth.test.ts"' },
            },
          ],
        },
        { step_index: 2, type: "GENERIC", tool_call_id: "c1", content: "12 auth tests passed" },
      ],
      { mtimeMs: Date.now() - 60_000 },
    );

    await writeSessionTranscript(
      cliAppData,
      newerId,
      [
        { step_index: 0, type: "USER_INPUT", content: "Refactor database pool" },
        { step_index: 1, type: "CHECKPOINT", content: "Pool refactor done." },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          response: "Database pool tests green.",
        },
      ],
      { mtimeMs: Date.now() },
    );

    // 1. listLocalSessions orders newest first
    const listed = await listLocalSessions({ appDataDir: cliAppData, limit: 10 });
    assert.equal(listed.length, 2);
    assert.equal(listed[0]?.convId, newerId);
    assert.equal(listed[0]?.hasCheckpoint, true);
    assert.equal(listed[1]?.convId, olderId);
    assert.equal(listed[1]?.hasCheckpoint, false);

    // 2. searchLocalSessions never matches thinking
    const thinkingHits = await searchLocalSessions({
      appDataDir: cliAppData,
      query: "UNIQUE_THINKING_ONLY_TOKEN_XYZ",
      scope: "all",
    });
    assert.equal(thinkingHits.length, 0);

    // 3. scope: "commands" finds command call/output, not QA-only text
    const cmdHits = await searchLocalSessions({
      appDataDir: cliAppData,
      query: "vitest run auth",
      scope: "commands",
    });
    assert.equal(cmdHits.length, 1);
    assert.equal(cmdHits[0]?.convId, olderId);
    assert.equal(cmdHits[0]?.kind, "command");

    const cmdQaMiss = await searchLocalSessions({
      appDataDir: cliAppData,
      query: "vitest run auth",
      scope: "qa",
    });
    assert.equal(cmdQaMiss.length, 0);

    // 4. --cli handoff subcommands via built dist/mcp-server.mjs
    const listCli = await runSubprocess(process.execPath, [
      MCP_SERVER_SCRIPT,
      "--cli",
      "handoff",
      "--list",
      "--app-data",
      cliAppData,
    ]);
    assert.equal(listCli.code, 0, listCli.stderr);
    assert.match(listCli.stdout, /20000000.*\[checkpoint\]/);
    assert.match(listCli.stdout, /10000000/);

    const queryCli = await runSubprocess(process.execPath, [
      MCP_SERVER_SCRIPT,
      "--cli",
      "handoff",
      "--query",
      "JWT middleware",
      "--scope",
      "qa",
      "--app-data",
      cliAppData,
    ]);
    assert.equal(queryCli.code, 0, queryCli.stderr);
    assert.match(queryCli.stdout, /10000000.*\[assistant\].*JWT middleware/);

    const digestCli = await runSubprocess(process.execPath, [
      MCP_SERVER_SCRIPT,
      "--cli",
      "handoff",
      "20000000",
      "--mode",
      "qa",
      "--max-bytes",
      "4000",
      "--app-data",
      cliAppData,
    ]);
    assert.equal(digestCli.code, 0, digestCli.stderr);
    assert.match(digestCli.stdout, /^\[agy-fast handoff\] id=20000000/);
    assert.ok(Buffer.byteLength(digestCli.stdout, "utf8") <= 4001);

    const helpCli = await runSubprocess(process.execPath, [
      MCP_SERVER_SCRIPT,
      "--cli",
      "--help",
    ]);
    assert.equal(helpCli.code, 0);
    assert.match(helpCli.stdout, /handoff\s+\[target\]/);
  });

  it("executes dist/pre-invocation-handoff.mjs and hooks.json PreInvocation command end-to-end", async () => {
    const hooksConfig = JSON.parse(
      await fs.readFile(path.resolve(process.cwd(), "hooks.json"), "utf8"),
    ) as {
      "agy-fast-session-handoff": { PreInvocation: Array<{ command: string; timeout: number }> };
    };
    const hookEntry = hooksConfig["agy-fast-session-handoff"]?.PreInvocation?.[0];
    assert.ok(hookEntry, "Expected agy-fast-session-handoff.PreInvocation in hooks.json");
    assert.equal(hookEntry.timeout, 5);
    // Keep portable shell loader free of platform-divergent metacharacters
    assert.doesNotMatch(hookEntry.command, /[$%!<>|&`\\]/);

    const subCache = path.join(tmpRoot, "subproc-cache");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PLUGIN_ROOT: process.cwd(),
      AGY_FAST_CACHE_DIR: subCache,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    };
    delete env.AGY_FAST_SESSION_HANDOFF;

    // 1. Direct dist/pre-invocation-handoff.mjs fast-path (no UUID)
    const fastRes = await runSubprocess(process.execPath, [HOOK_SCRIPT], {
      env,
      stdin: JSON.stringify({
        conversationId: CURRENT_CONV_ID,
        lastUserInput: "No session reference here",
        invocationNum: 0,
      }),
    });
    assert.equal(fastRes.code, 0, fastRes.stderr);
    assert.deepEqual(JSON.parse(fastRes.stdout), {});

    // 2. hooks.json PreInvocation shell command injects handoff digest
    const hookRes = await runSubprocess(hookEntry.command, [], {
      shell: true,
      env,
      stdin: JSON.stringify({
        conversationId: "33333333-4444-5555-6666-777777777777",
        lastUserInput: `Resume from conversation://${UUID_B}`,
        artifactDirectoryPath: path.join(appDataDir, "brain", "33333333-4444-5555-6666-777777777777"),
        invocationNum: 0,
      }),
    });
    assert.equal(hookRes.code, 0, hookRes.stderr);
    assert.equal(hookRes.stderr, "");
    const parsed = JSON.parse(hookRes.stdout) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
    };
    const injected = parsed.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(injected, /^\[agy-fast handoff\] id=aaaaaaaa/);
  });

  it("installer copies dist/pre-invocation-handoff.mjs and updates --node-path on both SessionStart and PreInvocation hooks", async () => {
    const instHome = path.join(tmpRoot, "inst-home");
    await fs.mkdir(instHome, { recursive: true });
    const instScript = path.resolve(process.cwd(), "scripts", "install.mjs");
    const instEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: instHome,
      USERPROFILE: instHome,
      AGY_FAST_AUTO_UPDATE: "off",
      AGY_FAST_CACHE_DIR: path.join(instHome, ".gemini", "cache", "agy-fast"),
    };
    delete instEnv.GEMINI_HOME;
    delete instEnv.AGY_FAST_NODE_PATH;
    if (process.platform === "win32") {
      const drive = path.parse(instHome).root.replace(/[\\/]+$/, "");
      instEnv.HOMEDRIVE = drive;
      instEnv.HOMEPATH = instHome.slice(drive.length);
    }

    const instRes = await runSubprocess(
      process.execPath,
      [instScript, "install", "--no-enable", "--no-acp"],
      { env: instEnv },
    );
    assert.equal(instRes.code, 0, instRes.stderr);

    const pluginDir = path.join(instHome, ".gemini", "config", "plugins", "agy-fast");
    const hookStat = await fs.stat(path.join(pluginDir, "dist", "pre-invocation-handoff.mjs"));
    assert.ok(hookStat.isFile());

    const installedHooks = JSON.parse(
      await fs.readFile(path.join(pluginDir, "hooks.json"), "utf8"),
    ) as {
      "agy-fast-snapshot": { SessionStart: Array<{ command: string }> };
      "agy-fast-session-handoff": { PreInvocation: Array<{ command: string }> };
    };
    const ssCmd = installedHooks["agy-fast-snapshot"].SessionStart[0]!.command;
    const piCmd = installedHooks["agy-fast-session-handoff"].PreInvocation[0]!.command;
    assert.equal(ssCmd.startsWith("node "), false, "SessionStart should have pinned node path");
    assert.equal(piCmd.startsWith("node "), false, "PreInvocation should have pinned node path");

    // Switching --node-path node reverts both hooks cleanly
    const bareRes = await runSubprocess(
      process.execPath,
      [instScript, "config", "--no-acp", "--node-path", "node"],
      { env: instEnv },
    );
    assert.equal(bareRes.code, 0, bareRes.stderr);
    const bareHooks = JSON.parse(
      await fs.readFile(path.join(pluginDir, "hooks.json"), "utf8"),
    ) as {
      "agy-fast-snapshot": { SessionStart: Array<{ command: string }> };
      "agy-fast-session-handoff": { PreInvocation: Array<{ command: string }> };
    };
    assert.match(bareHooks["agy-fast-snapshot"].SessionStart[0]!.command, /^node -e /);
    assert.match(bareHooks["agy-fast-session-handoff"].PreInvocation[0]!.command, /^node -e /);
  });
});
