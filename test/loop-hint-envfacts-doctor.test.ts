import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import { runChecks } from "../src/tools/run-checks.js";
import {
  formatEnvFactsSnapshotLine,
  normalizeCommandForm,
  observeCommandForEnvFacts,
  resetEnvFactsMemory,
} from "../src/utils/envfacts.js";
import {
  normalizeErrorSignature,
  recordCheckOutcomeForLoopHint,
  recordEditedFilesForLoopHint,
  resetLoopHintState,
} from "../src/utils/loop-hint.js";
import { buildWorkspaceSnapshot } from "../src/utils/snapshot.js";

const execFileAsync = promisify(execFile);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-wave-b-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("Wave B: loop-hint, deterministic envfacts, and doctor --clean-stale", () => {
  it("normalizes error signatures stably and emits loop-hint on 3rd repeated failure after edits", async () => {
    resetLoopHintState();
    const s1 = normalizeErrorSignature(
      "2026-12-13T10:01:02Z src/calc.ts:12:4 error TS2322: Type 'string' is not assignable to type 'number' (14ms)",
    );
    const s2 = normalizeErrorSignature(
      "2026-12-13T10:05:59Z src/calc.ts:48:9 error TS2322: Type 'string' is not assignable to type 'number' (91ms)",
    );
    const s3 = normalizeErrorSignature("ReferenceError: otherSymbol is not defined");
    assert.ok(s1.length === 12);
    assert.equal(s1, s2);
    assert.notEqual(s1, s3);

    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      const file = path.join(dir, "src", "calc.ts");
      await fs.writeFile(file, "export const v = 1;\n", "utf8");

      const failCmd = `"${process.execPath}" -e "console.error('src/calc.ts:1:1 error TS2322: bad type'); process.exit(1);"`;

      // 1st failure: no loop-hint
      const r1 = await runChecks({ cwd: dir, commands: [{ name: "tsc", command: failCmd }] });
      assert.doesNotMatch(r1.text, /\[loop-hint:/);

      // Edit file + 2nd failure: still no loop-hint
      await runApplyEdits({
        cwd: dir,
        edits: [{ path: "src/calc.ts", hunks: [{ target: "v = 1", replacement: "v = 2" }] }],
      });
      const r2 = await runChecks({ cwd: dir, commands: [{ name: "tsc", command: failCmd }] });
      assert.doesNotMatch(r2.text, /\[loop-hint:/);

      // Edit file + 3rd repeated failure: triggers [loop-hint: ... after editing src/calc.ts ...]
      await runApplyEdits({
        cwd: dir,
        edits: [{ path: "src/calc.ts", hunks: [{ target: "v = 2", replacement: "v = 3" }] }],
      });
      const r3 = await runChecks({ cwd: dir, commands: [{ name: "tsc", command: failCmd }] });
      assert.match(r3.text, /\[loop-hint: same error signature repeated 3x after editing src\/calc\.ts/);

      // 4th failure: silent (cadence = 2), 5th failure: emits again
      const h4 = recordCheckOutcomeForLoopHint(dir, {
        passed: false,
        errorText: "src/calc.ts:9:1 error TS2322: bad type",
      });
      assert.equal(h4, null);
      const h5 = recordCheckOutcomeForLoopHint(dir, {
        passed: false,
        errorText: "src/calc.ts:11:1 error TS2322: bad type",
      });
      assert.match(h5 ?? "", /repeated 5x/);

      // Passing check resets streak
      recordEditedFilesForLoopHint(dir, [file]);
      assert.equal(recordCheckOutcomeForLoopHint(dir, { passed: true, errorText: "" }), null);
      const afterReset = recordCheckOutcomeForLoopHint(dir, {
        passed: false,
        errorText: "src/calc.ts:11:1 error TS2322: bad type",
      });
      assert.equal(afterReset, null);
    });
  });

  it("learns deterministic FormRepair envfacts, enforces secret/promotion/HARD_KILL gates, and injects CmdHints in SessionStart", async () => {
    resetEnvFactsMemory();

    // Normalization & security filters
    assert.deepEqual(normalizeCommandForm("pytest"), { family: "pytest", form: "pytest" });
    assert.deepEqual(normalizeCommandForm("python -m pytest -q"), {
      family: "pytest",
      form: "python -m pytest",
    });
    assert.deepEqual(normalizeCommandForm("npx tsc --noEmit"), { family: "tsc", form: "npx tsc" });
    assert.equal(normalizeCommandForm("API_KEY=supersecret pytest"), null);
    assert.equal(normalizeCommandForm("curl -H Bearer abc123"), null);
    assert.equal(normalizeCommandForm("node -e \"console.log(1)\""), null);
    assert.equal(normalizeCommandForm("pytest | tail -n 10"), null);

    await withTempDir(async (dir) => {
      const cacheDir = path.join(dir, "cache");
      const repoDir = path.join(dir, "repo");
      await fs.mkdir(repoDir, { recursive: true });
      await fs.writeFile(path.join(repoDir, "package.json"), '{"name":"demo"}\n', "utf8");
      const env = { ...process.env, AGY_FAST_CACHE_DIR: cacheDir };

      // 1st repair observation: stored as candidate (confirms=1), NOT yet injected
      observeCommandForEnvFacts(repoDir, {
        command: "pytest",
        passed: false,
        exitCode: 127,
        outputText: "'pytest' is not recognized as an internal or external command",
        env,
      });
      observeCommandForEnvFacts(repoDir, {
        command: "python -m pytest",
        passed: true,
        exitCode: 0,
        outputText: "3 passed in 0.1s",
        env,
      });
      assert.equal(formatEnvFactsSnapshotLine(repoDir, env), null);

      // 2nd repair observation: promoted (confirms=2), injected into SessionStart snapshot
      observeCommandForEnvFacts(repoDir, {
        command: "pytest",
        passed: false,
        exitCode: 127,
        outputText: "bash: pytest: command not found",
        env,
      });
      observeCommandForEnvFacts(repoDir, {
        command: "python -m pytest",
        passed: true,
        exitCode: 0,
        outputText: "3 passed in 0.1s",
        env,
      });
      const hintLine = formatEnvFactsSnapshotLine(repoDir, env);
      assert.equal(hintLine, "CmdHints: pytest -> python -m pytest");

      const prevCacheEnv = process.env.AGY_FAST_CACHE_DIR;
      process.env.AGY_FAST_CACHE_DIR = cacheDir;
      try {
        const snap = await buildWorkspaceSnapshot(repoDir);
        assert.ok(snap !== null);
        assert.match(snap, /CmdHints: pytest -> python -m pytest/);
      } finally {
        if (prevCacheEnv === undefined) delete process.env.AGY_FAST_CACHE_DIR;
        else process.env.AGY_FAST_CACHE_DIR = prevCacheEnv;
      }

      // Kill switch suppresses output
      assert.equal(
        formatEnvFactsSnapshotLine(repoDir, { ...env, AGY_FAST_ENVFACTS: "0" }),
        null,
      );

      // HARD_KILL when `from` starts working cleanly
      observeCommandForEnvFacts(repoDir, {
        command: "pytest",
        passed: true,
        exitCode: 0,
        outputText: "3 passed",
        env,
      });
      assert.equal(formatEnvFactsSnapshotLine(repoDir, env), null);
    });
  });

  it("audits MCP eager/lazy token footprint and removes stale disabled caches via doctor --clean-stale", async () => {
    await withTempDir(async (dir) => {
      const geminiHome = path.join(dir, ".gemini");
      const pluginDir = path.join(geminiHome, "config", "plugins", "agy-fast");
      const desktopMcp = path.join(geminiHome, "antigravity", "mcp");
      const staleDir = path.join(desktopMcp, "old-plug_srv");
      const activeEagerDir = path.join(desktopMcp, "agy-fast_fast");
      const activeLazyDir = path.join(desktopMcp, "zoho-mail");

      await fs.mkdir(pluginDir, { recursive: true });
      await fs.mkdir(staleDir, { recursive: true });
      await fs.mkdir(activeEagerDir, { recursive: true });
      await fs.mkdir(activeLazyDir, { recursive: true });

      // Mark `old-plug` disabled in host config
      await fs.writeFile(
        path.join(geminiHome, "config", "config.json"),
        JSON.stringify({ plugins: { "old-plug": { enabled: false } } }),
        "utf8",
      );
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: { fast: { command: "node", args: [], tools: { batch_search: { eager: true } } } },
        }),
        "utf8",
      );
      await fs.writeFile(
        path.join(geminiHome, "antigravity", "mcp_config.json"),
        JSON.stringify({ mcpServers: { "zoho-mail": { command: "node", args: [] } } }),
        "utf8",
      );
      await fs.writeFile(path.join(staleDir, "tool.json"), "x".repeat(400), "utf8");
      await fs.writeFile(path.join(activeEagerDir, "batch_search.json"), "y".repeat(800), "utf8");
      await fs.writeFile(path.join(activeLazyDir, "mail.json"), "z".repeat(200), "utf8");

      const installScript = path.resolve("scripts", "install.mjs");
      const env = { ...process.env, HOME: dir, USERPROFILE: dir, GEMINI_HOME: geminiHome };

      // 1. doctor --json detects eager/lazy modes and stale disabled cache
      const runDoc = async (extraArgs: string[]) => {
        try {
          const { stdout } = await execFileAsync(
            process.execPath,
            [installScript, "doctor", "--json", "--no-acp", "--target", pluginDir, ...extraArgs],
            { env },
          );
          return JSON.parse(stdout);
        } catch (err: unknown) {
          const stdout = (err as { stdout?: string }).stdout ?? "";
          return JSON.parse(stdout);
        }
      };

      const before = await runDoc([]);
      const desktopSurface = before.hostHygiene.mcpSurfaces.find(
        (s: { label: string }) => s.label === "Desktop",
      );
      assert.ok(desktopSurface);
      assert.equal(desktopSurface.totalBytes, 1400);
      assert.equal(desktopSurface.eagerBytes, 800);
      assert.equal(desktopSurface.eagerEstimatedTokens, 200);
      const eagerEntry = desktopSurface.servers.find(
        (s: { name: string }) => s.name === "agy-fast_fast",
      );
      const lazyEntry = desktopSurface.servers.find(
        (s: { name: string }) => s.name === "zoho-mail",
      );
      assert.equal(eagerEntry.mode, "eager");
      assert.equal(lazyEntry.mode, "lazy");
      assert.equal(before.hostHygiene.staleDisabledMcp.length, 1);
      assert.equal(before.hostHygiene.staleDisabledMcp[0].serverDir, "old-plug_srv");

      // 2. doctor --clean-stale --json removes only the stale dir and preserves active servers
      const after = await runDoc(["--clean-stale"]);
      assert.equal(after.cleanedStaleMcp.length, 1);
      assert.equal(after.cleanedStaleMcp[0].removed, true);
      assert.equal(after.hostHygiene.staleDisabledMcp.length, 0);
      await assert.rejects(() => fs.stat(staleDir));
      await assert.doesNotReject(() => fs.stat(activeEagerDir));
      await assert.doesNotReject(() => fs.stat(activeLazyDir));

      // 3. Rejects --clean-stale on non-doctor commands
      await assert.rejects(
        () => execFileAsync(process.execPath, [installScript, "install", "--clean-stale"], { env }),
        /--clean-stale is only supported with the 'doctor' or 'status' commands/,
      );
    });
  });
});
