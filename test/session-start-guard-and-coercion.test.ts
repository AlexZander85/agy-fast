import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import { runAgyFastCli } from "../src/cli-runner.js";
import { runBatchSearch, type BatchSearchInput } from "../src/tools/batch-search.js";
import { coerceBatchSearchArgs } from "../src/utils/arg-validation.js";

const HOOK_SCRIPT = path.resolve(process.cwd(), "dist", "session-start.mjs");

function runHook(
  stdinText: string,
  extraEnv: Record<string, string | undefined> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, AGY_FAST_AUTO_UPDATE: "off" };
    delete env.ANTIGRAVITY_LS_VERSION;
    delete env.ANTIGRAVITY_APP_DATA_DIR;
    delete env.AGY_FAST_HOST;
    delete env.AGY_FAST_EDITS_FORMAT;
    delete env.AGY_FAST_CACHE_DIR;
    delete env.NODE_USE_ENV_PROXY;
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
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdinText);
  });
}

describe("session-start cache-warn & resume-ctx guards", () => {
  let workDir: string;
  let largeTranscriptPath: string;
  let exactBoundaryTranscriptPath: string;
  let smallTranscriptPath: string;

  before(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-d5-hook-"));
    await fs.writeFile(
      path.join(workDir, "package.json"),
      JSON.stringify({ name: "d5-guard-demo", scripts: { test: "node --test" } }),
      "utf8",
    );

    largeTranscriptPath = path.join(workDir, "large-transcript.jsonl");
    exactBoundaryTranscriptPath = path.join(workDir, "boundary-transcript.jsonl");
    smallTranscriptPath = path.join(workDir, "small-transcript.jsonl");

    await fs.writeFile(largeTranscriptPath, Buffer.alloc(700 * 1024, 0x61));
    await fs.writeFile(exactBoundaryTranscriptPath, Buffer.alloc(600 * 1024, 0x61));
    await fs.writeFile(smallTranscriptPath, Buffer.alloc(599 * 1024, 0x61));
  });

  after(async () => {
    await fs.rm(workDir, { recursive: true, force: true });
  });

  it("emits [cache-warn: ...] for carbon/neon/argon medium models and omits it for hydrogen-medium and -high models", async () => {
    for (const modelName of [
      "gemini-4-carbon-medium",
      "gemini-4-neon-medium",
      "gemini-4-argon-medium",
      "GEMINI-4-CARBON-MEDIUM",
    ]) {
      const res = await runHook(
        JSON.stringify({
          cwd: workDir,
          workspacePaths: [workDir],
          modelName,
        }),
      );
      assert.equal(res.code, 0);
      assert.equal(res.stderr, "");
      const msg: string = JSON.parse(res.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.equal(typeof msg, "string");
      assert.ok(Buffer.byteLength(msg, "utf8") <= 1500);
      assert.ok(
        msg.includes(
          `[cache-warn: ${modelName} has observed ~22-31% cache hit rate; prefer -high or hydrogen-medium for long sessions]`,
        ),
        `Expected cache-warn for ${modelName}, got:\n${msg}`,
      );
    }

    // snake_case model_name is also supported
    const snakeRes = await runHook(
      JSON.stringify({
        cwd: workDir,
        model_name: "gemini-4-neon-medium",
      }),
    );
    assert.equal(snakeRes.code, 0);
    const snakeMsg: string = JSON.parse(snakeRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.match(snakeMsg, /\[cache-warn: gemini-4-neon-medium has observed ~22-31% cache hit rate/);

    // hydrogen-medium, -high variants, and omitted modelName must NOT emit cache-warn
    for (const modelName of [
      "gemini-4-hydrogen-medium",
      "gemini-4-neon-high",
      "gemini-4-carbon-high",
      "gemini-4-argon-high",
      undefined,
    ]) {
      const payload: Record<string, unknown> = { cwd: workDir, workspacePaths: [workDir] };
      if (modelName !== undefined) payload.modelName = modelName;
      const res = await runHook(JSON.stringify(payload));
      assert.equal(res.code, 0);
      assert.equal(res.stderr, "");
      const msg: string = JSON.parse(res.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.doesNotMatch(
        msg,
        /\[cache-warn:/,
        `Unexpected cache-warn for model ${String(modelName)}:\n${msg}`,
      );
    }
  });

  it("emits [resume-ctx: ...] only on resume with >=600 KB transcript and silently ignores missing files", async () => {
    // 700 KB resume -> emits nudge
    const largeRes = await runHook(
      JSON.stringify({
        cwd: workDir,
        source: "resume",
        transcriptPath: largeTranscriptPath,
      }),
    );
    assert.equal(largeRes.code, 0);
    assert.equal(largeRes.stderr, "");
    const largeMsg: string = JSON.parse(largeRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.ok(Buffer.byteLength(largeMsg, "utf8") <= 1500);
    assert.ok(
      largeMsg.includes(
        "[resume-ctx: large session transcript (700 KB) — consider /compact before heavy edits]",
      ),
      `Expected 700 KB resume-ctx nudge, got:\n${largeMsg}`,
    );

    // Exact 600 KB boundary with snake_case transcript_path -> emits nudge
    const boundaryRes = await runHook(
      JSON.stringify({
        cwd: workDir,
        source: "resume",
        transcript_path: exactBoundaryTranscriptPath,
      }),
    );
    assert.equal(boundaryRes.code, 0);
    const boundaryMsg: string = JSON.parse(boundaryRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.ok(
      boundaryMsg.includes(
        "[resume-ctx: large session transcript (600 KB) — consider /compact before heavy edits]",
      ),
      `Expected 600 KB resume-ctx nudge, got:\n${boundaryMsg}`,
    );

    // Both cache-warn and resume-ctx together fit cleanly within 1500 bytes
    const combinedRes = await runHook(
      JSON.stringify({
        cwd: workDir,
        source: "resume",
        modelName: "gemini-4-argon-medium",
        transcriptPath: largeTranscriptPath,
      }),
    );
    assert.equal(combinedRes.code, 0);
    const combinedMsg: string = JSON.parse(combinedRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.ok(Buffer.byteLength(combinedMsg, "utf8") <= 1500);
    assert.match(combinedMsg, /\[cache-warn: gemini-4-argon-medium/);
    assert.match(combinedMsg, /\[resume-ctx: large session transcript \(700 KB\)/);

    // 599 KB resume -> does NOT emit nudge
    const smallRes = await runHook(
      JSON.stringify({
        cwd: workDir,
        source: "resume",
        transcriptPath: smallTranscriptPath,
      }),
    );
    assert.equal(smallRes.code, 0);
    const smallMsg: string = JSON.parse(smallRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.doesNotMatch(smallMsg, /\[resume-ctx:/);

    // Non-resume (startup / omitted source) with 700 KB transcript -> does NOT emit nudge
    for (const source of ["startup", "compact", undefined]) {
      const payload: Record<string, unknown> = {
        cwd: workDir,
        transcriptPath: largeTranscriptPath,
      };
      if (source !== undefined) payload.source = source;
      const nonResumeRes = await runHook(JSON.stringify(payload));
      assert.equal(nonResumeRes.code, 0);
      const nonResumeMsg: string = JSON.parse(nonResumeRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.doesNotMatch(nonResumeMsg, /\[resume-ctx:/);
    }

    // Missing transcriptPath -> silently ignored, no error
    const missingRes = await runHook(
      JSON.stringify({
        cwd: workDir,
        source: "resume",
        transcriptPath: path.join(workDir, "does-not-exist-transcript.jsonl"),
      }),
    );
    assert.equal(missingRes.code, 0);
    assert.equal(missingRes.stderr, "");
    const missingMsg: string = JSON.parse(missingRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.doesNotMatch(missingMsg, /\[resume-ctx:/);
    assert.match(missingMsg, /d5-guard-demo|agy-fast session resumed/);
  });
});

describe("coerceBatchSearchArgs & batch_search integration", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-d5-coerce-"));
    await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "src", "alpha.ts"),
      "export function greet(name: string) {\n  return `hello ${name}`;\n}\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "src", "beta.ts"),
      "export function farewell(name: string) {\n  return `bye ${name}`;\n}\n",
      "utf8",
    );
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("coerces swapped type/outputMode and hoists stray query maxChars without mutating caller input", () => {
    const raw = {
      cwd: "/workspace",
      queries: [
        { type: "files_with_matches", pattern: "greet" },
        { type: "count", pattern: "greet|farewell" },
        { type: "content", pattern: "foo\\.bar" },
        { type: "text", pattern: "src/*.ts", outputMode: "glob" },
        { type: "text", pattern: "greet", maxChars: 1200 },
        { type: "count", pattern: "plain", outputMode: "files_with_matches", maxChars: 999 },
      ],
    };
    const snapshotBefore = JSON.stringify(raw);

    const coerced = coerceBatchSearchArgs(raw) as unknown as {
      cwd: string;
      maxChars?: number;
      queries: Array<Record<string, unknown>>;
    };

    // Caller's original object must remain completely unmutated
    assert.equal(JSON.stringify(raw), snapshotBefore);
    assert.notEqual(coerced, raw);
    assert.notEqual(coerced.queries, raw.queries);

    assert.deepEqual(coerced.queries[0], {
      type: "text",
      pattern: "greet",
      outputMode: "files_with_matches",
    });
    assert.deepEqual(coerced.queries[1], {
      type: "regex",
      pattern: "greet|farewell",
      outputMode: "count",
    });
    assert.deepEqual(coerced.queries[2], {
      type: "regex",
      pattern: "foo\\.bar",
      outputMode: "content",
    });
    assert.deepEqual(coerced.queries[3], {
      type: "glob",
      pattern: "src/*.ts",
    });
    assert.equal("outputMode" in coerced.queries[3]!, false);
    assert.deepEqual(coerced.queries[4], {
      type: "text",
      pattern: "greet",
    });
    assert.equal("maxChars" in coerced.queries[4]!, false);
    // First stray numeric maxChars is hoisted to top-level; subsequent query maxChars removed without overwriting
    assert.equal(coerced.maxChars, 1200);
    assert.deepEqual(coerced.queries[5], {
      type: "text",
      pattern: "plain",
      outputMode: "files_with_matches",
    });
    assert.equal("maxChars" in coerced.queries[5]!, false);
  });

  it("preserves explicit top-level maxChars, valid queries, stringified JSON queries, and non-object inputs", () => {
    const valid = {
      cwd: "/workspace",
      maxChars: 4000,
      queries: [
        { type: "text", pattern: "greet", outputMode: "files_with_matches" },
        { type: "glob", pattern: "**/*.ts" },
      ],
    };
    assert.equal(coerceBatchSearchArgs(valid), valid);

    // Explicit top-level maxChars is NOT overwritten by stray query.maxChars, but query.maxChars is deleted
    const withTopMax = {
      cwd: "/workspace",
      maxChars: 4000,
      queries: [{ type: "text", pattern: "greet", maxChars: 900 }],
    };
    const coercedTopMax = coerceBatchSearchArgs(withTopMax) as unknown as {
      maxChars: number;
      queries: Array<Record<string, unknown>>;
    };
    assert.equal(coercedTopMax.maxChars, 4000);
    assert.equal("maxChars" in coercedTopMax.queries[0]!, false);
    assert.equal(withTopMax.queries[0]!.maxChars, 900);

    // Stringified JSON queries array is coerced cleanly
    const stringified = {
      cwd: "/workspace",
      queries: JSON.stringify([{ type: "files_with_matches", pattern: "alpha|beta", maxChars: 1500 }]),
    };
    const coercedStringified = coerceBatchSearchArgs(stringified) as unknown as {
      maxChars?: number;
      queries: Array<Record<string, unknown>>;
    };
    assert.equal(coercedStringified.maxChars, 1500);
    assert.deepEqual(coercedStringified.queries, [
      { type: "regex", pattern: "alpha|beta", outputMode: "files_with_matches" },
    ]);

    // Primitives / null / corrupted items pass through untouched
    assert.equal(coerceBatchSearchArgs(null), null);
    assert.equal(coerceBatchSearchArgs(undefined), undefined);
    const corrupted = { queries: [null, true] };
    assert.equal(coerceBatchSearchArgs(corrupted), corrupted);
  });

  it("executes coerced queries cleanly through runBatchSearch and --cli JSON while keeping security checks intact", async () => {
    const rawInput = {
      cwd: tmpDir,
      queries: [
        { type: "files_with_matches", pattern: "greet" },
        { type: "count", pattern: "greet|farewell" },
        { type: "text", pattern: "src/*.ts", outputMode: "glob" },
        { type: "text", pattern: "farewell", maxChars: 2000 },
      ],
    };
    const originalJson = JSON.stringify(rawInput);

    const res = await runBatchSearch(rawInput as unknown as BatchSearchInput);
    assert.equal(res.isError, false);
    assert.equal(JSON.stringify(rawInput), originalJson);
    assert.match(res.text, /## Query 1 \[text\] greet\nsrc\/alpha\.ts/);
    assert.match(res.text, /## Query 2 \[regex\] greet\|farewell/);
    assert.match(res.text, /src\/alpha\.ts: 1 matching lines/);
    assert.match(res.text, /src\/beta\.ts: 1 matching lines/);
    assert.match(res.text, /## Query 3 \[glob\] src\/\*\.ts/);
    assert.match(res.text, /## Query 4 \[text\] farewell/);

    // CLI JSON path also benefits automatically
    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();
    let cliStdout = "";
    let cliStderr = "";
    stdoutStream.on("data", (chunk: Buffer | string) => {
      cliStdout += chunk.toString("utf8");
    });
    stderrStream.on("data", (chunk: Buffer | string) => {
      cliStderr += chunk.toString("utf8");
    });
    const cliCode = await runAgyFastCli(
      [
        "search",
        "--cwd",
        tmpDir,
        "--json",
        JSON.stringify({
          queries: [{ type: "count", pattern: "greet", maxChars: 1500 }],
        }),
      ],
      {
        cwd: tmpDir,
        stdout: stdoutStream,
        stderr: stderrStream,
      },
    );
    assert.equal(cliCode, 0, cliStderr);
    assert.match(cliStdout, /src\/alpha\.ts: 1 matching lines/);

    // Security checks & strict invalid values remain enforced
    const mutatingGit = await runBatchSearch({
      cwd: tmpDir,
      queries: [{ type: "git", pattern: "push origin main" }],
    });
    assert.equal(mutatingGit.isError, false);
    assert.match(mutatingGit.text, /Git subcommand 'push' is not allowed/);

    const badOutputMode = await runBatchSearch({
      cwd: tmpDir,
      queries: [{ type: "text", pattern: "greet", outputMode: "bogus" as "content" }],
    });
    assert.equal(badOutputMode.isError, false);
    assert.match(badOutputMode.text, /Invalid outputMode/);
  });
});
