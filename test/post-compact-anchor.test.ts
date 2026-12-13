import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildPostCompactAnchor,
  clearUnresolvedOnCleanCommit,
  extractCheckIdentity,
  extractUserRedlines,
  findLatestCheckpointMarker,
  reconcileCheckOutcomes,
  type UnresolvedCheckFailure,
} from "../src/utils/post-compact-anchor.js";
import {
  evaluateCompactAnchorHook,
  STATE_TTL_MS,
} from "../src/pre-invocation-compact-anchor.js";
import { applyNodeCommandToHooksConfig } from "../src/utils/updater-core.js";

const HOOK_SCRIPT = path.resolve(
  process.cwd(),
  "dist",
  "pre-invocation-compact-anchor.mjs",
);

function runSubprocess(
  cmd: string,
  args: string[],
  stdinText: string,
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; shell?: boolean } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd ?? process.cwd(),
      env: opts.env ?? process.env,
      shell: opts.shell ?? false,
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
}

describe("post-compact-anchor: check identity & reconciliation", () => {
  it("normalizes common check commands into stable identity buckets", () => {
    assert.equal(
      extractCheckIdentity("npx vitest run test/auth.test.ts"),
      "vitest:test/auth.test.ts",
    );
    assert.equal(
      extractCheckIdentity("CI=1 npx vitest run ./test/auth.test.ts --reporter=verbose"),
      "vitest:test/auth.test.ts",
    );
    assert.equal(extractCheckIdentity("vitest"), "vitest");
    assert.equal(extractCheckIdentity("npx jest --ci --runInBand"), "jest");
    assert.equal(extractCheckIdentity("pytest -q"), "pytest");
    assert.equal(
      extractCheckIdentity("python3 -m pytest tests/test_api.py -k login"),
      "pytest:tests/test_api.py",
    );
    assert.equal(extractCheckIdentity("npx tsc --noEmit"), "tsc");
    assert.equal(
      extractCheckIdentity("cd packages/app && tsc -p tsconfig.build.json --noEmit"),
      "tsc",
    );
    assert.equal(extractCheckIdentity("npx eslint ."), "eslint");
    assert.equal(extractCheckIdentity("cargo test --workspace"), "cargo:test");
    assert.equal(
      extractCheckIdentity("cargo +nightly clippy --all-targets -- -D warnings"),
      "cargo:clippy",
    );
    assert.equal(extractCheckIdentity("go test ./..."), "go:test");
    assert.equal(extractCheckIdentity("npm test"), "npm:test");
    assert.equal(extractCheckIdentity("npm run check:pr"), "npm:run:check:pr");
    assert.equal(
      extractCheckIdentity("NODE_ENV=test pnpm --silent run typecheck"),
      "pnpm:run:typecheck",
    );
    assert.equal(extractCheckIdentity("CI=1 ruff check src/"), "ruff:check");
    assert.equal(extractCheckIdentity("make test"), "make:test");
  });

  it("passing vitest does NOT erase failing tsc, while passing tsc DOES clear it", () => {
    let unresolved: UnresolvedCheckFailure[] = [];

    // 1. tsc fails
    unresolved = reconcileCheckOutcomes(unresolved, {
      command: "npx tsc --noEmit",
      ok: false,
      exitCode: 2,
      summary: "TS2322 in src/auth.ts:14",
    });
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0]!.identity, "tsc");

    // 2. Unrelated vitest passes -> must NOT erase failing tsc
    unresolved = reconcileCheckOutcomes(unresolved, {
      command: "npx vitest run test/auth.test.ts",
      ok: true,
      exitCode: 0,
    });
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0]!.identity, "tsc");

    // 3. Another check (eslint) fails -> both tsc and eslint tracked
    unresolved = reconcileCheckOutcomes(unresolved, {
      command: "npx eslint .",
      ok: false,
      exitCode: 1,
    });
    assert.equal(unresolved.length, 2);

    // 4. tsc passes (with different flags) -> clears ONLY tsc, keeps eslint
    unresolved = reconcileCheckOutcomes(unresolved, {
      command: "tsc -p tsconfig.json --noEmit",
      ok: true,
      exitCode: 0,
    });
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0]!.identity, "eslint");

    // 5. Capped at 12 entries
    let capped: UnresolvedCheckFailure[] = [];
    for (let i = 1; i <= 15; i++) {
      capped = reconcileCheckOutcomes(capped, {
        command: `npm run check-${i}`,
        ok: false,
      });
    }
    assert.equal(capped.length, 12);
    assert.equal(capped[0]!.identity, "npm:run:check-4");
    assert.equal(capped[11]!.identity, "npm:run:check-15");
  });

  it("clearUnresolvedOnCleanCommit clears failures on a clean commit but preserves dirty or same-HEAD failures", () => {
    const withoutSha = reconcileCheckOutcomes([], {
      command: "npx tsc --noEmit",
      ok: false,
    });
    // Dirty working tree -> keep
    assert.equal(clearUnresolvedOnCleanCommit(withoutSha, "abc1234", true).length, 1);
    // Clean commit -> cleared
    assert.deepEqual(clearUnresolvedOnCleanCommit(withoutSha, "abc1234", false), []);

    const withSha = reconcileCheckOutcomes([], {
      command: "npx tsc --noEmit",
      ok: false,
      gitHeadSha: "aaa1111",
    });
    // Still dirty on new SHA -> keep
    assert.equal(clearUnresolvedOnCleanCommit(withSha, "bbb2222", true).length, 1);
    // Clean on SAME SHA where failure happened -> keep
    assert.equal(clearUnresolvedOnCleanCommit(withSha, "aaa1111", false).length, 1);
    // Clean on NEW commit SHA -> cleared
    assert.deepEqual(clearUnresolvedOnCleanCommit(withSha, "bbb2222", false), []);
  });
});

describe("post-compact-anchor: extractUserRedlines & checkpoint markers", () => {
  it("extracts EN + RU persistent constraints, skips one-shot & non-user messages, respects maxBytes without splitting paths", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-redlines-"));
    try {
      const transcriptPath = path.join(tmpDir, "transcript.jsonl");
      const lines = [
        // Malformed JSON line (must fail-open)
        "{not valid json",
        // System / assistant / tool messages (must be ignored!)
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "Never edit /etc/hosts in system message",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          role: "assistant",
          content: "Do not touch D:\\secret\\assistant.txt from assistant",
        }),
        JSON.stringify({
          role: "tool",
          content: "Forbidden: tool output warning",
        }),
        // User message with boilerplate, code fence, persistent EN constraints, and one-shot phrase
        JSON.stringify({
          type: "USER_INPUT",
          content: [
            "<USER_REQUEST>",
            "Never edit D:\\uchitopia directly; keep main read-only.",
            "Do not delete migration files in db/migrations.",
            "Skip lint this turn only so we can inspect output.",
            "Just once ignore the timeout warning.",
            "```ts",
            "// Never trust comments inside code fences",
            "```",
            "Always keep zero external dependencies.",
            "</USER_REQUEST>",
          ].join("\n"),
        }),
        // Role-based user message with Russian constraints + one-shot RU phrase + duplicate
        JSON.stringify({
          role: "user",
          content: [
            "Никогда не трогай production базу данных.",
            "Не удаляй старые тесты, только в D:\\agy-wt\\f4 работай.",
            "В этот раз не запускай полный билд.",
            "Never edit D:\\uchitopia directly; keep main read-only.",
          ].join("\n"),
        }),
        // Long line with a deep path near the 140-char cutoff to prove paths are never split mid-token
        JSON.stringify({
          type: "USER_INPUT",
          content:
            "Must not modify any generated contract schema or lockfile anywhere inside the repository tree including D:\\uchitopia\\packages\\core\\generated\\very-deep-contract-schema.json please.",
        }),
      ];
      await fs.writeFile(transcriptPath, `${lines.join("\n")}\n`, "utf8");

      const redlines = extractUserRedlines(transcriptPath, { maxBytes: 520 });
      const joined = redlines.join("\n");

      assert.ok(Buffer.byteLength(joined, "utf8") <= 520, "must obey maxBytes=520");
      assert.ok(
        redlines.some((r) => r.includes("Never edit D:\\uchitopia directly")),
        "should extract EN 'never' + 'read-only'",
      );
      assert.ok(
        redlines.some((r) => r.includes("Do not delete migration files")),
        "should extract EN 'do not'",
      );
      assert.ok(
        redlines.some((r) => r.includes("Никогда не трогай production")),
        "should extract RU 'никогда' / 'не трогай'",
      );
      assert.ok(
        redlines.some((r) => r.includes("Не удаляй старые тесты")),
        "should extract RU 'не удаляй' / 'только в'",
      );

      // Must ignore assistant/system/tool/code-fence/one-shot
      assert.equal(joined.includes("/etc/hosts"), false);
      assert.equal(joined.includes("assistant.txt"), false);
      assert.equal(joined.includes("tool output warning"), false);
      assert.equal(joined.includes("code fences"), false);
      assert.equal(joined.includes("this turn only"), false);
      assert.equal(joined.includes("Just once"), false);
      assert.equal(joined.includes("В этот раз"), false);

      // Deduplication check
      const uchCount = redlines.filter((r) =>
        r.includes("Never edit D:\\uchitopia directly"),
      ).length;
      assert.equal(uchCount, 1);

      // Token-safe preview check on long path line
      const longOnlyPath = path.join(tmpDir, "long-path.jsonl");
      await fs.writeFile(
        longOnlyPath,
        `${JSON.stringify({
          type: "USER_INPUT",
          content:
            "Must not modify any generated contract schema or lockfile anywhere inside the repository tree including D:\\uchitopia\\packages\\core\\generated\\very-deep-contract-schema.json please.",
        })}\n`,
        "utf8",
      );
      const longRes = extractUserRedlines(longOnlyPath, { maxBytes: 520 });
      assert.equal(longRes.length, 1);
      assert.ok(longRes[0]!.length <= 140);
      // Must NOT contain a half-sliced path like `D:\uchitopia\packages\co...`
      assert.equal(longRes[0]!.includes("D:\\uchitopia\\packages\\"), false);
      assert.ok(longRes[0]!.endsWith("..."));

      // Tight maxBytes check never splits a path
      const tightPath = path.join(tmpDir, "tight.jsonl");
      await fs.writeFile(
        tightPath,
        `${JSON.stringify({
          type: "USER_INPUT",
          content:
            "Never edit D:\\uchitopia\\packages\\app\\src\\main.ts or anything else in production repo",
        })}\n`,
        "utf8",
      );
      const tightRes = extractUserRedlines(tightPath, { maxBytes: 60 });
      assert.equal(tightRes.length, 1);
      assert.ok(Buffer.byteLength(tightRes[0]!, "utf8") <= 60);
      assert.ok(
        tightRes[0]!.includes("D:\\uchitopia\\packages\\app\\src\\main.ts"),
        "intact path fits inside 60 bytes and must not be mangled",
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("finds latest CHECKPOINT marker and formats <= 1400 B anchor", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-cp-"));
    try {
      const transcriptPath = path.join(tmpDir, "transcript.jsonl");
      await fs.writeFile(
        transcriptPath,
        `${JSON.stringify({
          type: "USER_INPUT",
          content: "Never edit D:\\uchitopia directly. Only edit inside D:\\agy-wt\\f4.",
        })}\n`,
        "utf8",
      );

      assert.equal(findLatestCheckpointMarker(transcriptPath), null);

      await fs.appendFile(
        transcriptPath,
        `${JSON.stringify({ type: "CHECKPOINT", timestamp: "2026-12-13T15:00:00Z" })}\n`,
        "utf8",
      );
      const cp1 = findLatestCheckpointMarker(transcriptPath);
      assert.deepEqual(cp1, {
        index: 1,
        key: "cp:ts:2026-12-13T15:00:00Z",
        timestamp: "2026-12-13T15:00:00Z",
        userTurnsAfter: 0,
        assistantTurnsAfter: 0,
      });

      const cp2Line = JSON.stringify({ type: "CHECKPOINT", summary: "second compaction" });
      await fs.appendFile(transcriptPath, `${cp2Line}\n`, "utf8");
      const cp2 = findLatestCheckpointMarker(transcriptPath);
      assert.ok(cp2 !== null);
      assert.equal(cp2.index, 2);
      assert.match(cp2.key, /^cp:h:[0-9a-f]{12}$/);
      assert.equal(cp2.userTurnsAfter, 0);
      assert.equal(cp2.assistantTurnsAfter, 0);

      const anchor = buildPostCompactAnchor({
        transcriptPath,
        cwd: "D:\\agy-wt\\f4",
        unresolvedFailures: [
          {
            identity: "tsc",
            command: "npx tsc --noEmit",
            exitCode: 2,
            summary: "TS2322 in src/a.ts",
          },
        ],
        modifiedFiles: ["src/utils/post-compact-anchor.ts", "hooks.json"],
      });

      assert.ok(Buffer.byteLength(anchor, "utf8") <= 1400);
      assert.match(anchor, /^\[agy-fast post-compact anchor\]/);
      assert.match(anchor, /User redlines:/);
      assert.match(anchor, /Never edit D:\\uchitopia directly/);
      assert.match(anchor, /Unresolved failures:/);
      assert.match(anchor, /tsc:/);
      assert.match(anchor, /Modified files:/);

      // Enforces tight maxBytes budget too
      const smallAnchor = buildPostCompactAnchor({
        transcriptPath,
        cwd: "D:\\agy-wt\\f4",
        unresolvedFailures: [
          {
            identity: "tsc",
            command: "npx tsc --noEmit",
            exitCode: 2,
            summary: "A".repeat(120),
          },
          {
            identity: "eslint",
            command: "npx eslint .",
            exitCode: 1,
            summary: "B".repeat(120),
          },
        ],
        modifiedFiles: Array.from({ length: 20 }, (_, i) => `src/file-${i}.ts`),
        maxBytes: 320,
      });
      assert.ok(Buffer.byteLength(smallAnchor, "utf8") <= 320);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("pre-invocation-compact-anchor hook", () => {
  it("evaluates PreInvocation lifecycle: no-op before CHECKPOINT, fires once per CHECKPOINT, skips /compact, honors kill-switches, omits metadata", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hook-eval-"));
    try {
      const transcriptPath = path.join(tmpDir, "transcript.jsonl");
      const stateDir = path.join(tmpDir, "state");
      const configPath = path.join(tmpDir, "config.json");

      // 0. Before any CHECKPOINT -> strict no-op (0% cache impact)
      await fs.writeFile(
        transcriptPath,
        `${JSON.stringify({
          type: "USER_INPUT",
          content: "Never edit D:\\uchitopia directly; keep main read-only.",
        })}\n`,
        "utf8",
      );
      const beforeCp = evaluateCompactAnchorHook(
        {
          conversationId: "conv-1",
          transcriptPath,
          prompt: "continue fixing tests",
        },
        { stateDir, configPath, env: {}, skipGit: true },
      );
      assert.deepEqual(beforeCp, {});

      // Seed a stale >7-day state file to verify automatic pruning
      await fs.mkdir(stateDir, { recursive: true });
      const staleFile = path.join(stateDir, "stale-conv.json");
      await fs.writeFile(staleFile, '{"conversationId":"stale-conv"}\n', "utf8");
      const oldDate = new Date(Date.now() - STATE_TTL_MS - 60_000);
      await fs.utimes(staleFile, oldDate, oldDate);

      // 1. Append first CHECKPOINT -> /compact invocation itself must be skipped
      await fs.appendFile(
        transcriptPath,
        `${JSON.stringify({ type: "CHECKPOINT", timestamp: "2026-12-13T16:00:00Z" })}\n`,
        "utf8",
      );
      const compactSelf = evaluateCompactAnchorHook(
        {
          conversationId: "conv-1",
          transcriptPath,
          prompt: "/compact focus on remaining bugs",
        },
        { stateDir, configPath, env: {}, skipGit: true },
      );
      assert.deepEqual(compactSelf, {});

      // CA-1: Real Antigravity payload field `lastUserInput` / `last_user_input` with `/compact`
      assert.deepEqual(
        evaluateCompactAnchorHook(
          {
            conversationId: "conv-1",
            transcriptPath,
            lastUserInput: "/compact",
          },
          { stateDir, configPath, env: {}, skipGit: true },
        ),
        {},
      );
      assert.deepEqual(
        evaluateCompactAnchorHook(
          {
            conversationId: "conv-1",
            transcriptPath,
            last_user_input: " /compact keep redlines",
          },
          { stateDir, configPath, env: {}, skipGit: true },
        ),
        {},
      );

      // 2. Kill-switch via env AGY_FAST_COMPACT_ANCHOR=0
      const envKilled = evaluateCompactAnchorHook(
        {
          conversationId: "conv-1",
          transcriptPath,
          prompt: "continue",
        },
        { stateDir, configPath, env: { AGY_FAST_COMPACT_ANCHOR: "0" }, skipGit: true },
      );
      assert.deepEqual(envKilled, {});

      // 3. Kill-switch via config.json compactAnchor: false
      await fs.writeFile(configPath, JSON.stringify({ compactAnchor: false }), "utf8");
      const cfgKilled = evaluateCompactAnchorHook(
        {
          conversationId: "conv-1",
          transcriptPath,
          prompt: "continue",
        },
        { stateDir, configPath, env: {}, skipGit: true },
      );
      assert.deepEqual(cfgKilled, {});
      await fs.rm(configPath, { force: true });

      // 4. First real turn after CHECKPOINT #1 -> fires ONCE and omits `metadata`
      const firstFire = evaluateCompactAnchorHook(
        {
          conversationId: "conv-1",
          transcriptPath,
          prompt: "now run the tests",
        },
        { stateDir, configPath, env: {}, skipGit: true },
      );
      assert.ok(Array.isArray(firstFire.injectSteps) && firstFire.injectSteps.length === 1);
      const step = firstFire.injectSteps[0]!;
      assert.deepEqual(Object.keys(step), ["systemMessage"]);
      assert.equal("metadata" in step, false, "must strictly omit metadata field");
      assert.match(step.systemMessage.systemMessage, /\[agy-fast post-compact anchor\]/);
      assert.match(step.systemMessage.systemMessage, /Never edit D:\\uchitopia directly/);

      // Stale >7-day state file should be pruned
      await assert.rejects(fs.stat(staleFile));

      // 5. Second turn on same CHECKPOINT #1 -> deduplicated (no-op)
      const secondTurn = evaluateCompactAnchorHook(
        {
          conversationId: "conv-1",
          transcriptPath,
          prompt: "next step",
        },
        { stateDir, configPath, env: {}, skipGit: true },
      );
      assert.deepEqual(secondTurn, {});

      // 6. Append SECOND CHECKPOINT -> fires ONCE again!
      await fs.appendFile(
        transcriptPath,
        `${JSON.stringify({ type: "CHECKPOINT", timestamp: "2026-12-13T17:00:00Z" })}\n`,
        "utf8",
      );
      const secondFire = evaluateCompactAnchorHook(
        {
          conversationId: "conv-1",
          transcriptPath,
          prompt: "resume after second compact",
        },
        { stateDir, configPath, env: {}, skipGit: true },
      );
      assert.ok(Array.isArray(secondFire.injectSteps) && secondFire.injectSteps.length === 1);
      assert.deepEqual(Object.keys(secondFire.injectSteps[0]!), ["systemMessage"]);

      // 7. Subsequent turn after CHECKPOINT #2 -> deduplicated again
      const thirdTurn = evaluateCompactAnchorHook(
        {
          conversationId: "conv-1",
          transcriptPath,
          prompt: "still working",
        },
        { stateDir, configPath, env: {}, skipGit: true },
      );
      assert.deepEqual(thirdTurn, {});
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("prevents spam regressions: tail-window offset shift, stale checkpoints, modified-files-only, and pasted telemetry quotes", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-anchor-reg-"));
    try {
      const stateDir = path.join(tmpDir, "state");
      const configPath = path.join(tmpDir, "config.json");

      // Regression 1: Growing transcript exceeding tail cap must keep marker.key 100% invariant
      const bigPath = path.join(tmpDir, "big.jsonl");
      const padLine = JSON.stringify({ type: "GENERIC", content: "x".repeat(400) });
      await fs.writeFile(
        bigPath,
        [
          ...Array.from({ length: 12 }, () => padLine),
          JSON.stringify({
            step_index: 42,
            type: "CHECKPOINT",
            created_at: "2026-12-13T18:00:00Z",
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      const m1 = findLatestCheckpointMarker(bigPath, 2048);
      assert.ok(m1 !== null);
      assert.equal(m1.key, "cp:s42:2026-12-13T18:00:00Z");

      // Append more bytes so tail startOffset shifts
      await fs.appendFile(bigPath, `${padLine}\n`, "utf8");
      const m2 = findLatestCheckpointMarker(bigPath, 2048);
      assert.ok(m2 !== null);
      assert.equal(m2.key, m1.key, "marker.key must not shift when tail startOffset grows");

      // Regression 2: Stale checkpoint with subsequent conversation turns must NOT fire
      const stalePath = path.join(tmpDir, "stale.jsonl");
      await fs.writeFile(
        stalePath,
        [
          JSON.stringify({ type: "USER_INPUT", content: "Never edit D:\\uchitopia directly." }),
          JSON.stringify({ step_index: 10, type: "CHECKPOINT", created_at: "2026-12-11T06:00:00Z" }),
          JSON.stringify({ type: "USER_INPUT", content: "first turn after compact" }),
          JSON.stringify({ type: "PLANNER_RESPONSE", content: "ok" }),
          JSON.stringify({ type: "USER_INPUT", content: "second turn after compact" }),
          JSON.stringify({ type: "PLANNER_RESPONSE", content: "done" }),
        ].join("\n") + "\n",
        "utf8",
      );
      const staleMarker = findLatestCheckpointMarker(stalePath);
      assert.equal(staleMarker?.userTurnsAfter, 2);
      assert.equal(staleMarker?.assistantTurnsAfter, 2);
      const staleRes = evaluateCompactAnchorHook(
        { conversationId: "stale-conv", transcriptPath: stalePath, prompt: "next" },
        { stateDir, configPath, env: {}, skipGit: true },
      );
      assert.deepEqual(staleRes, {});

      // Regression 3: Zero redlines + zero unresolved failures -> never emit Modified-files-only anchor
      const emptySignalsPath = path.join(tmpDir, "empty-signals.jsonl");
      await fs.writeFile(
        emptySignalsPath,
        [
          JSON.stringify({ type: "USER_INPUT", content: "Please check why tests are slow." }),
          JSON.stringify({ type: "CHECKPOINT", created_at: "2026-12-13T19:00:00Z" }),
        ].join("\n") + "\n",
        "utf8",
      );
      assert.equal(
        buildPostCompactAnchor({
          transcriptPath: emptySignalsPath,
          cwd: "D:\\uchitopia",
          modifiedFiles: ["a.ts", "b.ts", "c.ts"],
        }),
        "",
      );
      const emptyHookRes = evaluateCompactAnchorHook(
        {
          conversationId: "empty-conv",
          transcriptPath: emptySignalsPath,
          modifiedFiles: ["a.ts", "b.ts"],
          prompt: "continue",
        },
        { stateDir, configPath, env: {}, skipGit: true },
      );
      assert.deepEqual(emptyHookRes, {});

      // Regression 4: Pasted telemetry mentioning "read-only" or quoted/long paragraphs must NOT trigger redlines
      const telemetryPath = path.join(tmpDir, "telemetry.jsonl");
      await fs.writeFile(
        telemetryPath,
        [
          JSON.stringify({
            type: "USER_INPUT",
            content: [
              "> Quoted line: never edit this quoted text",
              "@[Quote] Never touch this quoted header",
              "| col | never edit table row |",
              "Цена: воркеры делают 4.65 хода на 10 операций, сгенерировали 22 768 read-only поисковых run_command.",
            ].join("\n"),
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      assert.deepEqual(extractUserRedlines(telemetryPath), []);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs E2E via dist/pre-invocation-compact-anchor.mjs and hooks.json portable loader, and pins node-path across all hooks", async () => {
    const hooksConfig = JSON.parse(
      await fs.readFile(path.resolve(process.cwd(), "hooks.json"), "utf8"),
    ) as {
      "agy-fast-snapshot": { SessionStart: Array<{ command: string; timeout: number }> };
      "agy-fast-compact-anchor": {
        PreInvocation: Array<{ command: string; timeout: number }>;
      };
    };

    const preInvEntry = hooksConfig["agy-fast-compact-anchor"]?.PreInvocation?.[0];
    assert.ok(preInvEntry, "hooks.json must define agy-fast-compact-anchor.PreInvocation");
    assert.equal(preInvEntry.timeout, 5);
    // Portable loader must stay free of cross-shell metacharacters
    assert.doesNotMatch(preInvEntry.command, /[$%!<>|&`\\]/);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hook-e2e-"));
    try {
      const cacheDir = path.join(tmpDir, "cache");
      const transcriptPath = path.join(tmpDir, "transcript.jsonl");
      const unrelatedCwd = path.join(tmpDir, "unrelated-ws");
      await fs.mkdir(unrelatedCwd, { recursive: true });

      await fs.writeFile(
        transcriptPath,
        [
          JSON.stringify({
            type: "USER_INPUT",
            content: "Do not push to remote. Не трогай main ветку.",
          }),
          JSON.stringify({
            type: "CHECKPOINT",
            timestamp: "2026-12-13T18:00:00Z",
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        AGY_FAST_CACHE_DIR: cacheDir,
        PLUGIN_ROOT: process.cwd(),
      };
      delete baseEnv.AGY_FAST_COMPACT_ANCHOR;

      const payload = JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "e2e-conv-1",
        transcriptPath,
        cwd: unrelatedCwd,
        prompt: "continue implementing",
      });

      // 1. Direct subprocess execution of built dist/pre-invocation-compact-anchor.mjs
      const directRes = await runSubprocess(process.execPath, [HOOK_SCRIPT], payload, {
        cwd: unrelatedCwd,
        env: baseEnv,
      });
      assert.equal(directRes.code, 0, directRes.stderr);
      const parsed1 = JSON.parse(directRes.stdout.trim()) as {
        injectSteps?: Array<Record<string, unknown>>;
      };
      assert.equal(parsed1.injectSteps?.length, 1);
      assert.deepEqual(Object.keys(parsed1.injectSteps![0]!), ["systemMessage"]);
      const msg1 = (parsed1.injectSteps![0]!.systemMessage as { systemMessage: string })
        .systemMessage;
      assert.match(msg1, /\[agy-fast post-compact anchor\]/);
      assert.match(msg1, /Do not push to remote/);
      assert.match(msg1, /Не трогай main ветку/);

      // 2. Second execution via hooks.json shell command -> deduplicates cleanly to {}
      const viaHooksDedup = await runSubprocess(preInvEntry.command, [], payload, {
        cwd: unrelatedCwd,
        env: baseEnv,
        shell: true,
      });
      assert.equal(viaHooksDedup.code, 0, viaHooksDedup.stderr);
      assert.deepEqual(JSON.parse(viaHooksDedup.stdout.trim()), {});

      // 3. New conversation via hooks.json shell command from unrelated CWD -> injects anchor
      const payload2 = JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "e2e-conv-2",
        transcriptPath,
        cwd: unrelatedCwd,
        prompt: "verify via hooks.json",
      });
      const viaHooksFire = await runSubprocess(preInvEntry.command, [], payload2, {
        cwd: unrelatedCwd,
        env: baseEnv,
        shell: true,
      });
      assert.equal(viaHooksFire.code, 0, viaHooksFire.stderr);
      const parsed2 = JSON.parse(viaHooksFire.stdout.trim()) as {
        injectSteps?: Array<Record<string, unknown>>;
      };
      assert.equal(parsed2.injectSteps?.length, 1);
      assert.deepEqual(Object.keys(parsed2.injectSteps![0]!), ["systemMessage"]);

      // 4. Missing plugin dir via hooks.json fails open with {}
      const isolatedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: path.join(tmpDir, "empty-home"),
        USERPROFILE: path.join(tmpDir, "empty-home"),
      };
      delete isolatedEnv.PLUGIN_ROOT;
      delete isolatedEnv.AGY_PLUGIN_ROOT;
      delete isolatedEnv.GEMINI_HOME;
      const failOpenRes = await runSubprocess(preInvEntry.command, [], payload2, {
        cwd: unrelatedCwd,
        env: isolatedEnv,
        shell: true,
      });
      assert.equal(failOpenRes.code, 0);
      assert.deepEqual(JSON.parse(failOpenRes.stdout.trim()), {});

      // 5. applyNodeCommandToHooksConfig pins Node path across ALL hooks (SessionStart + PreInvocation)
      const copiedPluginDir = path.join(tmpDir, "copied-plugin");
      await fs.mkdir(copiedPluginDir, { recursive: true });
      await fs.copyFile(
        path.resolve(process.cwd(), "hooks.json"),
        path.join(copiedPluginDir, "hooks.json"),
      );
      const pinned = await applyNodeCommandToHooksConfig(copiedPluginDir, process.execPath);
      assert.equal(pinned, true);
      const updatedHooks = JSON.parse(
        await fs.readFile(path.join(copiedPluginDir, "hooks.json"), "utf8"),
      ) as typeof hooksConfig;
      assert.equal(
        updatedHooks["agy-fast-snapshot"].SessionStart[0]!.command.startsWith("node "),
        false,
      );
      assert.equal(
        updatedHooks["agy-fast-compact-anchor"].PreInvocation[0]!.command.startsWith("node "),
        false,
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
