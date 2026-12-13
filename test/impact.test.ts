import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runAgyFastCli } from "../src/cli-runner.js";
import { hardenGitExecArgs, runBatchSearch } from "../src/tools/batch-search.js";
import { buildImpactGitDiffArgs } from "../src/utils/impact.js";
import { inferCwdFromAllAbsoluteToolArgs } from "../src/utils/mcp-cwd.js";
import { invalidateModuleGraphCaches } from "../src/utils/module-graph.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("batch_search type: 'impact' (blast-radius & test selection)", () => {
  it("preserves class-method barrel callers (AuthService.validate + >100-line diff hunk), handles staged/working/HEAD~1/a..b, and works in subdirectory cwd", async () => {
    invalidateModuleGraphCaches();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-impact-full-"));
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "test@example.com"]);
      git(root, ["config", "user.name", "Test User"]);

      const pkgDir = path.join(root, "packages", "auth");
      const appDir = path.join(root, "apps", "api");
      await fs.mkdir(path.join(pkgDir, "src"), { recursive: true });
      await fs.mkdir(path.join(pkgDir, "tests"), { recursive: true });
      await fs.mkdir(path.join(appDir, "src"), { recursive: true });

      await fs.writeFile(
        path.join(root, "package.json"),
        JSON.stringify({ name: "impact-mono", workspaces: ["packages/*", "apps/*"] }),
        "utf8",
      );
      await fs.writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "@acme/auth", exports: { ".": "./src/index.ts" } }),
        "utf8",
      );
      const authLines = [
        "export class AuthService {",
        "  validate(token: string): boolean {",
        "    return token.length > 0;",
        "  }",
        "  // padding lines to exceed 90 lines in one hunk",
        ...Array.from({ length: 95 }, (_, i) => `  private pad_${i}(): number { return ${i}; }`),
        "  verifyTail(token: string): boolean {",
        "    return token.startsWith('ok');",
        "  }",
        "}",
        "export function unrelatedHelper() { return 1; }",
      ];
      await fs.writeFile(path.join(pkgDir, "src", "auth.ts"), authLines.join("\n") + "\n", "utf8");
      await fs.writeFile(
        path.join(pkgDir, "src", "index.ts"),
        'export { AuthService, unrelatedHelper } from "./auth.js";\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(pkgDir, "tests", "auth.test.ts"),
        'import { AuthService } from "../src/index.js";\nconst s = new AuthService();\nconsole.log(s.validate("abc"));\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(appDir, "src", "handler.ts"),
        'import { AuthService } from "@acme/auth";\nexport function handle(t: string) {\n  return new AuthService().validate(t);\n}\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(appDir, "src", "other.ts"),
        'import { unrelatedHelper } from "@acme/auth";\nexport const x = unrelatedHelper();\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(appDir, "src", "tail-caller.ts"),
        'import { AuthService } from "@acme/auth";\nexport function tail(t: string) {\n  return new AuthService().verifyTail(t);\n}\n',
        "utf8",
      );

      git(root, ["add", "."]);
      git(root, ["commit", "-m", "init"]);
      const baseSha = git(root, ["rev-parse", "HEAD"]);

      // 1. Class-method barrel impact: AuthService.validate must reach apps/api/src/handler.ts via barrel
      //    while skipping apps/api/src/other.ts (unrelated consumer of the same barrel)
      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: root,
            queries: [{ type: "impact", pattern: "packages/auth/src/auth.ts::AuthService.validate" }],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false, res.text);
        const affectedOnly = res.text.slice(0, res.text.indexOf("Git co-change"));
        assert.match(affectedOnly, /apps\/api\/src\/handler\.ts \(via packages\/auth\/src\/index\.ts/);
        assert.match(affectedOnly, /packages\/auth\/tests\/auth\.test\.ts/);
        assert.doesNotMatch(affectedOnly, /apps\/api\/src\/other\.ts/);
      }

      // 2. Edit BOTH validate() AND verifyTail() (>95 lines later in one large hunk) -> stage & commit
      const editedAuth = authLines
        .map((l) =>
          l.includes("token.length > 0")
            ? "    return token.trim().length > 0;"
            : l.includes("pad_")
              ? l.replace("return ", "return 1 + ")
              : l.includes("startsWith('ok')")
                ? "    return token.startsWith('ok_v2');"
                : l,
        )
        .join("\n") + "\n";
      await fs.writeFile(path.join(pkgDir, "src", "auth.ts"), editedAuth, "utf8");

      // working + staged + HEAD diffs
      const workRes = await runBatchSearch({ cwd: root, queries: [{ type: "impact", pattern: "working" }] });
      assert.equal(workRes.isError, false, workRes.text);
      assert.match(workRes.text, /apps\/api\/src\/handler\.ts/);
      assert.match(workRes.text, /apps\/api\/src\/tail-caller\.ts/);

      git(root, ["add", "packages/auth/src/auth.ts"]);
      const stagedRes = await runBatchSearch({ cwd: root, queries: [{ type: "impact", pattern: "staged" }] });
      assert.equal(stagedRes.isError, false, stagedRes.text);
      assert.match(stagedRes.text, /apps\/api\/src\/handler\.ts/);
      assert.match(stagedRes.text, /apps\/api\/src\/tail-caller\.ts/);

      // Subdirectory cwd (`packages/auth`) MUST work via `--relative` (no double-path ENOENT)
      const subRes = await runBatchSearch({ cwd: pkgDir, queries: [{ type: "impact", pattern: "staged" }] });
      assert.equal(subRes.isError, false, subRes.text);
      assert.match(subRes.text, /src\/auth\.ts/);
      assert.match(subRes.text, /tests\/auth\.test\.ts/);
      assert.doesNotMatch(subRes.text, /none readable on disk/);

      git(root, ["commit", "-m", "update auth"]);
      const headSha = git(root, ["rev-parse", "HEAD"]);

      // HEAD~1 and a..b range diffs
      const rangeRes = await runBatchSearch({
        cwd: root,
        queries: [
          { type: "impact", pattern: "HEAD~1" },
          { type: "impact", pattern: `${baseSha}..${headSha}` },
        ],
      });
      assert.equal(rangeRes.isError, false, rangeRes.text);
      const [r1, r2] = rangeRes.text.split("\n\n");
      assert.match(r1!, /apps\/api\/src\/handler\.ts/);
      assert.match(r2!, /apps\/api\/src\/tail-caller\.ts/);

      // CLI `--impact` support
      let cliOut = "";
      let cliErr = "";
      const cliExit = await runAgyFastCli(
        ["search", "--cwd", root, "--impact", "packages/auth/src/auth.ts::AuthService.validate"],
        {
          cwd: root,
          stdout: { write: (chunk: string) => { cliOut += chunk; return true; } } as unknown as NodeJS.WritableStream,
          stderr: { write: (chunk: string) => { cliErr += chunk; return true; } } as unknown as NodeJS.WritableStream,
        },
      );
      assert.equal(cliExit, 0, cliErr);
      assert.match(cliOut, /apps\/api\/src\/handler\.ts/);

      // mcp-cwd `inferCwdFromAllAbsoluteToolArgs` uses `splitSymbolShorthandSpec` (handles both `::` and `#`)
      const absSpec = `${path.join(pkgDir, "src", "auth.ts")}::AuthService.validate`;
      const absHash = `${path.join(pkgDir, "src", "auth.ts")}#AuthService.validate`;
      assert.equal(
        path.resolve(inferCwdFromAllAbsoluteToolArgs("batch_search", { queries: [{ type: "impact", pattern: absSpec }] }) ?? ""),
        path.resolve(root),
      );
      assert.equal(
        path.resolve(inferCwdFromAllAbsoluteToolArgs("batch_search", { queries: [{ type: "impact", pattern: absHash }] }) ?? ""),
        path.resolve(root),
      );
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("hardens git diff args and cleanly rejects flags, ../outside paths, directories, deleted files, and works on non-TS repos", async () => {
    invalidateModuleGraphCaches();
    // Verify shared hardenGitExecArgs wraps buildImpactGitDiffArgs with full hardening flags + --relative + --
    const diffArgs = buildImpactGitDiffArgs("HEAD");
    assert.ok(diffArgs && diffArgs.includes("--relative") && diffArgs.at(-1) === "--");
    const hardened = hardenGitExecArgs(diffArgs);
    assert.ok(hardened.includes("core.alternateRefsCommand="));
    assert.ok(hardened.includes("diff.external="));
    assert.ok(hardened.includes("gpg.openpgp.program=false"));
    assert.ok(hardened.includes("gpg.ssh.program=false"));
    assert.ok(hardened.includes("gpg.x509.program=false"));
    assert.ok(hardened.includes("--no-ext-diff"));
    assert.ok(hardened.includes("--no-textconv"));
    assert.equal(buildImpactGitDiffArgs("--output=/tmp/evil"), null);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-impact-sec-"));
    try {
      git(root, ["init"]);
      await fs.mkdir(path.join(root, "pypkg"), { recursive: true });
      await fs.writeFile(path.join(root, "pypkg", "calc.py"), "def score(x):\n    return x * 2\n", "utf8");
      await fs.writeFile(path.join(root, "pypkg", "app.py"), "from .calc import score\nprint(score(10))\n", "utf8");
      await fs.writeFile(path.join(root, "pypkg", "test_calc.py"), "from .calc import score\nassert score(2) == 4\n", "utf8");

      const negRes = await runBatchSearch({
        cwd: root,
        queries: [
          { type: "impact", pattern: "--output=/tmp/pwn" },
          { type: "impact", pattern: "../outside.ts" },
          { type: "impact", pattern: "pypkg" },
          { type: "impact", pattern: "pypkg/deleted.py" },
          { type: "impact", pattern: "pypkg/calc.py::score" },
        ],
      });
      const secs = negRes.text.split("\n\n");
      assert.match(secs[0]!, /ERROR:/i);
      assert.match(secs[1]!, /ERROR:.*inside cwd/i);
      assert.match(secs[2]!, /ERROR:.*directory/i);
      assert.match(secs[3]!, /ERROR:.*does not exist/i);
      assert.match(secs[4]!, /pypkg\/app\.py/);
      assert.match(secs[4]!, /pypkg\/test_calc\.py/);
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
