import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { runQuickOutline } from "../src/tools/read-slices.js";
import { isRipgrepAvailable } from "../src/utils/exec-utils.js";
import { clearWorkspaceCaches } from "../src/utils/workspace-cache.js";

describe("batch_search auto-compact, bare-identifier bubbling, and size/symbol hints", () => {
  it("auto-compacts broad default-mode text/regex overflow across >=12 files while keeping explicit outputMode:'content' verbatim", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-autocompact-"));
    try {
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fs.mkdir(path.join(tmpDir, "test"), { recursive: true });
      await fs.mkdir(path.join(tmpDir, "docs"), { recursive: true });

      // 4 source files + 8 test files + 3 doc files = 15 distinct matched files (45 total hits > default maxResults 40 -> 14 files in result)
      for (let i = 0; i < 4; i++) {
        const lines = [
          `export function handleFlow_${i}(id: string) {`,
          `  const step1 = "FLOW_TOKEN_ALPHA_${i}_1_${"x".repeat(40)}";`,
          `  const step2 = "FLOW_TOKEN_ALPHA_${i}_2_${"x".repeat(40)}";`,
          `  const step3 = "FLOW_TOKEN_ALPHA_${i}_3_${"x".repeat(40)}";`,
          `  return [step1, step2, step3];`,
          `}`,
        ];
        await fs.writeFile(path.join(tmpDir, "src", `service_${i}.ts`), `${lines.join("\n")}\n`, "utf8");
      }
      for (let i = 0; i < 8; i++) {
        const lines = Array.from(
          { length: 3 },
          (_, k) => `expect("FLOW_TOKEN_ALPHA_test_${i}_${k}_${"y".repeat(40)}").toBeTruthy();`,
        );
        await fs.writeFile(path.join(tmpDir, "test", `flow_${i}.test.ts`), `${lines.join("\n")}\n`, "utf8");
      }
      for (let i = 0; i < 3; i++) {
        const lines = Array.from(
          { length: 3 },
          (_, k) => `- Documentation note FLOW_TOKEN_ALPHA_doc_${i}_${k} ${"z".repeat(40)}`,
        );
        await fs.writeFile(path.join(tmpDir, "docs", `guide_${i}.md`), `${lines.join("\n")}\n`, "utf8");
      }

      // 1. Default mode (outputMode omitted) + >=12 files + truncated (default maxResults=40) -> auto-compacts (rg + Node parity)
      const defaultQuery = [{ type: "text" as const, pattern: "FLOW_TOKEN_ALPHA" }];
      const rgCompact = await runBatchSearch({ cwd: tmpDir, queries: defaultQuery });
      const nodeCompact = await runBatchSearch(
        { cwd: tmpDir, queries: defaultQuery },
        { forceNodeFallback: true },
      );
      assert.equal(rgCompact.isError, false);
      assert.equal(rgCompact.text, nodeCompact.text);
      assert.match(
        rgCompact.text,
        /\[auto-compacted: \d+ files \/ \d+ hits; pass outputMode:"content" or narrow path\/glob for full lines\]/,
      );
      assert.match(rgCompact.text, /\nFiles: /);
      assert.match(rgCompact.text, /src\/service_0\.ts \(\d+\)/);
      // Top-5 snippet preview must prefer non-test/non-doc source hits over tests/docs
      const beforeFilesList = rgCompact.text.split("\nFiles:")[0]!;
      assert.match(beforeFilesList, /src\/service_0\.ts/);
      assert.doesNotMatch(beforeFilesList, /test\/flow_\d+\.test\.ts/);
      assert.doesNotMatch(beforeFilesList, /docs\/guide_\d+\.md/);
      const shownHitLines = beforeFilesList
        .split("\n")
        .filter((l) => /^  \d+: /.test(l));
      assert.equal(shownHitLines.length, 5, `Expected top-5 source hits, got ${shownHitLines.length}:\n${beforeFilesList}`);
      // Redundant broad-scan tip must NOT duplicate the auto-compact note
      assert.doesNotMatch(rgCompact.text, /\[tip: for broad scans/);

      // 2. Non-truncated (maxResults=200) but raw rendered content > 1.5x char budget -> auto-compacts
      const overflowBudgetRes = await runBatchSearch({
        cwd: tmpDir,
        maxChars: 1400,
        queries: [{ type: "text", pattern: "FLOW_TOKEN_ALPHA", maxResults: 200 }],
      });
      assert.equal(overflowBudgetRes.isError, false);
      assert.ok(overflowBudgetRes.text.length <= 1400, `Got ${overflowBudgetRes.text.length} chars`);
      assert.ok(Buffer.byteLength(overflowBudgetRes.text, "utf8") <= 8_800);
      assert.match(
        overflowBudgetRes.text,
        /\[auto-compacted: 15 files \/ 45 hits; pass outputMode:"content" or narrow path\/glob for full lines\]/,
      );

      // 3. Regex with omitted outputMode + >=12 files + overflow also auto-compacts
      const regexCompact = await runBatchSearch({
        cwd: tmpDir,
        queries: [{ type: "regex", pattern: "FLOW_TOKEN_ALPHA_\\w+" }],
      });
      assert.equal(regexCompact.isError, false);
      assert.match(regexCompact.text, /\[auto-compacted: \d+ files \/ \d+ hits; pass outputMode:"content"/);

      // 4. Explicit outputMode: "content" is NEVER auto-compacted (even on >=12 files + truncated + >1.5x overflow)
      const explicitContentTrunc = await runBatchSearch({
        cwd: tmpDir,
        queries: [{ type: "text", pattern: "FLOW_TOKEN_ALPHA", outputMode: "content" }],
      });
      assert.equal(explicitContentTrunc.isError, false);
      assert.doesNotMatch(explicitContentTrunc.text, /\[auto-compacted:/);
      assert.match(explicitContentTrunc.text, /\.\.\. \[truncated at 40 matches\]/);

      const explicitContentOverflow = await runBatchSearch({
        cwd: tmpDir,
        maxChars: 1400,
        queries: [{ type: "text", pattern: "FLOW_TOKEN_ALPHA", outputMode: "content", maxResults: 200 }],
      });
      assert.equal(explicitContentOverflow.isError, false);
      assert.doesNotMatch(explicitContentOverflow.text, /\[auto-compacted:/);
      assert.match(explicitContentOverflow.text, /\.\.\. \[truncated: showed \d+ of 45 matches/);

      // 5. Does NOT auto-compact when enclosing: true or summary outputModes
      const enclosingRes = await runBatchSearch({
        cwd: tmpDir,
        queries: [{ type: "text", pattern: "FLOW_TOKEN_ALPHA", enclosing: true }],
      });
      assert.equal(enclosingRes.isError, false);
      assert.doesNotMatch(enclosingRes.text, /\[auto-compacted:/);

      const filesModeRes = await runBatchSearch({
        cwd: tmpDir,
        queries: [{ type: "text", pattern: "FLOW_TOKEN_ALPHA", outputMode: "files_with_matches" }],
      });
      assert.equal(filesModeRes.isError, false);
      assert.doesNotMatch(filesModeRes.text, /\[auto-compacted:/);

      // 6. Does NOT auto-compact when < 12 files (11 files) even when truncated/overflowing
      const elevenDir = path.join(tmpDir, "eleven");
      await fs.mkdir(elevenDir, { recursive: true });
      for (let i = 0; i < 11; i++) {
        const lines = Array.from(
          { length: 5 },
          (_, k) => `export const e_${i}_${k} = "ELEVEN_ONLY_TOKEN_${i}_${k}_${"w".repeat(60)}";`,
        );
        await fs.writeFile(path.join(elevenDir, `f_${String(i).padStart(2, "0")}.ts`), `${lines.join("\n")}\n`, "utf8");
      }
      const elevenRes = await runBatchSearch({
        cwd: elevenDir,
        maxChars: 1400,
        queries: [{ type: "text", pattern: "ELEVEN_ONLY_TOKEN" }],
      });
      assert.equal(elevenRes.isError, false);
      assert.doesNotMatch(elevenRes.text, /\[auto-compacted:/);

      // 7. Does NOT auto-compact when >=12 files fit cleanly without truncation and <=1.5x budget
      const smallManyDir = path.join(tmpDir, "small-many");
      await fs.mkdir(smallManyDir, { recursive: true });
      for (let i = 0; i < 14; i++) {
        await fs.writeFile(
          path.join(smallManyDir, `s_${String(i).padStart(2, "0")}.ts`),
          `export const s${i} = "FIT_CLEAN_TOKEN";\n`,
          "utf8",
        );
      }
      const fitCleanRes = await runBatchSearch({
        cwd: smallManyDir,
        queries: [{ type: "text", pattern: "FIT_CLEAN_TOKEN" }],
      });
      assert.equal(fitCleanRes.isError, false);
      assert.doesNotMatch(fitCleanRes.text, /\[auto-compacted:/);
      assert.match(fitCleanRes.text, /s_13\.ts/);

      // 8. When ALL matched files are tests/docs, auto-compact falls back to top-5 overall hits
      const onlyDocsTestsDir = path.join(tmpDir, "only-tests-docs");
      await fs.mkdir(path.join(onlyDocsTestsDir, "tests"), { recursive: true });
      await fs.mkdir(path.join(onlyDocsTestsDir, "docs"), { recursive: true });
      for (let i = 0; i < 10; i++) {
        await fs.writeFile(
          path.join(onlyDocsTestsDir, "tests", `case_${String(i).padStart(2, "0")}.test.ts`),
          Array.from({ length: 3 }, (_, k) => `it("TEST_DOC_ONLY_${i}_${k}", () => {});`).join("\n") + "\n",
          "utf8",
        );
      }
      for (let i = 0; i < 4; i++) {
        await fs.writeFile(
          path.join(onlyDocsTestsDir, "docs", `note_${i}.md`),
          Array.from({ length: 3 }, (_, k) => `Doc line TEST_DOC_ONLY_${i}_${k}`).join("\n") + "\n",
          "utf8",
        );
      }
      const fallbackRes = await runBatchSearch({
        cwd: onlyDocsTestsDir,
        queries: [{ type: "text", pattern: "TEST_DOC_ONLY" }],
      });
      assert.equal(fallbackRes.isError, false);
      assert.match(fallbackRes.text, /\[auto-compacted: \d+ files \/ \d+ hits; pass outputMode:"content"/);
      const fallbackHits = fallbackRes.text
        .split("\nFiles:")[0]!
        .split("\n")
        .filter((l) => /^  \d+: /.test(l));
      assert.equal(fallbackHits.length, 5);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("bubbles definitions first for bare-identifier type:'text' across >=3 files with zero dropped hits", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-defbubble-"));
    try {
      await fs.writeFile(
        path.join(tmpDir, "a_caller.ts"),
        "export const first = computeInvoiceTotal(10);\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(tmpDir, "b_caller.ts"),
        "export const second = computeInvoiceTotal(20);\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(tmpDir, "c_caller.ts"),
        "// comment mentioning computeInvoiceTotal\nexport const third = computeInvoiceTotal(30);\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(tmpDir, "z_billing.ts"),
        [
          "const preview = computeInvoiceTotal(0);",
          "export function computeInvoiceTotal(amount: number): number {",
          "  return amount * 1.1;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          { cwd: tmpDir, queries: [{ type: "text", pattern: "computeInvoiceTotal" }] },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const zIdx = res.text.indexOf("z_billing.ts");
        const aIdx = res.text.indexOf("a_caller.ts");
        const bIdx = res.text.indexOf("b_caller.ts");
        const cIdx = res.text.indexOf("c_caller.ts");
        assert.ok(zIdx > 0 && aIdx > zIdx && bIdx > aIdx && cIdx > bIdx, `Expected z_billing.ts first:\n${res.text}`);
        // Within z_billing.ts, the definition line (L2) bubbles before the earlier usage line (L1), and L1 is NOT dropped
        const defIdx = res.text.indexOf("  2: export function computeInvoiceTotal");
        const usageIdx = res.text.indexOf("  1: const preview = computeInvoiceTotal(0);");
        assert.ok(defIdx > zIdx && usageIdx > defIdx && usageIdx < aIdx, `Expected L2 def before L1 usage:\n${res.text}`);
        // Zero exact hits dropped across all 4 files
        assert.ok(res.text.includes("computeInvoiceTotal(10)"));
        assert.ok(res.text.includes("computeInvoiceTotal(20)"));
        assert.ok(res.text.includes("computeInvoiceTotal(30)"));
      }

      // Guard 1: contextLines > 0 must NOT reorder
      const ctxRes = await runBatchSearch({
        cwd: tmpDir,
        queries: [{ type: "text", pattern: "computeInvoiceTotal", contextLines: 1 }],
      });
      assert.ok(ctxRes.text.indexOf("a_caller.ts") < ctxRes.text.indexOf("z_billing.ts"));

      // Guard 2: type: "regex" must NOT reorder
      const regexRes = await runBatchSearch({
        cwd: tmpDir,
        queries: [{ type: "regex", pattern: "computeInvoiceTotal" }],
      });
      assert.ok(regexRes.text.indexOf("a_caller.ts") < regexRes.text.indexOf("z_billing.ts"));

      // Guard 3: non-identifier pattern must NOT reorder
      const nonIdentRes = await runBatchSearch({
        cwd: tmpDir,
        queries: [{ type: "text", pattern: "computeInvoiceTotal(" }],
      });
      assert.ok(nonIdentRes.text.indexOf("a_caller.ts") < nonIdentRes.text.indexOf("z_billing.ts"));

      // Guard 4: 2 matched files also bubble definitions first for bare-identifier text queries
      const twoDir = path.join(tmpDir, "two-files");
      await fs.mkdir(twoDir, { recursive: true });
      await fs.writeFile(path.join(twoDir, "a_use.ts"), "const x = onlyTwoFilesSym(1);\n", "utf8");
      await fs.writeFile(path.join(twoDir, "z_def.ts"), "export function onlyTwoFilesSym(n: number) { return n; }\n", "utf8");
      const twoRes = await runBatchSearch({
        cwd: twoDir,
        queries: [{ type: "text", pattern: "onlyTwoFilesSym" }],
      });
      assert.ok(twoRes.text.indexOf("z_def.ts") < twoRes.text.indexOf("a_use.ts"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("annotates >32KB files with quick_outline size hints and adds zero-I/O cached symbol bounds", async () => {
    clearWorkspaceCaches();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-size-hints-"));
    try {
      const hugeLines: string[] = [
        "export function calcTax(amount: number) {",
        '  const marker = "SIZE_HINT_NEEDLE_SHORT";',
        "  return amount * 0.2 + marker.length;",
        "}",
        "export function computeExtremelyVerboseFinancialAuditReportName(x: number) {",
        '  const longMarker = "SIZE_HINT_NEEDLE_LONG";',
        "  return x + longMarker.length;",
        "}",
      ];
      // Pad file past 32 * 1024 bytes (~42 KB)
      for (let i = 0; i < 820; i++) {
        hugeLines.push(`const paddingRow_${String(i).padStart(4, "0")} = "${"p".repeat(32)}";`);
      }
      const hugePath = path.join(tmpDir, "huge.ts");
      await fs.writeFile(hugePath, `${hugeLines.join("\n")}\n`, "utf8");
      const hugeStat = await fs.stat(hugePath);
      assert.ok(hugeStat.size > 32 * 1024, `Expected >32KB, got ${hugeStat.size}`);

      const smallPath = path.join(tmpDir, "small.ts");
      await fs.writeFile(
        smallPath,
        [
          "export function miniFn() {",
          '  return "SIZE_HINT_NEEDLE_SHORT";',
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      // 1. Cold outline cache: >32KB file gets estimated [~NL -> quick_outline]; <=32KB gets no size hint; no [in ...] yet
      const expectedEstLines = Math.round(hugeStat.size / 40);
      const coldRes = await runBatchSearch({
        cwd: tmpDir,
        queries: [{ type: "text", pattern: "SIZE_HINT_NEEDLE_SHORT" }],
      });
      assert.equal(coldRes.isError, false);
      assert.ok(
        coldRes.text.includes(`huge.ts [~${expectedEstLines}L -> quick_outline]`),
        `Expected estimated line hint on huge.ts:\n${coldRes.text}`,
      );
      assert.ok(
        coldRes.text.includes("\nsmall.ts\n"),
        `Expected no size hint on small.ts:\n${coldRes.text}`,
      );
      assert.doesNotMatch(coldRes.text, /\[in calcTax/);

      // 2. Warm the outline cache via quick_outline
      const outlineRes = await runQuickOutline({ cwd: tmpDir, paths: ["huge.ts", "small.ts"] });
      assert.equal(outlineRes.isError, false);

      // 3. Re-run batch_search: exact line count on huge.ts, concise [in sym L..-..] on matched lines,
      // long symbol names (>35 chars) omitted, and ZERO fs.readFile calls when rg is available!
      const rgAvailable = await isRipgrepAvailable();
      type ReadFileFn = (...args: unknown[]) => Promise<unknown>;
      const origReadFile = fs.readFile as ReadFileFn;
      let readFileCalls = 0;
      (fs as unknown as { readFile: ReadFileFn }).readFile = async (...args: unknown[]) => {
        readFileCalls += 1;
        return origReadFile(...args);
      };
      try {
        const warmRes = await runBatchSearch({
          cwd: tmpDir,
          queries: [
            { type: "text", pattern: "SIZE_HINT_NEEDLE_SHORT", contextLines: 1 },
            { type: "text", pattern: "SIZE_HINT_NEEDLE_LONG" },
          ],
        });
        assert.equal(warmRes.isError, false);
        if (rgAvailable) {
          assert.equal(readFileCalls, 0, "Cached symbol bounds must perform ZERO extra fs.readFile calls");
        }
        // Exact line count (no '~') when outline cache already knows lineCount
        const exactLineCount = hugeLines.length + 1; // trailing newline adds final empty line in split("\n")
        assert.ok(
          warmRes.text.includes(`huge.ts [${exactLineCount}L -> quick_outline]`),
          `Expected exact cached line count [${exactLineCount}L -> quick_outline]:\n${warmRes.text}`,
        );
        // Concise symbol tags (<= 35 chars) attached to matched lines only, not context lines
        assert.ok(
          warmRes.text.includes('  2:   const marker = "SIZE_HINT_NEEDLE_SHORT"; [in calcTax L1-4]'),
          `Expected [in calcTax L1-4] on matched line:\n${warmRes.text}`,
        );
        assert.ok(
          warmRes.text.includes('  2:   return "SIZE_HINT_NEEDLE_SHORT"; [in miniFn L1-3]'),
          `Expected [in miniFn L1-3] on cached small.ts:\n${warmRes.text}`,
        );
        // Context lines (line 1 / line 3 with '-') must NOT carry [in ...]
        assert.doesNotMatch(warmRes.text, /  1- .*\[in /);
        assert.doesNotMatch(warmRes.text, /  3- .*\[in /);
        // Over-long symbol tag (>35 chars) must be omitted
        assert.doesNotMatch(
          warmRes.text,
          /\[in computeExtremelyVerboseFinancialAuditReportName/,
        );
      } finally {
        (fs as unknown as { readFile: ReadFileFn }).readFile = origReadFile;
      }
    } finally {
      clearWorkspaceCaches();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps a clean 1-line [file: N lines; M symbols] header on truncated quick_outline responses", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-trunc-outline-"));
    try {
      const lines: string[] = [];
      for (let i = 0; i < 120; i++) {
        lines.push(`export function handlerStage_${String(i).padStart(3, "0")}_longName() {`);
        lines.push(`  return ${i};`);
        lines.push("}");
      }
      await fs.writeFile(path.join(tmpDir, "many_symbols.ts"), `${lines.join("\n")}\n`, "utf8");
      await fs.writeFile(
        path.join(tmpDir, "tiny.ts"),
        "export function ok() { return 1; }\n",
        "utf8",
      );

      // Truncated outline uses clean 1-line [file: N lines; M symbols] header
      const truncRes = await runQuickOutline({
        cwd: tmpDir,
        paths: ["many_symbols.ts"],
        maxChars: 1_200,
      });
      assert.equal(truncRes.isError, false);
      assert.ok(truncRes.text.length <= 1_200);
      assert.match(
        truncRes.text,
        /^\[many_symbols\.ts: 361 lines; 120 symbols\]\n/,
        `Expected clean 1-line truncated header:\n${truncRes.text}`,
      );

      // Non-truncated outline preserves standard ## Outline header
      const fullRes = await runQuickOutline({ cwd: tmpDir, paths: ["tiny.ts"] });
      assert.equal(fullRes.isError, false);
      assert.match(fullRes.text, /^## Outline: tiny\.ts \(2 lines\)\n/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
