import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import { isStandardTestLintCommand, runChecks } from "../src/tools/run-checks.js";
import {
  computeWorkspaceFingerprint,
  isCacheableCheckCommand,
  resetPassCacheForTests,
} from "../src/utils/pass-cache.js";

const tempDirs: string[] = [];

function makeGitFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pass-cache-"));
  tempDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "fixture",
      scripts: {
        test: 'node -e "const fs=require(\'fs\');const c=Number(fs.existsSync(\'.runs\')?fs.readFileSync(\'.runs\',\'utf8\'):0)+1;fs.writeFileSync(\'.runs\',String(c));console.log(\'PASS run \'+c)"',
      },
    }),
    "utf8",
  );
  fs.writeFileSync(path.join(dir, ".gitignore"), ".runs\n", "utf8");
  fs.writeFileSync(path.join(dir, "app.ts"), "export const val = 1;\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, windowsHide: true });
  return dir;
}

afterEach(() => {
  resetPassCacheForTests();
  delete process.env.AGY_FAST_PASS_CACHE;
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("pass-cache unit rules", () => {
  it("allows strictly read-only standard check commands and rejects mutating/piped ones", () => {
    assert.equal(isCacheableCheckCommand("npx tsc --noEmit", isStandardTestLintCommand("npx tsc --noEmit")), true);
    assert.equal(isCacheableCheckCommand("npm test", isStandardTestLintCommand("npm test")), true);
    assert.equal(isCacheableCheckCommand("npx vitest run a.test.ts", isStandardTestLintCommand("npx vitest run a.test.ts")), true);
    assert.equal(isCacheableCheckCommand("cargo test", isStandardTestLintCommand("cargo test")), true);

    assert.equal(isCacheableCheckCommand("eslint --fix src/", isStandardTestLintCommand("eslint --fix src/")), false);
    assert.equal(isCacheableCheckCommand("npx vitest run -u", isStandardTestLintCommand("npx vitest run -u")), false);
    assert.equal(isCacheableCheckCommand("npx vitest --watch", isStandardTestLintCommand("npx vitest --watch")), false);
    assert.equal(isCacheableCheckCommand("npm test -- --no-cache", isStandardTestLintCommand("npm test -- --no-cache")), false);
    assert.equal(isCacheableCheckCommand("npm test > out.txt", isStandardTestLintCommand("npm test > out.txt")), false);
    assert.equal(isCacheableCheckCommand("node -e 'console.log(1)'", isStandardTestLintCommand("node -e 'console.log(1)'")), false);
  });

  it("changes workspace fingerprint when a dirty file changes content or mtime", async () => {
    const dir = makeGitFixture();
    const fp1 = await computeWorkspaceFingerprint(dir);
    assert.ok(fp1 && fp1.length === 20);

    const fp2 = await computeWorkspaceFingerprint(dir);
    assert.equal(fp2, fp1);

    const appPath = path.join(dir, "app.ts");
    fs.writeFileSync(appPath, "export const val = 2;\n", "utf8");
    const fp3 = await computeWorkspaceFingerprint(dir);
    assert.ok(fp3 && fp3 !== fp1);

    // Editing an already-dirty file with different size invalidates fingerprint
    fs.writeFileSync(appPath, "export const val = 2000;\n", "utf8");
    const fp4 = await computeWorkspaceFingerprint(dir);
    assert.ok(fp4 && fp4 !== fp3);
  });

  it("fails open (null fingerprint) outside git repos or when disabled", async () => {
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nongit-"));
    tempDirs.push(nonGit);
    assert.equal(await computeWorkspaceFingerprint(nonGit), null);

    const gitDir = makeGitFixture();
    assert.equal(
      await computeWorkspaceFingerprint(gitDir, { ...process.env, AGY_FAST_PASS_CACHE: "0" }),
      null,
    );
  });
});

describe("run_checks Pass-Cache & [verified] signal integration", () => {
  it("serves [CACHED PASS] on repeated unchanged run, invalidates on edit, and emits [verified] once after edits", async () => {
    const dir = makeGitFixture();
    const runsFile = path.join(dir, ".runs");

    // 1st run: executes command
    const r1 = await runChecks({ cwd: dir, commands: [{ name: "unit", command: "npm test" }] });
    assert.equal(r1.isError, false);
    assert.match(r1.text, /\[PASS \d+ms\] unit/);
    assert.equal(fs.readFileSync(runsFile, "utf8").trim(), "1");
    // No edits yet -> no [verified] ready footer
    assert.doesNotMatch(r1.text, /\[verified: all edited files checked/);

    // 2nd identical run with 0 file changes -> CACHED PASS (command NOT re-executed)
    const r2 = await runChecks({ cwd: dir, commands: [{ name: "unit", command: "npm test" }] });
    assert.equal(r2.isError, false);
    assert.match(r2.text, /\[CACHED PASS\] unit/);
    assert.match(r2.text, /0 files changed since/);
    assert.equal(fs.readFileSync(runsFile, "utf8").trim(), "1");

    // outputMode: "full" bypasses Pass-Cache and runs fresh
    const rFull = await runChecks({
      cwd: dir,
      outputMode: "full",
      commands: [{ name: "unit", command: "npm test" }],
    });
    assert.match(rFull.text, /\[PASS\] unit/);
    assert.equal(fs.readFileSync(runsFile, "utf8").trim(), "2");

    // Apply an edit -> invalidates Pass-Cache and marks workspace as having unverified edits
    const editRes = await runApplyEdits({
      cwd: dir,
      edits: [{ path: "app.ts", hunks: [{ target: "val = 1;", replacement: "val = 42;" }] }],
    });
    assert.equal(editRes.isError, false);

    // 3rd run after edit -> executes fresh AND emits [verified] signal
    const r3 = await runChecks({ cwd: dir, commands: [{ name: "unit", command: "npm test" }] });
    assert.match(r3.text, /\[PASS \d+ms\] unit/);
    assert.match(r3.text, /\[verified: all edited files checked, 0 failures — ready to deliver\]/);
    assert.equal(fs.readFileSync(runsFile, "utf8").trim(), "3");

    // 4th run immediately after -> [CACHED PASS] and does NOT repeat [verified]
    const r4 = await runChecks({ cwd: dir, commands: [{ name: "unit", command: "npm test" }] });
    assert.match(r4.text, /\[CACHED PASS\] unit/);
    assert.doesNotMatch(r4.text, /\[verified: all edited files checked/);
    assert.equal(fs.readFileSync(runsFile, "utf8").trim(), "3");
  });

  it("primes Pass-Cache when apply_edits inline verify passes", async () => {
    const dir = makeGitFixture();
    const runsFile = path.join(dir, ".runs");

    const editVerify = await runApplyEdits({
      cwd: dir,
      edits: [{ path: "app.ts", hunks: [{ target: "val = 1;", replacement: "val = 7;" }] }],
      verify: "npm test",
    });
    assert.equal(editVerify.isError, false);
    assert.match(editVerify.text, /Verify \[PASS/);
    assert.equal(fs.readFileSync(runsFile, "utf8").trim(), "1");

    // Subsequent identical runChecks hits [CACHED PASS] without re-running npm test
    const r = await runChecks({ cwd: dir, commands: [{ name: "unit", command: "npm test" }] });
    assert.match(r.text, /\[CACHED PASS\] unit/);
    assert.equal(fs.readFileSync(runsFile, "utf8").trim(), "1");
  });
});
