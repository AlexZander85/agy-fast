import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { runApplyEdits } from "../src/tools/apply-edits.js";

describe("apply_edits D1 disambiguation, overlap trimming, recovery & churn hint", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-d1-recovery-"));
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("shows enclosing symbol + prev/next anchor on duplicate_ambiguous and caps at 8 hits", async () => {
    const symFile = path.join(tmpDir, "dup-symbols.ts");
    await fs.writeFile(
      symFile,
      [
        "export class OrderService {",
        "  calculate() {",
        "    const total = items.length;",
        "    return total;",
        "  }",
        "}",
        "",
        "export function fallbackTotal() {",
        "  const total = items.length;",
        "  return total;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );

    // 1. Single-line duplicate inside method + function
    const dupSingle = await runApplyEdits({
      cwd: tmpDir,
      dryRun: true,
      edits: [
        {
          path: "dup-symbols.ts",
          hunks: [{ target: "return total;", replacement: "return total + 1;" }],
        },
      ],
    });
    assert.equal(dupSingle.isError, true);
    assert.match(dupSingle.text, /matched 2 times \(lines: 4, 10\)/);
    assert.match(
      dupSingle.text,
      /L4 \(in (?:method|function) calculate; prev: const total = items\.length;\)/,
    );
    assert.match(
      dupSingle.text,
      /L10 \(in function fallbackTotal; prev: const total = items\.length;\)/,
    );

    // 2. Multi-line duplicate uses L{s}-{e}
    const dupMulti = await runApplyEdits({
      cwd: tmpDir,
      dryRun: true,
      edits: [
        {
          path: "dup-symbols.ts",
          hunks: [
            {
              target: "const total = items.length;\n",
              replacement: "const total = items.length * 2;\n",
            },
          ],
        },
      ],
    });
    assert.equal(dupMulti.isError, true);
    assert.match(dupMulti.text, /L3 \(in (?:method|function) calculate; prev: calculate\(\) \{\)/);
    assert.match(dupMulti.text, /L9 \(in function fallbackTotal; prev: export function fallbackTotal\(\) \{\)/);

    const multiLinesFile = path.join(tmpDir, "dup-multiline.ts");
    await fs.writeFile(
      multiLinesFile,
      [
        "function first() {",
        "  const a = 1;",
        "  const b = 2;",
        "}",
        "function second() {",
        "  const a = 1;",
        "  const b = 2;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    const dupMultiSpan = await runApplyEdits({
      cwd: tmpDir,
      dryRun: true,
      edits: [
        {
          path: "dup-multiline.ts",
          hunks: [
            {
              target: "  const a = 1;\n  const b = 2;",
              replacement: "  const a = 10;\n  const b = 20;",
            },
          ],
        },
      ],
    });
    assert.equal(dupMultiSpan.isError, true);
    assert.match(dupMultiSpan.text, /L2-3 \(in function first; prev: function first\(\) \{\)/);
    assert.match(dupMultiSpan.text, /L6-7 \(in function second; prev: function second\(\) \{\)/);

    // 3. Top-level matches fall back to next/prev non-empty line, and >8 matches cap at 8 + (+N more)
    const manyFile = path.join(tmpDir, "dup-many.txt");
    const manyLines: string[] = ["TARGET_TOKEN", "after_first"];
    for (let i = 1; i <= 10; i++) {
      manyLines.push(`# section_${i}`, "", "TARGET_TOKEN");
    }
    await fs.writeFile(manyFile, manyLines.join("\n") + "\n", "utf8");

    const dupMany = await runApplyEdits({
      cwd: tmpDir,
      dryRun: true,
      edits: [
        {
          path: "dup-many.txt",
          hunks: [{ target: "TARGET_TOKEN", replacement: "REPLACED" }],
        },
      ],
    });
    assert.equal(dupMany.isError, true);
    assert.match(dupMany.text, /matched 11 times/);
    assert.match(dupMany.text, /L1 \(next: after_first\)/);
    assert.match(dupMany.text, /L5 \(prev: # section_1\)/);
    assert.match(dupMany.text, /\.\.\. \(\+3 more\)/);
  });

  it("appends Nearby lines on single-offset self-overlap errors", async () => {
    const f = path.join(tmpDir, "self-overlap-nearby.txt");
    await fs.writeFile(f, "// header\naaaaa\n// footer\n", "utf8");

    const res = await runApplyEdits({
      cwd: tmpDir,
      dryRun: true,
      edits: [
        {
          path: "self-overlap-nearby.txt",
          hunks: [{ target: "aaa", replacement: "bbb" }],
        },
      ],
    });
    assert.equal(res.isError, true);
    assert.match(res.text, /overlapping matches/i);
    assert.match(res.text, /Nearby lines \(\d+-\d+\):/);
    assert.match(res.text, /2: aaaaa/);
  });

  it("trims unchanged common prefix/suffix so shared-boundary hunks succeed while true overlaps fail with Nearby lines", async () => {
    const sharedFile = path.join(tmpDir, "shared-boundary.ts");
    await fs.writeFile(
      sharedFile,
      [
        "const line1 = 'old1';",
        "const sharedAnchor = true;",
        "const line3 = 'old3';",
        "const tail = '😀';",
      ].join("\n") + "\n",
      "utf8",
    );

    // 1. Two hunks sharing unchanged middle anchor line succeed cleanly
    const okShared = await runApplyEdits({
      cwd: tmpDir,
      diff: true,
      edits: [
        {
          path: "shared-boundary.ts",
          hunks: [
            {
              target: "const line1 = 'old1';\nconst sharedAnchor = true;\n",
              replacement: "const line1 = 'new1';\nconst sharedAnchor = true;\n",
            },
            {
              target: "const sharedAnchor = true;\nconst line3 = 'old3';\n",
              replacement: "const sharedAnchor = true;\nconst line3 = 'new3';\n",
            },
          ],
        },
      ],
    });
    assert.equal(okShared.isError, false, okShared.text);
    const afterShared = await fs.readFile(sharedFile, "utf8");
    assert.equal(
      afterShared,
      [
        "const line1 = 'new1';",
        "const sharedAnchor = true;",
        "const line3 = 'new3';",
        "const tail = '😀';",
      ].join("\n") + "\n",
    );

    // 2. No-op hunk overlapping a real hunk succeeds cleanly, and surrogate-pair emoji stays intact
    const okNoOpAndEmoji = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "shared-boundary.ts",
          hunks: [
            {
              target: "const sharedAnchor = true;\nconst line3 = 'new3';\n",
              replacement: "const sharedAnchor = true;\nconst line3 = 'new3';\n",
            },
            {
              target: "const line3 = 'new3';\nconst tail = '😀';",
              replacement: "const line3 = 'v3';\nconst tail = '😁';",
            },
          ],
        },
      ],
    });
    assert.equal(okNoOpAndEmoji.isError, false, okNoOpAndEmoji.text);
    assert.match(await fs.readFile(sharedFile, "utf8"), /const line3 = 'v3';\nconst tail = '😁';/);

    // 3. True overlap on actually modified bytes still fails AND shows Nearby lines
    const trueOverlap = await runApplyEdits({
      cwd: tmpDir,
      dryRun: true,
      edits: [
        {
          path: "shared-boundary.ts",
          hunks: [
            {
              target: "const line1 = 'new1';\nconst sharedAnchor = true;",
              replacement: "const line1 = 'A';\nconst sharedAnchor = false;",
            },
            {
              target: "const sharedAnchor = true;\nconst line3 = 'v3';",
              replacement: "const sharedAnchor = 1;\nconst line3 = 'B';",
            },
          ],
        },
      ],
    });
    assert.equal(trueOverlap.isError, true);
    assert.match(trueOverlap.text, /overlap near line 2/);
    assert.match(trueOverlap.text, /Nearby lines \(\d+-\d+\):/);
    assert.match(trueOverlap.text, /2: const sharedAnchor = true;/);

    // 4. Two hunks inserting at the exact same offset still fail as overlap with Nearby lines
    const dupInsert = await runApplyEdits({
      cwd: tmpDir,
      dryRun: true,
      edits: [
        {
          path: "shared-boundary.ts",
          hunks: [
            {
              target: "const line1 = 'new1';\nconst sharedAnchor = true;",
              replacement: "const line1 = 'new1';\nconst insertedA = 1;\nconst sharedAnchor = true;",
            },
            {
              target: "const line1 = 'new1';\nconst sharedAnchor = true;",
              replacement: "const line1 = 'new1';\nconst insertedB = 2;\nconst sharedAnchor = true;",
            },
          ],
        },
      ],
    });
    assert.equal(dupInsert.isError, true);
    assert.match(dupInsert.text, /overlap near line/);
    assert.match(dupInsert.text, /Nearby lines \(\d+-\d+\):/);
  });

  it("renders expanded copy-ready Closest match (up to 24-line span / 30-line window / 320 chars) with '!' on first diverging line", async () => {
    const longLinePayload = "x".repeat(230);
    const f = path.join(tmpDir, "closest-expanded.ts");
    const fileLines = [
      "export function longHandler() {",
      ...Array.from({ length: 18 }, (_, i) =>
        i === 8
          ? `  const wideLine = "${longLinePayload}";`
          : `  const step_${i + 1} = ${i + 1};`,
      ),
      "  return step_18;",
      "}",
    ];
    await fs.writeFile(f, fileLines.join("\n") + "\n", "utf8");

    const targetLines = [
      ...fileLines.slice(1, 11), // L2..L11 match exactly
      "  const step_11 = 999999;", // L12 diverges!
      ...fileLines.slice(12, 19), // L13..L19 match
    ];
    const res = await runApplyEdits({
      cwd: tmpDir,
      dryRun: true,
      edits: [
        {
          path: "closest-expanded.ts",
          hunks: [
            {
              target: targetLines.join("\n"),
              replacement: "  return 0;",
            },
          ],
        },
      ],
    });
    assert.equal(res.isError, true);
    assert.match(res.text, /Closest match near line 2 \(lines 1-21\):/);
    // Wide 250-char line (>160, <320) is preserved untruncated
    assert.ok(
      res.text.includes(`const wideLine = "${longLinePayload}";`),
      "Expected 250-char line to render without 160-char truncation",
    );
    // First diverging line (L12) is marked with '!'
    assert.match(res.text, /  ! 12:   const step_11 = 11;/);
    // Matching lines do not have '!'
    assert.match(res.text, /    11:   const step_10 = 10;/);
    assert.match(res.text, /    19:   const step_18 = 18;/);
  });

  it("auto-recovers safe uniform-reindent mismatches and refuses ambiguous, non-uniform, mixed, short, or replaceAll cases", async () => {
    // 1. Multi-line under-indented spaces (add delta) + blank line preserved
    const addFile = path.join(tmpDir, "reindent-add.ts");
    await fs.writeFile(
      addFile,
      [
        "export function outer() {",
        "    if (enabled) {",
        "      const a = 1;",
        "",
        "      return a;",
        "    }",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );

    const addRes = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "reindent-add.ts",
          hunks: [
            {
              target: "  if (enabled) {\n    const a = 1;\n\n    return a;\n  }",
              replacement: "  if (enabled) {\n    const a = 2;\n\n    return a * 2;\n  }",
            },
          ],
        },
      ],
    });
    assert.equal(addRes.isError, false, addRes.text);
    assert.match(addRes.text, /; auto-reindented/);
    assert.equal(
      await fs.readFile(addFile, "utf8"),
      [
        "export function outer() {",
        "    if (enabled) {",
        "      const a = 2;",
        "",
        "      return a * 2;",
        "    }",
        "}",
      ].join("\n") + "\n",
    );

    // 2. Multi-line over-indented spaces (remove delta) + single >=12 char line over-indented
    const remFile = path.join(tmpDir, "reindent-remove.ts");
    await fs.writeFile(
      remFile,
      [
        "export function calc() {",
        "  const factor = 10;",
        "  const computedValue = factor * 2;",
        "  return computedValue;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );

    const remMulti = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "reindent-remove.ts",
          hunks: [
            {
              target: "    const factor = 10;\n    const computedValue = factor * 2;",
              replacement: "    const factor = 20;\n    const computedValue = factor * 3;",
            },
          ],
        },
      ],
    });
    assert.equal(remMulti.isError, false, remMulti.text);
    assert.match(remMulti.text, /; auto-reindented/);
    assert.match(
      await fs.readFile(remFile, "utf8"),
      /  const factor = 20;\n  const computedValue = factor \* 3;/,
    );

    const remSingleLong = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "reindent-remove.ts",
          hunks: [
            {
              target: "      return computedValue;",
              replacement: "      return computedValue + 1;",
            },
          ],
        },
      ],
    });
    assert.equal(remSingleLong.isError, false, remSingleLong.text);
    assert.match(remSingleLong.text, /; auto-reindented/);
    assert.match(await fs.readFile(remFile, "utf8"), /\n  return computedValue \+ 1;\n/);

    // 3. Uniform tab delta (\t -> \t\t)
    const tabFile = path.join(tmpDir, "reindent-tabs.go");
    await fs.writeFile(
      tabFile,
      [
        "func run() {",
        "\tif ok {",
        "\t\tfmt.Println(\"a\")",
        "\t\tfmt.Println(\"b\")",
        "\t}",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    const tabRes = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "reindent-tabs.go",
          hunks: [
            {
              target: "\tfmt.Println(\"a\")\n\tfmt.Println(\"b\")",
              replacement: "\tfmt.Println(\"A\")\n\tfmt.Println(\"B\")",
            },
          ],
        },
      ],
    });
    assert.equal(tabRes.isError, false, tabRes.text);
    assert.match(tabRes.text, /; auto-reindented/);
    assert.match(await fs.readFile(tabFile, "utf8"), /\t\tfmt\.Println\("A"\)\n\t\tfmt\.Println\("B"\)/);

    // 4. Safety refusals:
    // 4a. 2+ trimmed matches (ambiguous) MUST NOT auto-reindent
    const ambigFile = path.join(tmpDir, "reindent-ambig.ts");
    const ambigContent = [
      "function a() {",
      "    const x = 1;",
      "    return x;",
      "}",
      "function b() {",
      "    const x = 1;",
      "    return x;",
      "}",
    ].join("\n") + "\n";
    await fs.writeFile(ambigFile, ambigContent, "utf8");
    const ambigRes = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "reindent-ambig.ts",
          hunks: [
            {
              target: "  const x = 1;\n  return x;",
              replacement: "  const x = 2;\n  return x;",
            },
          ],
        },
      ],
    });
    assert.equal(ambigRes.isError, true);
    assert.equal(await fs.readFile(ambigFile, "utf8"), ambigContent);

    // 4b. Explicit line window disambiguates the ambiguous file safely
    const windowedRes = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "reindent-ambig.ts",
          hunks: [
            {
              startLine: 5,
              endLine: 8,
              target: "  const x = 1;\n  return x;",
              replacement: "  const x = 2;\n  return x;",
            },
          ],
        },
      ],
    });
    assert.equal(windowedRes.isError, false, windowedRes.text);
    assert.match(windowedRes.text, /; auto-reindented/);
    const afterWindowed = await fs.readFile(ambigFile, "utf8");
    assert.match(afterWindowed, /function a\(\) \{\n    const x = 1;/);
    assert.match(afterWindowed, /function b\(\) \{\n    const x = 2;/);

    // 4c. Varying indentation deltas per line MUST NOT auto-reindent
    const nonUniformFile = path.join(tmpDir, "reindent-nonuniform.ts");
    const nonUniformContent = "    if (ok) {\n        return 1;\n    }\n";
    await fs.writeFile(nonUniformFile, nonUniformContent, "utf8");
    const nonUniformRes = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "reindent-nonuniform.ts",
          hunks: [
            {
              target: "  if (ok) {\n    return 1;\n  }", // delta +2, +4, +2 (varies!)
              replacement: "  if (ok) {\n    return 2;\n  }",
            },
          ],
        },
      ],
    });
    assert.equal(nonUniformRes.isError, true);
    assert.equal(await fs.readFile(nonUniformFile, "utf8"), nonUniformContent);

    // 4d. Short single line (<12 trimmed chars) MUST NOT auto-reindent
    const shortLineFile = path.join(tmpDir, "reindent-short.ts");
    const shortContent = "  return 1;\n";
    await fs.writeFile(shortLineFile, shortContent, "utf8");
    const shortRes = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "reindent-short.ts",
          hunks: [{ target: "    return 1;", replacement: "    return 2;" }],
        },
      ],
    });
    assert.equal(shortRes.isError, true);
    assert.equal(await fs.readFile(shortLineFile, "utf8"), shortContent);

    // 4e. replaceAll: true MUST NOT auto-reindent
    const replaceAllRes = await runApplyEdits({
      cwd: tmpDir,
      edits: [
        {
          path: "reindent-add.ts",
          hunks: [
            {
              replaceAll: true,
              target: "  if (enabled) {\n    const a = 2;\n\n    return a * 2;\n  }",
              replacement: "  if (enabled) {\n    return 0;\n  }",
            },
          ],
        },
      ],
    });
    assert.equal(replaceAllRes.isError, true);
  });

  it("emits compact churn-hint at 3+ unverified edits, suppresses in dryRun, and resets on passing verify", async () => {
    const f = path.join(tmpDir, "churn.ts");
    await fs.writeFile(f, "export const v = 0;\n", "utf8");
    const nodeBin = JSON.stringify(process.execPath);

    // 1. Dry runs never emit or increment churn count
    for (let i = 0; i < 4; i++) {
      const dry = await runApplyEdits({
        cwd: tmpDir,
        dryRun: true,
        edits: [{ path: "churn.ts", hunks: [{ target: "v = 0", replacement: "v = 99" }] }],
      });
      assert.equal(dry.isError, false);
      assert.doesNotMatch(dry.text, /churn-hint/);
    }

    // 2. No-op edits do not increment churn count
    for (let i = 0; i < 3; i++) {
      const noop = await runApplyEdits({
        cwd: tmpDir,
        edits: [{ path: "churn.ts", hunks: [{ target: "v = 0", replacement: "v = 0" }] }],
      });
      assert.equal(noop.isError, false);
      assert.doesNotMatch(noop.text, /churn-hint/);
    }

    // 3. Edits 1 and 2 without verify -> no churn hint
    const e1 = await runApplyEdits({
      cwd: tmpDir,
      edits: [{ path: "churn.ts", hunks: [{ target: "v = 0", replacement: "v = 1" }] }],
    });
    assert.equal(e1.isError, false);
    assert.doesNotMatch(e1.text, /churn-hint/);

    const e2 = await runApplyEdits({
      cwd: tmpDir,
      edits: [{ path: "churn.ts", hunks: [{ target: "v = 1", replacement: "v = 2" }] }],
    });
    assert.equal(e2.isError, false);
    assert.doesNotMatch(e2.text, /churn-hint/);

    // 4. Edit 3 without verify -> churn hint fires!
    const e3 = await runApplyEdits({
      cwd: tmpDir,
      edits: [{ path: "churn.ts", hunks: [{ target: "v = 2", replacement: "v = 3" }] }],
    });
    assert.equal(e3.isError, false);
    assert.match(
      e3.text,
      /\[churn-hint: churn\.ts edited 3x without passing verify — pause & verify direction\]/,
    );

    // 5. Dry run at count >= 3 still suppresses churn hint
    const dryAt3 = await runApplyEdits({
      cwd: tmpDir,
      dryRun: true,
      edits: [{ path: "churn.ts", hunks: [{ target: "v = 3", replacement: "v = 4" }] }],
    });
    assert.equal(dryAt3.isError, false);
    assert.doesNotMatch(dryAt3.text, /churn-hint/);

    // 6. Edit 4 with FAILING verify -> still emits churn-hint (4x)
    const e4Fail = await runApplyEdits({
      cwd: tmpDir,
      edits: [{ path: "churn.ts", hunks: [{ target: "v = 3", replacement: "v = 4" }] }],
      verify: `${nodeBin} -e "process.exit(1)"`,
    });
    assert.equal(e4Fail.isError, false);
    assert.match(e4Fail.text, /Verify \[FAIL/);
    assert.match(
      e4Fail.text,
      /\[churn-hint: churn\.ts edited 4x without passing verify — pause & verify direction\]/,
    );

    // 7. Edit 5 with PASSING verify -> resets count, no churn hint
    const e5Pass = await runApplyEdits({
      cwd: tmpDir,
      edits: [{ path: "churn.ts", hunks: [{ target: "v = 4", replacement: "v = 5" }] }],
      verify: `${nodeBin} -e "console.log('ok')"`,
    });
    assert.equal(e5Pass.isError, false);
    assert.match(e5Pass.text, /Verify \[PASS/);
    assert.doesNotMatch(e5Pass.text, /churn-hint/);

    // 8. Next edit after reset (count = 1) -> no churn hint
    const e6AfterReset = await runApplyEdits({
      cwd: tmpDir,
      edits: [{ path: "churn.ts", hunks: [{ target: "v = 5", replacement: "v = 6" }] }],
    });
    assert.equal(e6AfterReset.isError, false);
    assert.doesNotMatch(e6AfterReset.text, /churn-hint/);
  });
});
