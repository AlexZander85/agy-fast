import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { buildWorkspaceSnapshot, getTopHubsSummary } from "../src/utils/snapshot.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.AGY_FAST_SNAPSHOT_HUBS;
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("passive def-first bubbling in batch_search", () => {
  it("bubbles definition above caller in 2-file text search while preserving order for contextLines>0 and regex", async () => {
    const dir = makeTempDir("agy-passive-def-");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src/a-caller.ts"),
      "import { computeScore } from './z-core.js';\nconst x = computeScore(1);\nconsole.log(x);\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "src/z-core.ts"),
      "// core helper\nexport function computeScore(n: number) {\n  return n * 2;\n}\n",
      "utf8",
    );

    const resText = await runBatchSearch({
      cwd: dir,
      queries: [{ type: "text", pattern: "computeScore" }],
    });
    assert.equal(resText.isError, false);
    assert.ok(
      resText.text.indexOf("src/z-core.ts") < resText.text.indexOf("src/a-caller.ts"),
      `Expected definition file before caller in text search:\n${resText.text}`,
    );

    const resCtx = await runBatchSearch({
      cwd: dir,
      queries: [{ type: "text", pattern: "computeScore", contextLines: 1 }],
    });
    assert.equal(resCtx.isError, false);
    assert.ok(
      resCtx.text.indexOf("src/a-caller.ts") < resCtx.text.indexOf("src/z-core.ts"),
      `Expected contextLines>0 to preserve alphabetical file order:\n${resCtx.text}`,
    );
    assert.match(resCtx.text, /\/\/ core helper/);

    const resRegex = await runBatchSearch({
      cwd: dir,
      queries: [{ type: "regex", pattern: "\\bcomputeScore\\b" }],
    });
    assert.equal(resRegex.isError, false);
    assert.ok(
      resRegex.text.indexOf("src/a-caller.ts") < resRegex.text.indexOf("src/z-core.ts"),
      `Expected regex query to preserve alphabetical file order:\n${resRegex.text}`,
    );
  });

  it("bubbles definition line above earlier usage within a single file", async () => {
    const dir = makeTempDir("agy-passive-single-");
    fs.writeFileSync(
      path.join(dir, "single.ts"),
      [
        "const r = helperCalc(1);",
        "const r2 = helperCalc(2);",
        "export function helperCalc(x: number) { return x + 1; }",
      ].join("\n"),
      "utf8",
    );

    const res = await runBatchSearch({
      cwd: dir,
      queries: [{ type: "text", pattern: "helperCalc" }],
    });
    assert.equal(res.isError, false);
    const defIdx = res.text.indexOf("export function helperCalc");
    const callIdx = res.text.indexOf("const r = helperCalc");
    assert.ok(defIdx !== -1 && callIdx !== -1 && defIdx < callIdx, `Expected def line first:\n${res.text}`);
  });
});

describe("passive Hubs line in SessionStart snapshot", () => {
  it("emits bounded Hubs: line ranked by PageRank before Layout/Git and stays <= 1500B", async () => {
    const dir = makeTempDir("agy-passive-hubs-");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "hubs-demo" }), "utf8");
    fs.writeFileSync(path.join(dir, "src/core.ts"), "export const CORE = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "src/util.ts"), "import { CORE } from './core.js';\nexport const U = CORE;\n", "utf8");
    fs.writeFileSync(path.join(dir, "src/a.ts"), "import { CORE } from './core.js';\nimport { U } from './util.js';\nexport const A = CORE + U;\n", "utf8");
    fs.writeFileSync(path.join(dir, "src/b.ts"), "import { CORE } from './core.js';\nexport const B = CORE;\n", "utf8");

    const hubs = await getTopHubsSummary(dir, false, performance.now() + 250);
    assert.ok(hubs, "Expected non-null Hubs summary");
    assert.match(hubs, /^Hubs: src\/core\.ts/);
    assert.ok(Buffer.byteLength(hubs, "utf8") <= 140);

    const snap = await buildWorkspaceSnapshot(dir, { omitGit: true, maxBytes: 1500 });
    assert.ok(snap);
    assert.ok(Buffer.byteLength(snap, "utf8") <= 1500);
    const hubsIdx = snap.indexOf("Hubs: ");
    const layoutIdx = snap.indexOf("Layout (");
    assert.ok(hubsIdx !== -1 && layoutIdx !== -1 && hubsIdx < layoutIdx, `Expected Hubs before Layout:\n${snap}`);

    // Opt-out via AGY_FAST_SNAPSHOT_HUBS=0
    const disabled = await getTopHubsSummary(dir, false, performance.now() + 250, {
      ...process.env,
      AGY_FAST_SNAPSHOT_HUBS: "0",
    });
    assert.equal(disabled, null);

    // Home root skipped
    assert.equal(await getTopHubsSummary(dir, true, performance.now() + 250), null);
  });

  it("omits Hubs when workspace has fewer than 3 files or 2 edges", async () => {
    const dir = makeTempDir("agy-passive-small-");
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "b.ts"), "import { a } from './a.js';\nexport const b = a;\n", "utf8");
    assert.equal(await getTopHubsSummary(dir, false, performance.now() + 250), null);
  });
});
