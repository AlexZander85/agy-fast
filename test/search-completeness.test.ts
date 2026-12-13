import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { formatSearchVerdict } from "../src/utils/search-verdict.js";

describe("formatSearchVerdict", () => {
  it("distinguishes exhaustive zero matches from degraded zero matches", () => {
    assert.equal(
      formatSearchVerdict({ matchCount: 0, maxResults: 40 }),
      "[complete: 0 matches; exhaustive]",
    );
    assert.equal(
      formatSearchVerdict({ matchCount: 0, maxResults: 40, timedOut: true }),
      "[degraded: 0 matches; timed out]",
    );
    assert.equal(
      formatSearchVerdict({ matchCount: 0, maxResults: 40, skippedLargeFiles: 2 }),
      "[degraded: 0 matches; 2 large file(s) skipped]",
    );
    assert.equal(
      formatSearchVerdict({ matchCount: 0, maxResults: 40, skippedErrors: 3 }),
      "[degraded: 0 matches; 3 unreadable path(s)]",
    );
    assert.equal(
      formatSearchVerdict({
        matchCount: 0,
        maxResults: 40,
        timedOut: true,
        skippedLargeFiles: 1,
        skippedErrors: 2,
      }),
      "[degraded: 0 matches; timed out, 1 large file(s) skipped, 2 unreadable path(s)]",
    );
    assert.equal(
      formatSearchVerdict({ matchCount: 0, maxResults: 40, hitCap: true }),
      "[degraded: 0 matches; scan cap reached]",
    );
  });

  it("emits cap marker on exact matchCount === maxResults or hitCap unless already noted", () => {
    assert.equal(
      formatSearchVerdict({ matchCount: 2, maxResults: 2 }),
      "[capped: reached maxResults=2; more matches may exist]",
    );
    assert.equal(
      formatSearchVerdict({ matchCount: 5, maxResults: 2 }),
      "[capped: reached maxResults=2; more matches may exist]",
    );
    assert.equal(
      formatSearchVerdict({ matchCount: 1, maxResults: 5, hitCap: true }),
      "[capped: reached maxResults=5; more matches may exist]",
    );
    assert.equal(
      formatSearchVerdict({
        matchCount: 2,
        maxResults: 2,
        hitCap: true,
        alreadyNotedTruncation: true,
      }),
      null,
    );
    assert.equal(
      formatSearchVerdict({ matchCount: 2, maxResults: 10 }),
      null,
    );
    assert.equal(
      formatSearchVerdict({ matchCount: 2, maxResults: 10, hitCap: false }),
      null,
    );
  });
});

describe("batch_search completeness & cap verdicts", () => {
  it("emits exhaustive zero verdict for text, regex, symbol, glob, and fuzzy queries", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-verdict-zero-"));
    try {
      await fs.writeFile(
        path.join(cwd, "sample.ts"),
        "export function existingHelper() {\n  return 42;\n}\n",
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd,
            queries: [
              { type: "text", pattern: "DEFINITELY_ABSENT_TOKEN" },
              { type: "regex", pattern: "ABSENT_REGEX_\\d+" },
              { type: "symbol", pattern: "absentSymbolName" },
              { type: "glob", pattern: "**/*.rs" },
              { type: "fuzzy", pattern: "zzz_missing_file_xyz" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const sections = res.text.split("\n\n");
        assert.equal(sections.length, 5);

        assert.match(sections[0]!, /\(no matches\)\n\[complete: 0 matches; exhaustive\]$/);
        assert.match(sections[1]!, /\(no matches\)\n\[complete: 0 matches; exhaustive\]$/);
        assert.match(sections[2]!, /\(no matches\)\n\[complete: 0 matches; exhaustive\]$/);
        assert.match(sections[3]!, /\(no files matched\)\n\[complete: 0 matches; exhaustive\]$/);
        assert.match(sections[4]!, /\(no files matched\)\n\[complete: 0 matches; exhaustive\]$/);
      }
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("emits cap marker on exact maxResults hits, suppresses duplicate on existing truncation footer, and adds zero tokens when under cap", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-verdict-cap-"));
    try {
      await fs.writeFile(
        path.join(cwd, "a.ts"),
        [
          "export function pairToken() {",
          "  const x = 'EXACT_PAIR_HIT';",
          "  const y = 'FOUR_HIT';",
          "  const z = 'FOUR_HIT';",
          "  return x + y + z;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(cwd, "b.ts"),
        [
          "import { pairToken } from './a.js';",
          "export const ref = pairToken();",
          "export const p2 = 'EXACT_PAIR_HIT';",
          "export const f3 = 'FOUR_HIT';",
          "export const f4 = 'FOUR_HIT';",
        ].join("\n") + "\n",
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        // Exact len === maxResults (2 matches, maxResults: 2) -> emits [capped: ...]
        const exactCap = await runBatchSearch(
          {
            cwd,
            queries: [
              { type: "text", pattern: "EXACT_PAIR_HIT", maxResults: 2 },
              { type: "regex", pattern: "EXACT_PAIR_HIT", maxResults: 2 },
              { type: "text", pattern: "EXACT_PAIR_HIT", outputMode: "files_with_matches", maxResults: 2 },
              { type: "glob", pattern: "*.ts", maxResults: 2 },
              { type: "fuzzy", pattern: "ts", maxResults: 2 },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(exactCap.isError, false);
        const exactSecs = exactCap.text.split("\n\n");
        assert.equal(exactSecs.length, 5);
        for (const sec of exactSecs) {
          assert.match(sec, /\[capped: reached maxResults=2; more matches may exist\]$/);
        }

        // Exact symbol cap (3 hits, maxResults: 3) -> emits [capped: ...]
        const symExact = await runBatchSearch(
          {
            cwd,
            queries: [{ type: "symbol", pattern: "pairToken", maxResults: 3 }],
          },
          { forceNodeFallback },
        );
        assert.equal(symExact.isError, false);
        assert.match(symExact.text, /\[capped: reached maxResults=3; more matches may exist\]$/);

        // Overflow (4 matches exist, maxResults: 2) -> existing truncation footer, no duplicate [capped:]
        const overflow = await runBatchSearch(
          {
            cwd,
            queries: [{ type: "text", pattern: "FOUR_HIT", maxResults: 2 }],
          },
          { forceNodeFallback },
        );
        assert.equal(overflow.isError, false);
        assert.match(overflow.text, /\.\.\. \[truncated at 2 matches\]$/);
        assert.doesNotMatch(overflow.text, /\[capped:/);

        // Under cap (2 matches exist, maxResults: 10) -> no cap marker and no truncation marker
        const underCap = await runBatchSearch(
          {
            cwd,
            queries: [
              { type: "text", pattern: "EXACT_PAIR_HIT", maxResults: 10 },
              { type: "glob", pattern: "*.ts", maxResults: 10 },
              { type: "fuzzy", pattern: "ts", maxResults: 10 },
              { type: "symbol", pattern: "pairToken", maxResults: 10 },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(underCap.isError, false);
        assert.doesNotMatch(underCap.text, /\[capped:/);
        assert.doesNotMatch(underCap.text, /truncated/);
      }
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("emits degraded zero verdict when oversized (>2 MiB) files or scan budgets skip work", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-verdict-degraded-"));
    try {
      await fs.writeFile(path.join(cwd, "small.ts"), "export const ok = true;\n", "utf8");
      // > 2 MiB file containing the searched token
      const oversized = `${"a".repeat(2 * 1024 * 1024 + 64)}\nOVERSIZED_NEEDLE_TOKEN\n`;
      await fs.writeFile(path.join(cwd, "huge.txt"), oversized, "utf8");

      // Single-file target reports skipped large file in both rg and Node fallback
      for (const forceNodeFallback of [false, true]) {
        const singleRes = await runBatchSearch(
          {
            cwd,
            queries: [{ type: "text", pattern: "OVERSIZED_NEEDLE_TOKEN", path: "huge.txt" }],
          },
          { forceNodeFallback },
        );
        assert.equal(singleRes.isError, false);
        assert.match(singleRes.text, /\(no matches\)\n\[degraded: 0 matches; 1 large file\(s\) skipped\]$/);
        assert.doesNotMatch(singleRes.text, /\[complete: 0 matches; exhaustive\]/);
      }

      // Directory scan in Node fallback tracks skipped large files across the walk
      const dirNodeRes = await runBatchSearch(
        {
          cwd,
          queries: [
            { type: "text", pattern: "OVERSIZED_NEEDLE_TOKEN" },
            { type: "text", pattern: "OVERSIZED_NEEDLE_TOKEN", outputMode: "files_with_matches" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(dirNodeRes.isError, false);
      for (const sec of dirNodeRes.text.split("\n\n")) {
        assert.match(sec, /\[degraded: 0 matches; 1 large file\(s\) skipped\]$/);
        assert.doesNotMatch(sec, /exhaustive/);
      }

      // Scan budget exceeded (walkMaxDirs) produces degraded timeout verdict
      for (let i = 0; i < 6; i++) {
        const sub = path.join(cwd, `sub-${i}`);
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(path.join(sub, "f.ts"), "export const v = 1;\n", "utf8");
      }
      const budgetRes = await runBatchSearch(
        {
          cwd,
          queries: [
            { type: "text", pattern: "NO_MATCH_BUDGET_TOKEN" },
            { type: "glob", pattern: "*.nonexistent" },
            { type: "fuzzy", pattern: "zzz_budget_miss" },
          ],
        },
        { forceNodeFallback: true, walkMaxDirs: 2 },
      );
      assert.equal(budgetRes.isError, false);
      const budgetSecs = budgetRes.text.split("\n\n");
      assert.equal(budgetSecs.length, 3);
      for (const sec of budgetSecs) {
        assert.match(sec, /scan budget reached/);
      }
      // Text scan also encountered huge.txt before stopping, combining both degraded reasons
      assert.match(
        budgetSecs[0]!,
        /\[degraded: 0 matches; timed out, 1 large file\(s\) skipped\]$/,
      );
      assert.match(budgetSecs[1]!, /\[degraded: 0 matches; timed out\]$/);
      assert.match(budgetSecs[2]!, /\[degraded: 0 matches; timed out\]$/);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});
