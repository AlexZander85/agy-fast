import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { walkFiles } from "../src/utils/fs-utils.js";
import { isGitignored, parseGitignoreRules } from "../src/utils/gitignore.js";

describe("gitignore-aware walkFiles + glob/fuzzy/Node parity", () => {
  it("parses anchored, unanchored, dir-only, and negated gitignore rules accurately", () => {
    const rules = parseGitignoreRules(
      [
        "# comment",
        "/video/research/",
        "*.tmp",
        "!important.tmp",
        "docs/generated/**",
        "cache/",
      ].join("\n"),
      "",
    );
    assert.equal(isGitignored("video/research", true, rules), true);
    assert.equal(isGitignored("video/research", false, rules), false); // dirOnly
    assert.equal(isGitignored("sub/video/research", true, rules), false); // anchored
    assert.equal(isGitignored("a/b/foo.tmp", false, rules), true);
    assert.equal(isGitignored("a/b/important.tmp", false, rules), false); // negated
    assert.equal(isGitignored("docs/generated/a.ts", false, rules), true);
    assert.equal(isGitignored("pkg/cache", true, rules), true);
    assert.equal(isGitignored("pkg/cache", false, rules), false);
  });

  it("skips root and nested .gitignore/.rgignore directories in glob, fuzzy, and Node search while honoring explicit path", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-gitignore-"));
    try {
      await fs.mkdir(path.join(root, ".git"), { recursive: true });
      await fs.mkdir(path.join(root, "video", "research", "deep"), { recursive: true });
      await fs.mkdir(path.join(root, "smm", "research"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "core"), { recursive: true });
      await fs.mkdir(path.join(root, "docs", "research"), { recursive: true });

      await fs.writeFile(path.join(root, ".gitignore"), "/video/research/\n*.ignored.ts\n", "utf8");
      await fs.writeFile(path.join(root, "smm", ".gitignore"), "/research/\n", "utf8");

      await fs.writeFile(
        path.join(root, "video", "research", "deep", "research-junk.ts"),
        "export const JUNK_TOKEN = 1;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "smm", "research", "smm-research.md"),
        "JUNK_TOKEN in smm\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "core", "research-real.ts"),
        "export const REAL_TOKEN = 1;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "core", "skip.ignored.ts"),
        "export const IGNORED_FILE = 1;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "docs", "research", "plan.md"),
        "# Research plan\n",
        "utf8",
      );

      const walked = await walkFiles(root, { respectGitignore: true });
      assert.ok(walked.files.includes("packages/core/research-real.ts"));
      assert.ok(walked.files.includes("docs/research/plan.md"));
      assert.ok(!walked.files.some((f) => f.startsWith("video/research/")));
      assert.ok(!walked.files.some((f) => f.startsWith("smm/research/")));
      assert.ok(!walked.files.includes("packages/core/skip.ignored.ts"));

      const res = await runBatchSearch(
        {
          cwd: root,
          queries: [
            { type: "glob", pattern: "*research*" },
            { type: "fuzzy", pattern: "research" },
            { type: "text", pattern: "JUNK_TOKEN" },
            { type: "glob", pattern: "*.ts", path: "video" },
            { type: "glob", pattern: "*.ts", path: "video/research" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(res.isError, false);
      const secs = res.text.split("\n\n");
      assert.match(secs[0]!, /packages\/core\/research-real\.ts/);
      assert.doesNotMatch(secs[0]!, /video\/research/);
      assert.doesNotMatch(secs[0]!, /smm\/research/);
      assert.match(secs[1]!, /packages\/core\/research-real\.ts/);
      assert.doesNotMatch(secs[1]!, /video\/research/);
      assert.doesNotMatch(secs[1]!, /smm\/research/);
      assert.match(secs[2]!, /\(no matches\)/);
      assert.match(secs[3]!, /\(no files matched\)/);
      assert.match(secs[4]!, /video\/research\/deep\/research-junk\.ts/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
