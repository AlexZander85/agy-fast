import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import {
  MAX_EDIT_IMPACT_FOOTER_CHARS,
  computeCompactEditImpact,
} from "../src/utils/edit-impact.js";
import { invalidateModuleGraphCaches } from "../src/utils/module-graph.js";

describe("apply_edits compact [EDIT IMPACT] footer", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-edit-impact-"));
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("emits [EDIT IMPACT] with direct callers and related tests after editing an imported module", async () => {
    invalidateModuleGraphCaches();
    const repo = path.join(tmpDir, "basic-repo");
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.mkdir(path.join(repo, "test"), { recursive: true });

    await fs.writeFile(
      path.join(repo, "src", "mod.ts"),
      "export function greet(name: string) {\n  return `hi ${name}`;\n}\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, "src", "consumer.ts"),
      'import { greet } from "./mod.js";\nexport const msg = greet("world");\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, "test", "mod.test.ts"),
      'import { greet } from "../src/mod.js";\nconsole.log(greet("test"));\n',
      "utf8",
    );

    const res = await runApplyEdits({
      cwd: repo,
      edits: [
        {
          path: "src/mod.ts",
          hunks: [{ target: "return `hi ${name}`;", replacement: "return `hello ${name}`;" }],
        },
      ],
    });

    assert.equal(res.isError, false);
    const impactLine = res.text.split("\n").find((l) => l.startsWith("[EDIT IMPACT]"));
    assert.ok(impactLine, `Expected [EDIT IMPACT] footer in:\n${res.text}`);
    assert.match(impactLine, /callers:.*src\/consumer\.ts/);
    assert.match(impactLine, /tests:.*test\/mod\.test\.ts/);
    assert.ok(
      impactLine.length <= MAX_EDIT_IMPACT_FOOTER_CHARS,
      `Expected <= ${MAX_EDIT_IMPACT_FOOTER_CHARS} chars, got ${impactLine.length}`,
    );

    // Overwriting an existing imported module via create + overwrite: true also emits [EDIT IMPACT]
    const overwriteRes = await runApplyEdits({
      cwd: repo,
      edits: [
        {
          path: "src/mod.ts",
          create: "export function greet(name: string) {\n  return `hey ${name}`;\n}\n",
          overwrite: true,
        },
      ],
    });
    assert.equal(overwriteRes.isError, false);
    assert.match(overwriteRes.text, /\[EDIT IMPACT\] callers: src\/consumer\.ts · tests: test\/mod\.test\.ts/);

    // Editing both mod.ts and consumer.ts together excludes consumer.ts from callers
    const batchRes = await runApplyEdits({
      cwd: repo,
      edits: [
        {
          path: "src/mod.ts",
          hunks: [{ target: "hey ${name}", replacement: "yo ${name}" }],
        },
        {
          path: "src/consumer.ts",
          hunks: [{ target: 'greet("world")', replacement: 'greet("all")' }],
        },
      ],
    });
    assert.equal(batchRes.isError, false);
    const batchImpactLine = batchRes.text.split("\n").find((l) => l.startsWith("[EDIT IMPACT]"));
    assert.ok(batchImpactLine, `Expected [EDIT IMPACT] footer in:\n${batchRes.text}`);
    assert.doesNotMatch(batchImpactLine, /callers:/);
    assert.match(batchImpactLine, /tests: test\/mod\.test\.ts/);
  });

  it("does not emit [EDIT IMPACT] on dryRun: true", async () => {
    invalidateModuleGraphCaches();
    const repo = path.join(tmpDir, "dryrun-repo");
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.mkdir(path.join(repo, "test"), { recursive: true });

    await fs.writeFile(path.join(repo, "src", "mod.ts"), "export const v = 1;\n", "utf8");
    await fs.writeFile(
      path.join(repo, "src", "consumer.ts"),
      'import { v } from "./mod.js";\nexport const n = v + 1;\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, "test", "mod.test.ts"),
      'import { v } from "../src/mod.js";\nconsole.log(v);\n',
      "utf8",
    );

    const dry = await runApplyEdits({
      cwd: repo,
      dryRun: true,
      edits: [{ path: "src/mod.ts", hunks: [{ target: "v = 1", replacement: "v = 2" }] }],
    });

    assert.equal(dry.isError, false);
    assert.doesNotMatch(dry.text, /\[EDIT IMPACT\]/);
  });

  it("does not emit [EDIT IMPACT] for standalone .md, test files, brand-new creates, or isolated code files", async () => {
    invalidateModuleGraphCaches();
    const repo = path.join(tmpDir, "silent-repo");
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.mkdir(path.join(repo, "test"), { recursive: true });

    await fs.writeFile(path.join(repo, "README.md"), "# Docs\nv1\n", "utf8");
    await fs.writeFile(path.join(repo, "src", "isolated.ts"), "export const x = 1;\n", "utf8");
    await fs.writeFile(
      path.join(repo, "test", "unrelated.spec.ts"),
      "export const check = true;\n",
      "utf8",
    );

    const mdRes = await runApplyEdits({
      cwd: repo,
      edits: [{ path: "README.md", hunks: [{ target: "v1", replacement: "v2" }] }],
    });
    assert.equal(mdRes.isError, false);
    assert.doesNotMatch(mdRes.text, /\[EDIT IMPACT\]/);

    const isolatedRes = await runApplyEdits({
      cwd: repo,
      edits: [{ path: "src/isolated.ts", hunks: [{ target: "x = 1", replacement: "x = 2" }] }],
    });
    assert.equal(isolatedRes.isError, false);
    assert.doesNotMatch(isolatedRes.text, /\[EDIT IMPACT\]/);

    const testEditRes = await runApplyEdits({
      cwd: repo,
      edits: [
        {
          path: "test/unrelated.spec.ts",
          hunks: [{ target: "check = true", replacement: "check = false" }],
        },
      ],
    });
    assert.equal(testEditRes.isError, false);
    assert.doesNotMatch(testEditRes.text, /\[EDIT IMPACT\]/);

    const createRes = await runApplyEdits({
      cwd: repo,
      edits: [{ path: "src/brand-new.ts", create: "export const fresh = 1;\n" }],
    });
    assert.equal(createRes.isError, false);
    assert.doesNotMatch(createRes.text, /\[EDIT IMPACT\]/);
  });

  it("suppresses [EDIT IMPACT] when AGY_FAST_EDIT_IMPACT=0", async () => {
    invalidateModuleGraphCaches();
    const repo = path.join(tmpDir, "env-disabled-repo");
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.mkdir(path.join(repo, "test"), { recursive: true });

    await fs.writeFile(path.join(repo, "src", "mod.ts"), "export const k = 1;\n", "utf8");
    await fs.writeFile(
      path.join(repo, "src", "consumer.ts"),
      'import { k } from "./mod.js";\nexport const k2 = k * 2;\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, "test", "mod.test.ts"),
      'import { k } from "../src/mod.js";\nconsole.log(k);\n',
      "utf8",
    );

    const prev = process.env.AGY_FAST_EDIT_IMPACT;
    process.env.AGY_FAST_EDIT_IMPACT = "0";
    try {
      const res = await runApplyEdits({
        cwd: repo,
        edits: [{ path: "src/mod.ts", hunks: [{ target: "k = 1", replacement: "k = 2" }] }],
      });
      assert.equal(res.isError, false);
      assert.doesNotMatch(res.text, /\[EDIT IMPACT\]/);
    } finally {
      if (prev === undefined) delete process.env.AGY_FAST_EDIT_IMPACT;
      else process.env.AGY_FAST_EDIT_IMPACT = prev;
    }
  });

  it("caps overflow with (+N) and keeps the 1-line footer strictly <= 220 chars when many callers exist", async () => {
    invalidateModuleGraphCaches();
    const repo = path.join(tmpDir, "many-callers-repo");
    const longDir = path.join(repo, "src", "features", "deep-module-area", "consumers");
    await fs.mkdir(longDir, { recursive: true });
    await fs.mkdir(path.join(repo, "test"), { recursive: true });

    await fs.writeFile(path.join(repo, "src", "core.ts"), "export const CORE = 1;\n", "utf8");
    for (let i = 1; i <= 12; i++) {
      const num = String(i).padStart(2, "0");
      await fs.writeFile(
        path.join(longDir, `consumer-service-handler-${num}.ts`),
        'import { CORE } from "../../../core.js";\nexport const v = CORE;\n',
        "utf8",
      );
    }
    for (let i = 1; i <= 5; i++) {
      await fs.writeFile(
        path.join(repo, "test", `core-suite-${i}.test.ts`),
        'import { CORE } from "../src/core.js";\nconsole.log(CORE);\n',
        "utf8",
      );
    }

    const res = await runApplyEdits({
      cwd: repo,
      edits: [{ path: "src/core.ts", hunks: [{ target: "CORE = 1", replacement: "CORE = 2" }] }],
    });
    assert.equal(res.isError, false);

    const impactLine = res.text.split("\n").find((l) => l.startsWith("[EDIT IMPACT]"));
    assert.ok(impactLine, `Expected [EDIT IMPACT] footer in:\n${res.text}`);
    assert.match(impactLine, /\(\+\d+\)/);
    assert.match(impactLine, /callers:/);
    assert.match(impactLine, /tests:/);
    assert.ok(
      impactLine.length <= MAX_EDIT_IMPACT_FOOTER_CHARS,
      `Expected footer <= ${MAX_EDIT_IMPACT_FOOTER_CHARS} chars, got ${impactLine.length}: ${impactLine}`,
    );

    // Also test explicit maxCallers / maxTests via computeCompactEditImpact
    const capped = await computeCompactEditImpact(repo, ["src/core.ts"], {
      maxCallers: 2,
      maxTests: 1,
    });
    assert.ok(capped);
    assert.match(capped, /\(\+10\)/);
    assert.match(capped, /\(\+4\)/);
    assert.ok(capped.length <= MAX_EDIT_IMPACT_FOOTER_CHARS);
  });
});
