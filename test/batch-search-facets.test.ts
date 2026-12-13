import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import {
  buildDiscoveryLadderRungs,
  createHitRoleClassifier,
  fitFacetBlock,
  getAreaKey,
  isDocsFilePath,
  shouldAllowDocsTier,
  shouldAllowTestsTier,
  splitIdentifierTokens,
} from "../src/utils/smart-search.js";

describe("greeg-style facets, role counters, docs/tests demotion, and discovery ladder", () => {
  it("computes area keys, identifier splits, strict caseSensitive contract, and tier/role classifiers accurately", () => {
    assert.equal(getAreaKey("packages/math-core/src/calc.ts"), "packages/math-core");
    assert.equal(getAreaKey("docs/specs/agents/plan.md"), "docs/specs");
    assert.equal(getAreaKey("src/app.ts"), "src");
    assert.equal(getAreaKey("README.md"), "(root)");

    assert.deepEqual(splitIdentifierTokens("SpawnBlocking"), ["spawn", "blocking"]);
    assert.deepEqual(splitIdentifierTokens("spawn_blocking"), ["spawn", "blocking"]);
    assert.deepEqual(splitIdentifierTokens("HTTPServerConfig"), ["http", "server", "config"]);
    assert.deepEqual(splitIdentifierTokens("calc-score"), ["calc", "score"]);

    // Contract: omitted caseSensitive === explicit caseSensitive: true (0 silent relaxation)
    assert.equal(buildDiscoveryLadderRungs({ queryType: "symbol", pattern: "SpawnBlocking" }).length, 0);
    assert.equal(
      buildDiscoveryLadderRungs({
        queryType: "symbol",
        pattern: "SpawnBlocking",
        explicitCaseSensitive: true,
      }).length,
      0,
    );
    // Opt-in caseSensitive: false enables identifier-split + substring-relax (>= 5 ident chars)
    const optedIn = buildDiscoveryLadderRungs({
      queryType: "symbol",
      pattern: "SpawnBlocking",
      explicitCaseSensitive: false,
    });
    assert.deepEqual(
      optedIn.map((r) => r.label),
      ["identifier-split", "substring-relax"],
    );
    // Short / punctuation patterns never trigger substring-relax
    assert.equal(
      buildDiscoveryLadderRungs({ queryType: "symbol", pattern: "---", explicitCaseSensitive: false }).length,
      0,
    );
    assert.equal(
      buildDiscoveryLadderRungs({ queryType: "symbol", pattern: "err", explicitCaseSensitive: false }).length,
      0,
    );
    // Multiline token-relax respects multiline: true
    const mlRungs = buildDiscoveryLadderRungs({
      queryType: "text",
      pattern: "retry backoff",
      explicitCaseSensitive: false,
      multiline: true,
    });
    assert.equal(mlRungs[0]?.label, "token-relax");
    assert.match(mlRungs[0]!.pattern, /\[\\s\\S\]\{0,40\}/);

    // Tier opt-in & docs path guards
    assert.equal(shouldAllowTestsTier({ glob: "!tests/**" }), false);
    assert.equal(shouldAllowDocsTier({ glob: "!*.md" }), false);
    assert.equal(shouldAllowTestsTier({ glob: "*latest*.ts" }), false);
    assert.equal(shouldAllowTestsTier({ glob: "*inspect*.ts" }), false);
    assert.equal(shouldAllowTestsTier({ glob: "*special*.ts" }), false);
    assert.equal(shouldAllowTestsTier({ path: "__mocks__" }), true);
    assert.equal(shouldAllowTestsTier({ path: "src/generated" }), true);
    assert.equal(shouldAllowTestsTier({ path: "pkg/foo_test.go" }), true);
    assert.equal(shouldAllowTestsTier({ path: "pkg/test_math.py" }), true);

    assert.equal(isDocsFilePath("src/doc/parser.ts"), false);
    assert.equal(isDocsFilePath("CMakeLists.txt"), false);
    assert.equal(isDocsFilePath("requirements.txt"), false);
    assert.equal(isDocsFilePath("docs/guide.md"), true);

    // fitFacetBlock keeps [next] even when areasLine is absent (1-area search)
    const singleAreaBlock = fitFacetBlock(
      {
        facetsLine: "... [facets: 15 hits · 3 files]",
        nextLine: '... [next: path:"src" | outputMode:"count"]',
      },
      200,
      200,
    );
    assert.match(singleAreaBlock, /\[next:/);

    // Role classifier accuracy
    const symRole = createHitRoleClassifier("foo", true, true);
    assert.equal(symRole("tests/a.test.ts", "function foo() { return 1; }"), "def");
    assert.equal(symRole("src/a.ts", "const obj = { fn: foo };"), "ident");
    assert.equal(symRole("src/a.ts", "const x = cond ? bar : foo;"), "ident");
    assert.equal(symRole("src/a.ts", "if (a < foo) {}"), "ident");
    assert.equal(symRole("src/a.ts", "const items: Array<foo> = [];"), "type");

    const textRole = createHitRoleClassifier("checkAnswer(x)", true, false);
    assert.equal(textRole("src/a.ts", "const a = checkAnswer(x);"), "call");
    assert.equal(textRole("src/a.ts", "if (checkAnswer) {"), "ident");
  });

  it("demotes docs/ and tests/ BEFORE maxResults truncation so >40 docs/tests hits cannot crowd out src/ (rg & Node)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-precap-demote-"));
    try {
      await fs.mkdir(path.join(dir, "__tests__"), { recursive: true });
      await fs.mkdir(path.join(dir, "docs"), { recursive: true });
      await fs.mkdir(path.join(dir, "src"), { recursive: true });

      // 45 files sorting ASCII-before `src/` (`__tests__/` and `docs/`)
      for (let i = 0; i < 25; i++) {
        await fs.writeFile(
          path.join(dir, "__tests__", `t_${String(i).padStart(2, "0")}.test.ts`),
          `expect(targetNeedle(${i})).toBe(true);\n`,
          "utf8",
        );
      }
      for (let i = 0; i < 20; i++) {
        await fs.writeFile(
          path.join(dir, "docs", `d_${String(i).padStart(2, "0")}.md`),
          `Documentation mention of targetNeedle #${i}\n`,
          "utf8",
        );
      }
      await fs.writeFile(
        path.join(dir, "src", "core.ts"),
        "export function targetNeedle(n: number) { return n + 1; }\n",
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: dir,
            queries: [
              { type: "text", pattern: "targetNeedle", maxResults: 40 },
              { type: "text", pattern: "targetNeedle", enclosing: true },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const [s0, s1] = res.text.split("\n\n");
        assert.match(s0!, /src\/core\.ts/, `Expected src/core.ts ahead of >40 docs/tests:\n${s0}`);
        assert.ok(s0!.indexOf("src/core.ts") < s0!.indexOf("__tests__/"), s0);
        // enclosing: true also ranks src/ ahead of MAX_ENCLOSING_FILES = 20 docs/tests
        assert.match(s1!, /src\/core\.ts/, `Expected enclosing to include src/core.ts:\n${s1}`);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("emits [facets], [areas], [next] and demotes docs/ and tests/ on broad text and symbol queries (rg & Node parity)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-facets-"));
    try {
      await fs.mkdir(path.join(dir, "docs", "specs"), { recursive: true });
      await fs.mkdir(path.join(dir, "tests"), { recursive: true });
      await fs.mkdir(path.join(dir, "packages", "math-core", "src"), { recursive: true });
      await fs.mkdir(path.join(dir, "packages", "app", "src"), { recursive: true });

      await fs.writeFile(
        path.join(dir, "docs", "specs", "a_design.md"),
        Array.from({ length: 6 }, (_, i) => `Design note ${i}: checkAnswer validates input`).join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, "tests", "a_check.test.ts"),
        [
          'import { checkAnswer } from "../packages/math-core/src/check.js";',
          ...Array.from({ length: 5 }, (_, i) => `expect(checkAnswer(${i})).toBe(true);`),
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, "packages", "math-core", "src", "check.ts"),
        [
          "export function checkAnswer(val: number): boolean {",
          "  // checkAnswer core",
          "  return val > 0;",
          "}",
          "export type CheckFn = typeof checkAnswer;",
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, "packages", "app", "src", "runner.ts"),
        [
          'import { checkAnswer } from "@uchitopia/math-core";',
          "export function run(x: number) {",
          "  const a = checkAnswer(x);",
          "  const b = checkAnswer(x + 1);",
          "  return a && b;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: dir,
            queries: [
              { type: "text", pattern: "checkAnswer" },
              { type: "symbol", pattern: "checkAnswer" },
              { type: "text", pattern: "checkAnswer", fileType: "md" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const secs = res.text.split("\n\n");

        const s0 = secs[0]!;
        assert.match(s0, /\.\.\. \[facets: \d+ hits · 4 files · .*def \d+.*call \d+.*import \d+.*demoted: \d+ test, \d+ docs\]/);
        assert.match(s0, /\.\.\. \[areas: /);
        assert.match(s0, /\.\.\. \[next: path:"packages\//);
        const idxCore = s0.indexOf("packages/math-core/src/check.ts");
        const idxApp = s0.indexOf("packages/app/src/runner.ts");
        const idxTest = s0.indexOf("tests/a_check.test.ts");
        const idxDoc = s0.indexOf("docs/specs/a_design.md");
        assert.ok(idxCore > 0 && idxApp > 0 && idxTest > 0 && idxDoc > 0, s0);
        assert.ok(idxCore < idxTest && idxApp < idxTest && idxTest < idxDoc, `Expected source < test < docs:\n${s0}`);

        const s1 = secs[1]!;
        assert.match(s1, /\.\.\. \[facets: \d+ hits · 4 files · .*demoted: \d+ test, \d+ docs\]/);
        assert.match(s1, /\.\.\. \[areas: /);
        const defIdx = s1.indexOf("[definitions]");
        const tstIdx = s1.indexOf("[tests/comments]");
        assert.ok(defIdx !== -1 && tstIdx > defIdx, s1);
        assert.ok(s1.indexOf("docs/specs/a_design.md", tstIdx) > tstIdx, s1);

        const s2 = secs[2]!;
        assert.match(s2, /docs\/specs\/a_design\.md/);
        assert.doesNotMatch(s2, /\[facets:/);
        assert.doesNotMatch(s2, /demoted:/);

        const tight = await runBatchSearch(
          {
            cwd: dir,
            maxChars: 520,
            queries: [{ type: "text", pattern: "checkAnswer" }],
          },
          { forceNodeFallback },
        );
        assert.equal(tight.isError, false);
        assert.ok(tight.text.length <= 520, `Got ${tight.text.length} chars:\n${tight.text}`);
        assert.match(tight.text, /packages\/math-core\/src\/check\.ts/);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps default/explicit caseSensitive: true exact, runs discovery ladder on caseSensitive: false with guaranteed provenance and linear Node token-relax", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ladder-"));
    try {
      await fs.writeFile(
        path.join(dir, "engine.ts"),
        [
          "export function spawn_blocking(task: string) { return task; }",
          "export function isIdentifierNode(n: string) { return n.length > 0; }",
          "export function retryWithExponentialBackoff() { return 42; }",
          `const noisy = "${"foo ".repeat(400)}bar";`,
        ].join("\n") + "\n",
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: dir,
            queries: [
              // Strict default (omitted) === explicit caseSensitive: true -> both exact (no matches)
              { type: "symbol", pattern: "SpawnBlocking" },
              { type: "symbol", pattern: "SpawnBlocking", caseSensitive: true },
              // Opt-in caseSensitive: false climbs identifier-split / substring-relax / token-relax
              { type: "symbol", pattern: "SpawnBlocking", caseSensitive: false },
              { type: "symbol", pattern: "isIdentifier", caseSensitive: false },
              { type: "text", pattern: "retry backoff", caseSensitive: false },
              // 0 candidate files (mismatched fileType) skips ladder cleanly
              { type: "symbol", pattern: "SpawnBlocking", caseSensitive: false, fileType: "rs" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const secs = res.text.split("\n\n");

        assert.match(secs[0]!, /\(no matches\)/);
        assert.doesNotMatch(secs[0]!, /\[discovery:/);
        assert.match(secs[1]!, /\(no matches\)/);
        assert.doesNotMatch(secs[1]!, /\[discovery:/);

        assert.match(secs[2]!, /\.\.\. \[discovery: 0 exact hits -> matched via identifier-split/);
        assert.match(secs[2]!, /\[definitions\]/);
        assert.match(secs[2]!, /spawn_blocking/);

        assert.match(secs[3]!, /\.\.\. \[discovery: 0 exact hits -> matched via substring-relax/);
        assert.match(secs[3]!, /\[definitions\]/);
        assert.match(secs[3]!, /isIdentifierNode/);

        assert.match(secs[4]!, /\.\.\. \[discovery: 0 exact hits -> matched via token-relax/);
        assert.match(secs[4]!, /retryWithExponentialBackoff/);

        assert.match(secs[5]!, /\(no matches\)/);

        // Provenance tag must survive tight maxChars
        const tightDisc = await runBatchSearch(
          {
            cwd: dir,
            maxChars: 500,
            queries: [{ type: "text", pattern: "retry backoff", caseSensitive: false, contextLines: 2 }],
          },
          { forceNodeFallback },
        );
        assert.equal(tightDisc.isError, false);
        assert.match(tightDisc.text, /\[discovery:/);
      }

      // Linear Node token-relax handles repetitive long lines without backtracking
      const t0 = performance.now();
      const linRes = await runBatchSearch(
        {
          cwd: dir,
          queries: [{ type: "text", pattern: "foo foo foo baz", caseSensitive: false }],
        },
        { forceNodeFallback: true },
      );
      const elapsed = performance.now() - t0;
      assert.equal(linRes.isError, false);
      assert.ok(elapsed < 500, `Expected linear Node token-relax (<500ms), got ${elapsed.toFixed(1)}ms`);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
