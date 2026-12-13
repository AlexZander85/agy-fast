import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsSync, { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  compressCommandOutput,
  createBoundedStreamCollector,
  DEFAULT_MAX_LOG_BYTES,
  isCommandSlimEnabled,
  shouldSlimCommand,
  truncateLongLine,
} from "../src/utils/command-slim.js";
import { processPreToolSlim } from "../src/pre-tool-slim.js";
import { SPILL_FILENAME_RE } from "../src/utils/spill.js";

const REPO_ROOT = process.cwd();
const PRE_TOOL_SLIM_SCRIPT = path.resolve(REPO_ROOT, "dist", "pre-tool-slim.mjs");
const SLIM_RUNNER_SCRIPT = path.resolve(REPO_ROOT, "dist", "slim-runner.mjs");
const IS_WIN = process.platform === "win32";

function makeIsolatedEnv(
  rootDir: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const cacheDir = path.join(rootDir, "cache");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: rootDir,
    USERPROFILE: rootDir,
    AGY_FAST_CACHE_DIR: cacheDir,
    ...extra,
  };
  delete env.GEMINI_HOME;
  delete env.AGY_FAST_SLIM_RUN_COMMAND;
  delete env.AGY_FAST_SPILL;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

describe("PreToolUse run_command output slimming (E1)", () => {
  let tmpRoot: string;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-pre-tool-slim-"));
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("evaluates isCommandSlimEnabled across defaults, env kill-switch, and config.json", async () => {
    const cfgHome = path.join(tmpRoot, "cfg-enabled");
    const cacheDir = path.join(cfgHome, "cache");
    await fs.mkdir(cacheDir, { recursive: true });
    const baseEnv = makeIsolatedEnv(cfgHome);

    assert.equal(isCommandSlimEnabled(baseEnv), true);
    for (const offVal of ["0", "off", "OFF", "false", "no"]) {
      assert.equal(
        isCommandSlimEnabled({ ...baseEnv, AGY_FAST_SLIM_RUN_COMMAND: offVal }),
        false,
        `expected ${offVal} to disable slimming`,
      );
    }
    assert.equal(
      isCommandSlimEnabled({ ...baseEnv, AGY_FAST_SLIM_RUN_COMMAND: "1" }),
      true,
    );

    await fs.writeFile(
      path.join(cacheDir, "config.json"),
      JSON.stringify({ slimRunCommand: false }),
      "utf8",
    );
    assert.equal(isCommandSlimEnabled(baseEnv), false);
    // Env overrides persisted config.json
    assert.equal(
      isCommandSlimEnabled({ ...baseEnv, AGY_FAST_SLIM_RUN_COMMAND: "on" }),
      true,
    );
  });

  it("matches noisy commands and skips daemon, destructive, interactive, bounded git/http, and byte-bounded pipes only", () => {
    // Should slim (true)
    const shouldMatch = [
      "npm test",
      "npm install",
      "npm run build",
      "npm run check:pr",
      "pnpm run typecheck",
      "yarn test",
      "npx vitest run",
      "npx tsc --noEmit",
      "pytest -v",
      "python -m pytest tests/",
      "python3 -m unittest discover",
      "pip install requests",
      "uv run pytest",
      "cargo test",
      "cargo clippy --all-targets",
      "go test ./...",
      "mvn test",
      "./gradlew test",
      "dotnet test",
      "make all",
      "cmake --build build",
      "tsc --noEmit",
      "eslint src/",
      "vitest run",
      "jest",
      "docker logs my-app",
      "kubectl logs deploy/api",
      "git log",
      "git log -n 50",
      "git log --max-count=20",
      "git diff HEAD~1",
      "git show HEAD",
      "git grep pattern",
      "rg TODO src/",
      "grep -rn foo src/",
      "findstr /s foo *.ts",
      "Select-String -Pattern foo -Path *.ts",
      "Get-ChildItem -Recurse",
      "find . -name '*.ts'",
      "fd .ts",
      "tree src",
      "awk '{print $1}' data.txt",
      "sed 's/a/b/g' data.txt",
      "curl https://example.com/data.json",
      "Invoke-RestMethod https://example.com/api",
      "Invoke-WebRequest https://example.com",
      "cat package.json",
      "type README.md",
      "Get-Content app.log",
      "python scripts/export.py",
      // Line-only pipes MUST NOT be skipped (single 100 MB minified JSON line bypasses line caps!)
      "cat minified.json | head -n 50",
      "cat minified.json | tail -n 50",
      "Get-Content minified.json | Select-Object -First 20",
      "Get-Content minified.json | Select-Object -Last 20",
      "npm test | head -n 100",
      // `tail -c +100` streams to unbounded EOF so MUST NOT be skipped
      "cat minified.json | tail -c +100",
      // Chained command with a noisy segment
      "cd packages/app && npm run build",
    ];
    for (const cmd of shouldMatch) {
      assert.equal(shouldSlimCommand(cmd), true, `Expected shouldSlimCommand(${JSON.stringify(cmd)}) === true`);
    }

    // Should skip (false)
    const shouldSkip: Array<[string, Record<string, unknown>?]> = [
      ["", undefined],
      ["ls", undefined],
      ["a".repeat(8001), undefined],
      ["npm run dev", { IsDaemon: true }],
      ["cargo test", { isDaemon: true }],
      ['node "dist/slim-runner.mjs" --spec "a.json"', undefined],
      ["vim src/index.ts", undefined],
      ["nvim README.md", undefined],
      ["nano notes.txt", undefined],
      ["less output.log", undefined],
      ["cat output.log | less", undefined],
      ["cat output.log | more", undefined],
      ["top", undefined],
      ["htop", undefined],
      ["ssh user@host", undefined],
      ["scp a.txt host:/tmp", undefined],
      ["sftp host", undefined],
      ["su - root", undefined],
      ["sudo npm test", undefined],
      ["watch -n 1 ls", undefined],
      ["tmux attach", undefined],
      ["screen -r", undefined],
      ["rm -rf dist", undefined],
      ["rm -fr dist && npm run build", undefined],
      ["Remove-Item dist -Recurse -Force", undefined],
      ["del /s /q build", undefined],
      ["git push --force origin main", undefined],
      ["git reset --hard HEAD~1", undefined],
      ["git clean -fd", undefined],
      ["format D:", undefined],
      ["shutdown /r /t 0", undefined],
      ["reboot", undefined],
      // Short bounded git / http commands
      ["git log --stat", undefined],
      ["git diff --shortstat", undefined],
      ["git diff --name-only", undefined],
      ["git diff --name-status", undefined],
      ["git log -n 5", undefined],
      ["git log --max-count=9", undefined],
      ["curl -I https://example.com", undefined],
      ["curl --head https://example.com", undefined],
      // Byte-bounded or count-only final pipes
      ["cat huge.json | head -c 1024", undefined],
      ["cat huge.json | tail -c 4096", undefined],
      ["cat huge.json | head --bytes=2048", undefined],
      ["rg pattern src/ | wc -l", undefined],
      ["Get-Content app.log | Measure-Object -Line", undefined],
      // Short non-noisy commands
      ["echo hello world", undefined],
      ["git status --short", undefined],
      ["node --version", undefined],
      ["python --version", undefined],
    ];
    for (const [cmd, args] of shouldSkip) {
      assert.equal(
        shouldSlimCommand(cmd, args),
        false,
        `Expected shouldSlimCommand(${JSON.stringify(cmd)}, ${JSON.stringify(args)}) === false`,
      );
    }
  });

  it("truncates runaway single lines cleanly via truncateLongLine", () => {
    const shortLine = "normal log line";
    assert.equal(truncateLongLine(shortLine, 4000), shortLine);

    const longLine = "x".repeat(10_000);
    const truncated = truncateLongLine(longLine, 4000);
    assert.ok(truncated.length <= 4000, `expected <= 4000 chars, got ${truncated.length}`);
    assert.ok(
      truncated.includes("... [line truncated from 10000 chars]"),
      `missing truncation marker: ${truncated.slice(-80)}`,
    );

    // Surrogate pair safety
    const emojiLine = "🚀".repeat(2500);
    const emojiTrunc = truncateLongLine(emojiLine, 4000);
    assert.ok(emojiTrunc.length <= 4000);
    assert.equal(emojiTrunc.includes("\uFFFD"), false);
  });

  it("enforces hard disk cap in createBoundedStreamCollector to stop SSD write amplification", async () => {
    // 1. Fast small-cap verification
    const smallLogPath = path.join(tmpRoot, "cap-small.log");
    const smallCap = 64 * 1024;
    const collector = createBoundedStreamCollector({
      logFilePath: smallLogPath,
      maxLogBytes: smallCap,
      headCapBytes: 16 * 1024,
      tailCapBytes: 16 * 1024,
    });

    const chunk = Buffer.from(`${"A".repeat(4095)}\n`, "utf8");
    const headMarker = Buffer.from("HEAD_MARKER_START\n", "utf8");
    const tailMarker = Buffer.from("TAIL_MARKER_END\n", "utf8");
    collector.push(headMarker);
    for (let i = 0; i < 40; i++) {
      collector.push(chunk); // 40 * 4096 = 160 KB > 64 KB cap
    }
    collector.push(tailMarker);
    const res = collector.finish();

    const expectedTotal = headMarker.length + 40 * chunk.length + tailMarker.length;
    assert.equal(res.totalBytes, expectedTotal);
    assert.equal(res.diskWrittenBytes, smallCap);
    assert.equal(res.logCapHit, true);
    assert.equal(res.overflowedMemory, true);
    assert.equal(res.logFilePath, smallLogPath);
    assert.ok(res.text.includes("HEAD_MARKER_START"));
    assert.ok(res.text.includes("TAIL_MARKER_END"));

    const stat = await fs.stat(smallLogPath);
    assert.equal(stat.size, smallCap, "disk file must stop growing at hard cap");

    // 2. Default 16 MB cap verification (stream 18 MB, confirm disk stops at exactly 16 MB)
    const defaultCapLog = path.join(tmpRoot, "cap-16mb.log");
    const bigCollector = createBoundedStreamCollector({
      logFilePath: defaultCapLog,
    });
    const oneMbChunk = Buffer.alloc(1024 * 1024, 0x78); // 'x'
    for (let i = 0; i < 18; i++) {
      bigCollector.push(oneMbChunk);
    }
    const bigRes = bigCollector.finish();
    assert.equal(bigRes.totalBytes, 18 * 1024 * 1024);
    assert.equal(bigRes.diskWrittenBytes, DEFAULT_MAX_LOG_BYTES);
    assert.equal(bigRes.logCapHit, true);
    const bigStat = await fs.stat(defaultCapLog);
    assert.equal(bigStat.size, DEFAULT_MAX_LOG_BYTES);
    await fs.rm(defaultCapLog, { force: true });
  });

  it("compressCommandOutput passes through small output and compresses >8.5KB with head+signal+tail+footer <= 7600 B", () => {
    const small = "Build succeeded in 120ms\n";
    const passRes = compressCommandOutput(small, {
      exitCode: 0,
      logFilePath: "/tmp/unused.txt",
    });
    assert.equal(passRes.slimmed, false);
    assert.equal(passRes.text, small);

    // Build a 45 KB noisy log with ANSI escapes, head banner, middle errors, and tail summary
    const lines: string[] = [
      "\x1b[32m> project@1.0.0 test\x1b[0m",
      "> vitest run --reporter=verbose",
    ];
    for (let i = 0; i < 400; i++) {
      lines.push(`  [info] verbose build step #${i} processing module_${i}.ts with 0 errors and 0 warnings`);
      if (i === 180) {
        lines.push("\x1b[31mERROR src/auth.ts(42,7): error TS2322: Type 'string' is not assignable to type 'number'.\x1b[0m");
      }
      if (i === 260) {
        lines.push("FAIL test/auth.test.ts > verifies token expiry: AssertionError: expected 401 to equal 200");
      }
    }
    lines.push("Test Files  1 failed | 19 passed (20)");
    lines.push("Final summary: exit status 1");
    const rawNoisy = lines.join("\n");
    assert.ok(Buffer.byteLength(rawNoisy, "utf8") > 25_000);

    const logPath = path.join(tmpRoot, "spill-1234-run_command-abcdef.txt");
    const slimRes = compressCommandOutput(rawNoisy, {
      exitCode: 1,
      logFilePath: logPath,
    });
    assert.equal(slimRes.slimmed, true);
    assert.ok(
      Buffer.byteLength(slimRes.text, "utf8") <= 7600,
      `expected <= 7600 bytes, got ${Buffer.byteLength(slimRes.text, "utf8")}`,
    );
    assert.ok(Buffer.byteLength(slimRes.text, "utf8") <= 8500);
    // ANSI stripped
    assert.equal(slimRes.text.includes("\x1b["), false);
    // Head preserved
    assert.ok(slimRes.text.includes("> project@1.0.0 test"));
    // Middle high-signal errors extracted
    assert.ok(slimRes.text.includes("error TS2322"));
    assert.ok(slimRes.text.includes("AssertionError: expected 401 to equal 200"));
    // Tail preserved
    assert.ok(slimRes.text.includes("Final summary: exit status 1"));
    // Footer format
    assert.match(
      slimRes.text,
      /\[agy-fast slim: .+ -> .+ \(saved \d+%, exit=1\) \| full log: .+\]$/,
    );

    // SSD cap notice
    const capRes = compressCommandOutput("a".repeat(20_000), {
      exitCode: 0,
      origTotalBytes: 20 * 1024 * 1024,
      logFilePath: logPath,
      logCapHit: true,
      maxLogBytes: DEFAULT_MAX_LOG_BYTES,
    });
    assert.equal(capRes.slimmed, true);
    assert.ok(Buffer.byteLength(capRes.text, "utf8") <= 7600);
    assert.ok(capRes.text.includes("| ssd-cap 16MB reached]"));
    assert.ok(capRes.text.includes("[line truncated from 20000 chars]"));
  });

  it("processPreToolSlim overwrites noisy run_command, cleans stale specs, and honors AGY_FAST_SLIM_RUN_COMMAND=0", async () => {
    const hookHome = path.join(tmpRoot, "hook-unit");
    const env = makeIsolatedEnv(hookHome);
    const specDir = path.join(hookHome, "cache", "slim-specs");
    await fs.mkdir(specDir, { recursive: true });

    // Plant a stale spec > 24h old to verify cleanup
    const staleSpec = path.join(specDir, "spec-1000-deadbeefcafe.json");
    await fs.writeFile(staleSpec, '{"commandLine":"npm test"}', "utf8");
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(staleSpec, oldTime, oldTime);

    const decision = processPreToolSlim(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          id: "toolu_01",
          name: "run_command",
          args: { CommandLine: "npm test" },
        },
      },
      {
        env,
        nodeExecPath: process.execPath,
        slimRunnerPath: SLIM_RUNNER_SCRIPT,
      },
    );

    assert.equal(decision.decision, "allow");
    assert.ok(decision.overwrite?.CommandLine);
    assert.ok(decision.overwrite.CommandLine.includes(SLIM_RUNNER_SCRIPT));
    assert.ok(decision.overwrite.CommandLine.includes("--spec "));

    // Stale spec was cleaned up
    assert.equal(fsSync.existsSync(staleSpec), false);

    // Preserves alternate command key name (`commandLine`)
    const altDecision = processPreToolSlim(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          name: "run_command",
          args: { commandLine: "cargo test" },
        },
      },
      {
        env,
        nodeExecPath: process.execPath,
        slimRunnerPath: SLIM_RUNNER_SCRIPT,
      },
    );
    assert.equal(altDecision.decision, "allow");
    assert.ok(altDecision.overwrite?.commandLine);
    assert.equal(altDecision.overwrite?.CommandLine, undefined);

    // Kill-switch disables rewrite
    const disabledDecision = processPreToolSlim(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          name: "run_command",
          args: { CommandLine: "npm test" },
        },
      },
      {
        env: { ...env, AGY_FAST_SLIM_RUN_COMMAND: "0" },
        nodeExecPath: process.execPath,
        slimRunnerPath: SLIM_RUNNER_SCRIPT,
      },
    );
    assert.deepEqual(disabledDecision, { decision: "allow" });

    // Non-run_command tool is ignored
    const otherTool = processPreToolSlim(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          name: "read_file",
          args: { CommandLine: "npm test" },
        },
      },
      {
        env,
        nodeExecPath: process.execPath,
        slimRunnerPath: SLIM_RUNNER_SCRIPT,
      },
    );
    assert.deepEqual(otherTool, { decision: "allow" });
  });

  it("executes bundled dist/pre-tool-slim.mjs and hooks.json PreToolUse loader cleanly", async () => {
    const hookHome = path.join(tmpRoot, "hook-e2e");
    const env = makeIsolatedEnv(hookHome, { PLUGIN_ROOT: REPO_ROOT });

    // 1. Malformed stdin fails open
    const badRes = spawnSync(process.execPath, [PRE_TOOL_SLIM_SCRIPT], {
      env,
      input: "{not-json",
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(badRes.status, 0, badRes.stderr);
    assert.deepEqual(JSON.parse(badRes.stdout.trim()), { decision: "allow" });

    // 2. hooks.json PreToolUse command resolves dist/pre-tool-slim.mjs from unrelated CWD
    const hooksJson = JSON.parse(
      await fs.readFile(path.resolve(REPO_ROOT, "hooks.json"), "utf8"),
    ) as {
      "agy-fast-output-slim": {
        PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string; timeout: number }> }>;
      };
    };
    const preGroup = hooksJson["agy-fast-output-slim"].PreToolUse[0]!;
    assert.equal(preGroup.matcher, "run_command");
    assert.equal(preGroup.hooks[0]!.timeout, 5);

    const hookCmd = preGroup.hooks[0]!.command;
    const hookRun = spawnSync(hookCmd, {
      cwd: tmpRoot,
      shell: true,
      env,
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        toolCall: {
          name: "run_command",
          args: { CommandLine: "npx vitest run" },
        },
      }),
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(hookRun.status, 0, hookRun.stderr);
    const parsed = JSON.parse(hookRun.stdout.trim()) as {
      decision: string;
      overwrite?: { CommandLine?: string };
    };
    assert.equal(parsed.decision, "allow");
    assert.ok(parsed.overwrite?.CommandLine?.includes("slim-runner.mjs"));
  });

  it("runs dist/slim-runner.mjs end-to-end: small passthrough, >10KB slimming + spill log, exit code preservation, and full shell round-trip", async () => {
    const runHome = path.join(tmpRoot, "runner-e2e");
    const env = makeIsolatedEnv(runHome);
    const spillDir = path.join(runHome, "cache", "spills");
    const specDir = path.join(runHome, "specs");
    await fs.mkdir(specDir, { recursive: true });

    // Helper script fixture that prints small/large/failing output
    const fixtureScript = path.join(tmpRoot, "emit-fixture.mjs");
    await fs.writeFile(
      fixtureScript,
      [
        "const mode = process.argv[2];",
        "if (mode === 'small') {",
        "  process.stdout.write('hello-small-passthrough\\n');",
        "  process.exit(0);",
        "}",
        "if (mode === 'large-fail') {",
        "  process.stdout.write('HEADER_LINE_001\\n');",
        "  for (let i = 0; i < 320; i++) {",
        "    process.stdout.write(`info line #${i} ${'z'.repeat(70)}\\n`);",
        "    if (i === 150) process.stderr.write('ERROR: critical database timeout at step 150\\n');",
        "  }",
        "  process.stdout.write('TAIL_SUMMARY_EXIT_42\\n');",
        "  process.exit(42);",
        "}",
      ].join("\n"),
      "utf8",
    );

    const nodeCmd = IS_WIN
      ? `& "${process.execPath}" "${fixtureScript}"`
      : `"${process.execPath}" "${fixtureScript}"`;

    // 1. Small passthrough: unchanged output, exit 0, unused spill log deleted, spec file deleted
    const smallSpec = path.join(specDir, "small.json");
    await fs.writeFile(
      smallSpec,
      JSON.stringify({ commandLine: `${nodeCmd} small` }),
      "utf8",
    );
    const smallRes = spawnSync(
      process.execPath,
      [SLIM_RUNNER_SCRIPT, "--spec", smallSpec],
      { cwd: tmpRoot, env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(smallRes.status, 0, smallRes.stderr);
    assert.equal(smallRes.stdout.trim(), "hello-small-passthrough");
    assert.equal(fsSync.existsSync(smallSpec), false, "temp spec file should be deleted");
    const spillsAfterSmall = fsSync.existsSync(spillDir)
      ? (await fs.readdir(spillDir)).filter((n) => SPILL_FILENAME_RE.test(n))
      : [];
    assert.equal(spillsAfterSmall.length, 0, "unused raw log file must be deleted on passthrough");

    // 2. Large (>25KB) output with non-zero exit code 42
    const largeSpec = path.join(specDir, "large.json");
    await fs.writeFile(
      largeSpec,
      JSON.stringify({ commandLine: `${nodeCmd} large-fail` }),
      "utf8",
    );
    const largeRes = spawnSync(
      process.execPath,
      [SLIM_RUNNER_SCRIPT, "--spec", largeSpec],
      { cwd: tmpRoot, env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(largeRes.status, 42, `expected exact exit code 42, got ${largeRes.status}; stderr=${largeRes.stderr}`);
    assert.ok(
      Buffer.byteLength(largeRes.stdout, "utf8") <= 8500,
      `expected slimmed stdout <= 8500 bytes, got ${Buffer.byteLength(largeRes.stdout, "utf8")}`,
    );
    assert.ok(largeRes.stdout.includes("HEADER_LINE_001"));
    assert.ok(largeRes.stdout.includes("ERROR: critical database timeout at step 150"));
    assert.ok(largeRes.stdout.includes("TAIL_SUMMARY_EXIT_42"));
    assert.match(largeRes.stdout, /\[agy-fast slim: .+ -> .+ \(saved \d+%, exit=42\) \| full log: .+\]/);

    const spillsAfterLarge = (await fs.readdir(spillDir)).filter((n) => SPILL_FILENAME_RE.test(n));
    assert.equal(spillsAfterLarge.length, 1);
    assert.match(spillsAfterLarge[0]!, /^spill-\d+-run_command-[0-9a-f]+\.txt$/);
    const fullLogContent = await fs.readFile(path.join(spillDir, spillsAfterLarge[0]!), "utf8");
    assert.ok(Buffer.byteLength(fullLogContent, "utf8") > 25_000);
    assert.ok(fullLogContent.includes("info line #319"));

    // 3. Full hook -> shell -> slim-runner round-trip (proves overwritten CommandLine executes cleanly in host shell!)
    const bigFile = path.join(tmpRoot, "big-dump.txt");
    const bigFileLines = ["FIRST_DUMP_LINE"];
    for (let i = 0; i < 300; i++) {
      bigFileLines.push(`dump row ${i}: ${"d".repeat(60)}`);
      if (i === 120) bigFileLines.push("FATAL: corrupted record 120");
    }
    bigFileLines.push("LAST_DUMP_LINE");
    await fs.writeFile(bigFile, bigFileLines.join("\n"), "utf8");

    const rawUserCmd = IS_WIN
      ? `Get-Content "${bigFile}"`
      : `cat "${bigFile}"`;
    const hookDecision = processPreToolSlim(
      {
        hookEventName: "PreToolUse",
        toolCall: { name: "run_command", args: { CommandLine: rawUserCmd } },
      },
      {
        env,
        nodeExecPath: process.execPath,
        slimRunnerPath: SLIM_RUNNER_SCRIPT,
      },
    );
    assert.ok(hookDecision.overwrite?.CommandLine);

    const shellRes = IS_WIN
      ? spawnSync(
          "pwsh",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", hookDecision.overwrite.CommandLine],
          { cwd: tmpRoot, env, encoding: "utf8", windowsHide: true },
        )
      : spawnSync(
          "/bin/sh",
          ["-c", hookDecision.overwrite.CommandLine],
          { cwd: tmpRoot, env, encoding: "utf8" },
        );

    assert.equal(shellRes.status, 0, shellRes.stderr);
    assert.ok(Buffer.byteLength(shellRes.stdout, "utf8") <= 8500);
    assert.ok(shellRes.stdout.includes("FIRST_DUMP_LINE"));
    assert.ok(shellRes.stdout.includes("FATAL: corrupted record 120"));
    assert.ok(shellRes.stdout.includes("LAST_DUMP_LINE"));
    assert.match(shellRes.stdout, /\[agy-fast slim:/);
  });

  it("installs dist/pre-tool-slim.mjs and dist/slim-runner.mjs and rewrites PreToolUse hook on config --node-path", async () => {
    const instHome = path.join(tmpRoot, "inst-hook-rewrite");
    const env = makeIsolatedEnv(instHome, { AGY_FAST_AUTO_UPDATE: "off" });
    const installScript = path.resolve(REPO_ROOT, "scripts", "install.mjs");
    const pluginDir = path.join(instHome, ".gemini", "config", "plugins", "agy-fast");

    const instRes = spawnSync(
      process.execPath,
      [installScript, "install", "--no-enable", "--no-acp"],
      { cwd: REPO_ROOT, env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(instRes.status, 0, instRes.stderr || instRes.stdout);

    assert.equal(fsSync.existsSync(path.join(pluginDir, "dist", "pre-tool-slim.mjs")), true);
    assert.equal(fsSync.existsSync(path.join(pluginDir, "dist", "slim-runner.mjs")), true);

    const hooksAfterInstall = JSON.parse(
      await fs.readFile(path.join(pluginDir, "hooks.json"), "utf8"),
    ) as {
      "agy-fast-snapshot": { SessionStart: Array<{ command: string }> };
      "agy-fast-output-slim": { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    const pinnedPreCmd = hooksAfterInstall["agy-fast-output-slim"].PreToolUse[0]!.hooks[0]!.command;
    assert.equal(pinnedPreCmd.startsWith("node "), false, "PreToolUse hook should be pinned to absolute Node path");

    // Switching to bare node rewrites BOTH SessionStart and PreToolUse back to `node -e ...`
    const bareRes = spawnSync(
      process.execPath,
      [installScript, "config", "--no-acp", "--node-path", "node"],
      { cwd: REPO_ROOT, env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(bareRes.status, 0, bareRes.stderr || bareRes.stdout);

    const hooksAfterBare = JSON.parse(
      await fs.readFile(path.join(pluginDir, "hooks.json"), "utf8"),
    ) as {
      "agy-fast-snapshot": { SessionStart: Array<{ command: string }> };
      "agy-fast-output-slim": { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    assert.match(hooksAfterBare["agy-fast-snapshot"].SessionStart[0]!.command, /^node -e /);
    assert.match(hooksAfterBare["agy-fast-output-slim"].PreToolUse[0]!.hooks[0]!.command, /^node -e /);
  });
});
