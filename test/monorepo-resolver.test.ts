import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import {
  getOrBuildWorkspaceImportGraph,
  getWorkspaceModuleResolver,
  invalidateModuleGraphCaches,
  MAX_COCHANGE_FILES_PER_COMMIT,
  resolveModuleSpecifier,
} from "../src/utils/module-graph.js";
import { findGitCoChanges, findLocalImports } from "../src/utils/smart-search.js";

describe("monorepo nearest-config resolver, NodeNext rewrites, Python ancestor roots, and co-change filter", () => {
  it("resolves nearest package tsconfig.json / jsconfig.json (with JSONC comments, trailing commas, and extends) and falls back to root", async () => {
    invalidateModuleGraphCaches();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-c2-mono-cfg-"));
    try {
      await fs.mkdir(path.join(root, "packages", "a", "src", "nested"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "b", "lib"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "b", "src"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "c", "src"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "shared", "src"), { recursive: true });
      await fs.mkdir(path.join(root, "root-shared"), { recursive: true });

      // Root tsconfig.json (fallback alias @root/*)
      await fs.writeFile(
        path.join(root, "tsconfig.json"),
        `{
          // Root fallback config
          "compilerOptions": {
            "paths": {
              "@root/*": ["./root-shared/*"],
            },
          },
        }\n`,
        "utf8",
      );

      // Shared base tsconfig extended by packages/a
      await fs.writeFile(
        path.join(root, "tsconfig.base.json"),
        `{
          /* Shared base config with JSONC comments & trailing commas */
          "compilerOptions": {
            "paths": {
              "@shared/*": ["./packages/shared/src/*"], // inline comment
            },
          },
        }\n`,
        "utf8",
      );

      // packages/a/tsconfig.json: @/* -> ./src/*, plus extends ../../tsconfig.base.json
      await fs.writeFile(
        path.join(root, "packages", "a", "tsconfig.json"),
        `{
          // Package A local alias config
          "extends": "../../tsconfig.base.json",
          "compilerOptions": {
            "baseUrl": ".",
            /* Block comment before paths */
            "paths": {
              "@/*": ["./src/*"],
              "~exact": ["./src/foo.ts"],
            },
          },
        }\n`,
        "utf8",
      );

      // packages/b/tsconfig.json: @/* -> ./lib/* (different target from package A!)
      await fs.writeFile(
        path.join(root, "packages", "b", "tsconfig.json"),
        `{
          // Package B maps @/* to ./lib/*
          "compilerOptions": {
            "paths": {
              "@/*": ["./lib/*"],
            },
          },
        }\n`,
        "utf8",
      );

      // packages/c/jsconfig.json: ~/utils/* -> ./src/*
      await fs.writeFile(
        path.join(root, "packages", "c", "jsconfig.json"),
        `{
          "compilerOptions": {
            "paths": {
              "~/utils/*": ["./src/*"],
            },
          },
        }\n`,
        "utf8",
      );

      await fs.writeFile(
        path.join(root, "packages", "a", "src", "foo.ts"),
        "export const fromA = 'A';\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "a", "src", "nested", "consumer.ts"),
        [
          'import { fromA } from "@/foo";',
          'import { sharedVal } from "@shared/util";',
          'import { rootVal } from "@root/common";',
          "export const outA = fromA + sharedVal + rootVal;",
        ].join("\n") + "\n",
        "utf8",
      );

      await fs.writeFile(
        path.join(root, "packages", "b", "lib", "foo.ts"),
        "export const fromB = 'B';\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "b", "src", "consumer.ts"),
        'import { fromB } from "@/foo";\nexport const outB = fromB;\n',
        "utf8",
      );

      await fs.writeFile(
        path.join(root, "packages", "c", "src", "fmt.js"),
        "export const fmt = (v) => String(v);\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "c", "src", "main.js"),
        'import { fmt } from "~/utils/fmt";\nexport const m = fmt(1);\n',
        "utf8",
      );

      await fs.writeFile(
        path.join(root, "packages", "shared", "src", "util.ts"),
        "export const sharedVal = 'S';\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "root-shared", "common.ts"),
        "export const rootVal = 'R';\n",
        "utf8",
      );

      const resolver = await getWorkspaceModuleResolver(root);

      // Direct resolver checks: each package resolves @/foo to its OWN nearest tsconfig.json
      const resolvedA = await resolveModuleSpecifier(
        "@/foo",
        path.join(root, "packages", "a", "src", "nested"),
        resolver,
      );
      const resolvedB = await resolveModuleSpecifier(
        "@/foo",
        path.join(root, "packages", "b", "src"),
        resolver,
      );
      const resolvedExtends = await resolveModuleSpecifier(
        "@shared/util",
        path.join(root, "packages", "a", "src", "nested"),
        resolver,
      );
      const resolvedRootFallback = await resolveModuleSpecifier(
        "@root/common",
        path.join(root, "packages", "a", "src", "nested"),
        resolver,
      );
      const resolvedJsConfig = await resolveModuleSpecifier(
        "~/utils/fmt",
        path.join(root, "packages", "c", "src"),
        resolver,
      );
      const resolvedExact = await resolveModuleSpecifier(
        "~exact",
        path.join(root, "packages", "a", "src", "nested"),
        resolver,
      );

      assert.equal(resolvedA, path.join(root, "packages", "a", "src", "foo.ts"));
      assert.equal(resolvedB, path.join(root, "packages", "b", "lib", "foo.ts"));
      assert.equal(resolvedExtends, path.join(root, "packages", "shared", "src", "util.ts"));
      assert.equal(resolvedRootFallback, path.join(root, "root-shared", "common.ts"));
      assert.equal(resolvedJsConfig, path.join(root, "packages", "c", "src", "fmt.js"));
      assert.equal(resolvedExact, path.join(root, "packages", "a", "src", "foo.ts"));

      // Directory config cache hit: resolving again reuses cached promise for packages/a
      const cachedCountBefore = resolver.dirConfigCache.size;
      const resolvedA2 = await resolveModuleSpecifier(
        "@/foo",
        path.join(root, "packages", "a", "src", "nested"),
        resolver,
      );
      assert.equal(resolvedA2, resolvedA);
      assert.equal(resolver.dirConfigCache.size, cachedCountBefore);

      // End-to-end `related`: packages/a/src/foo.ts is imported ONLY by packages/a consumer (not packages/b!)
      const res = await runBatchSearch(
        {
          cwd: root,
          queries: [
            { type: "related", pattern: "packages/a/src/foo.ts" },
            { type: "related", pattern: "packages/b/lib/foo.ts" },
            { type: "related", pattern: "packages/a/src/nested/consumer.ts" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(res.isError, false);
      const [qFooA, qFooB, qConsumerA] = res.text.split("\n\n");

      assert.match(qFooA!, /packages\/a\/src\/nested\/consumer\.ts/);
      assert.doesNotMatch(qFooA!, /packages\/b\/src\/consumer\.ts/);

      assert.match(qFooB!, /packages\/b\/src\/consumer\.ts/);
      assert.doesNotMatch(qFooB!, /packages\/a\/src\/nested\/consumer\.ts/);

      assert.match(qConsumerA!, /packages\/a\/src\/foo\.ts/);
      assert.match(qConsumerA!, /packages\/shared\/src\/util\.ts/);
      assert.match(qConsumerA!, /root-shared\/common\.ts/);

      // Bounded local extends depth <= 5 and containment within cwd
      await fs.mkdir(path.join(root, "packages", "deep", "src"), { recursive: true });
      for (let i = 0; i <= 7; i++) {
        const fileName = i === 0 ? "tsconfig.json" : `ext-${i}.json`;
        const nextExt = i < 7 ? `./ext-${i + 1}.json` : undefined;
        await fs.writeFile(
          path.join(root, "packages", "deep", fileName),
          JSON.stringify({
            ...(nextExt ? { extends: nextExt } : {}),
            compilerOptions: { paths: { [`@d${i}/*`]: ["./src/*"] } },
          }),
          "utf8",
        );
      }
      await fs.writeFile(path.join(root, "packages", "deep", "src", "x.ts"), "export const x = 1;\n", "utf8");
      invalidateModuleGraphCaches();
      const deepResolver = await getWorkspaceModuleResolver(root);
      assert.equal(
        await resolveModuleSpecifier("@d5/x", path.join(root, "packages", "deep", "src"), deepResolver),
        path.join(root, "packages", "deep", "src", "x.ts"),
      );
      assert.equal(
        await resolveModuleSpecifier("@d6/x", path.join(root, "packages", "deep", "src"), deepResolver),
        null,
      );
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rewrites ESM NodeNext .js/.jsx/.mjs/.cjs specifiers to .ts/.tsx/.mts/.cts and directory indexes", async () => {
    invalidateModuleGraphCaches();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-c2-nodenext-"));
    try {
      await fs.mkdir(path.join(root, "src", "dirmod"), { recursive: true });

      await fs.writeFile(path.join(root, "src", "alpha.ts"), "export const a = 1;\n", "utf8");
      await fs.writeFile(path.join(root, "src", "widget.tsx"), "export const W = () => null;\n", "utf8");
      await fs.writeFile(path.join(root, "src", "esm_mod.mts"), "export const m = 2;\n", "utf8");
      await fs.writeFile(path.join(root, "src", "cjs_mod.cts"), "export const c = 3;\n", "utf8");
      await fs.writeFile(path.join(root, "src", "dirmod", "index.ts"), "export const d = 4;\n", "utf8");
      await fs.writeFile(
        path.join(root, "src", "entry.ts"),
        [
          'import { a } from "./alpha.js";',
          'import { W } from "./widget.jsx";',
          'import { m } from "./esm_mod.mjs";',
          'import { c } from "./cjs_mod.cjs";',
          'import { d } from "./dirmod.js";',
          "export const all = [a, W, m, c, d];",
        ].join("\n") + "\n",
        "utf8",
      );

      const resolver = await getWorkspaceModuleResolver(root);
      const fromDir = path.join(root, "src");

      assert.equal(await resolveModuleSpecifier("./alpha.js", fromDir, resolver), path.join(root, "src", "alpha.ts"));
      assert.equal(await resolveModuleSpecifier("./widget.jsx", fromDir, resolver), path.join(root, "src", "widget.tsx"));
      assert.equal(await resolveModuleSpecifier("./esm_mod.mjs", fromDir, resolver), path.join(root, "src", "esm_mod.mts"));
      assert.equal(await resolveModuleSpecifier("./cjs_mod.cjs", fromDir, resolver), path.join(root, "src", "cjs_mod.cts"));
      assert.equal(
        await resolveModuleSpecifier("./dirmod.js", fromDir, resolver),
        path.join(root, "src", "dirmod", "index.ts"),
      );

      const localImports = await findLocalImports(path.join(root, "src", "entry.ts"), root, resolver);
      assert.deepEqual(localImports, [
        "src/alpha.ts",
        "src/cjs_mod.cts",
        "src/dirmod/index.ts",
        "src/esm_mod.mts",
        "src/widget.tsx",
      ]);

      // Reverse importer check via `related` for .mts and .cts targets imported as .mjs / .cjs
      const res = await runBatchSearch(
        {
          cwd: root,
          queries: [
            { type: "related", pattern: "src/esm_mod.mts" },
            { type: "related", pattern: "src/cjs_mod.cts" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(res.isError, false);
      const [qMts, qCts] = res.text.split("\n\n");
      assert.match(qMts!, /Imported by:\n  src\/entry\.ts/);
      assert.match(qCts!, /Imported by:\n  src\/entry\.ts/);
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Python absolute imports against nearest src/, pyproject.toml, setup.py, and repo root", async () => {
    invalidateModuleGraphCaches();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-c2-py-roots-"));
    try {
      await fs.mkdir(path.join(root, "packages", "svc-a", "src", "pkg"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "svc-a", "tests"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "svc-b", "src", "pkg"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "flat-svc", "flatpkg"), { recursive: true });

      // svc-a uses pyproject.toml + src/ layout
      await fs.writeFile(
        path.join(root, "packages", "svc-a", "pyproject.toml"),
        '[project]\nname = "svc-a"\n',
        "utf8",
      );
      await fs.writeFile(path.join(root, "packages", "svc-a", "src", "pkg", "__init__.py"), "", "utf8");
      await fs.writeFile(
        path.join(root, "packages", "svc-a", "src", "pkg", "sub.py"),
        "def compute(x):\n    return x + 1\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "svc-a", "src", "pkg", "mod.py"),
        "from pkg.sub import compute\n\ndef run():\n    return compute(41)\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "svc-a", "tests", "test_mod.py"),
        "from pkg.sub import compute\n\ndef test_compute():\n    assert compute(1) == 2\n",
        "utf8",
      );

      // Sibling svc-b also has src/pkg/sub.py (must resolve within svc-b, not leak into svc-a)
      await fs.writeFile(path.join(root, "packages", "svc-b", "src", "pkg", "sub.py"), "def compute(x):\n    return x * 2\n", "utf8");
      await fs.writeFile(
        path.join(root, "packages", "svc-b", "src", "pkg", "caller_b.py"),
        "from pkg.sub import compute\n",
        "utf8",
      );

      // flat-svc uses setup.py without src/
      await fs.writeFile(path.join(root, "packages", "flat-svc", "setup.py"), "from setuptools import setup\nsetup()\n", "utf8");
      await fs.writeFile(path.join(root, "packages", "flat-svc", "flatpkg", "helper.py"), "VAL = 7\n", "utf8");
      await fs.writeFile(
        path.join(root, "packages", "flat-svc", "flatpkg", "main.py"),
        "import flatpkg.helper as h\nprint(h.VAL)\n",
        "utf8",
      );

      const resolver = await getWorkspaceModuleResolver(root);

      // Outgoing imports from svc-a/src/pkg/mod.py and svc-a/tests/test_mod.py
      const modImports = await findLocalImports(
        path.join(root, "packages", "svc-a", "src", "pkg", "mod.py"),
        root,
        resolver,
      );
      assert.deepEqual(modImports, ["packages/svc-a/src/pkg/sub.py"]);

      const testImports = await findLocalImports(
        path.join(root, "packages", "svc-a", "tests", "test_mod.py"),
        root,
        resolver,
      );
      assert.deepEqual(testImports, ["packages/svc-a/src/pkg/sub.py"]);

      // Outgoing imports from setup.py flat package
      const flatImports = await findLocalImports(
        path.join(root, "packages", "flat-svc", "flatpkg", "main.py"),
        root,
        resolver,
      );
      assert.deepEqual(flatImports, ["packages/flat-svc/flatpkg/helper.py"]);

      // Workspace import graph builds directed edges for Python ancestor roots
      const graph = await getOrBuildWorkspaceImportGraph(root, root);
      assert.deepEqual(
        graph.outEdges.get("packages/svc-a/src/pkg/mod.py"),
        ["packages/svc-a/src/pkg/sub.py"],
      );
      assert.deepEqual(
        graph.outEdges.get("packages/svc-b/src/pkg/caller_b.py"),
        ["packages/svc-b/src/pkg/sub.py"],
      );

      // `related` on svc-a/src/pkg/sub.py finds svc-a importers and excludes sibling svc-b
      const res = await runBatchSearch(
        {
          cwd: root,
          queries: [
            { type: "related", pattern: "packages/svc-a/src/pkg/mod.py" },
            { type: "related", pattern: "packages/svc-a/src/pkg/sub.py" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(res.isError, false);
      const [qMod, qSub] = res.text.split("\n\n");
      assert.match(qMod!, /Imports:\n  packages\/svc-a\/src\/pkg\/sub\.py/);
      assert.match(qSub!, /packages\/svc-a\/src\/pkg\/mod\.py/);
      assert.match(qSub!, /packages\/svc-a\/tests\/test_mod\.py/);
      assert.doesNotMatch(qSub!, /packages\/svc-b\/src\/pkg\/caller_b\.py/);
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("filters bulk commits touching > MAX_COCHANGE_FILES_PER_COMMIT files from git co-change scores", async () => {
    assert.equal(MAX_COCHANGE_FILES_PER_COMMIT, 20);
    invalidateModuleGraphCaches();
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-c2-cochange-"));
    try {
      await fs.mkdir(path.join(repo, "src"), { recursive: true });
      await fs.writeFile(path.join(repo, "src", "target.ts"), "export const t = 1;\n", "utf8");
      await fs.writeFile(path.join(repo, "src", "peer.ts"), "export const p = 1;\n", "utf8");
      await fs.writeFile(path.join(repo, "src", "secondary.ts"), "export const s = 1;\n", "utf8");

      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repo, stdio: "pipe" });

      git("init", "-q");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test User");
      git("config", "commit.gpgsign", "false");

      // Focused commit #1 (2 files: target + peer)
      git("add", "src/target.ts", "src/peer.ts");
      git("commit", "-q", "-m", "focused-1");

      // Focused commit #2 (3 files: target + peer + secondary)
      await fs.appendFile(path.join(repo, "src", "target.ts"), "// edit 2\n");
      await fs.appendFile(path.join(repo, "src", "peer.ts"), "// edit 2\n");
      git("add", "src/target.ts", "src/peer.ts", "src/secondary.ts");
      git("commit", "-q", "-m", "focused-2");

      // Bulk commit #1 touching 25 noise files + target.ts (26 files > 20)
      for (let i = 1; i <= 25; i++) {
        await fs.writeFile(
          path.join(repo, "src", `bulk_${String(i).padStart(2, "0")}.ts`),
          `export const b${i} = 1;\n`,
          "utf8",
        );
      }
      await fs.appendFile(path.join(repo, "src", "target.ts"), "// bulk formatting 1\n");
      git("add", ".");
      git("commit", "-q", "-m", "bulk-format-1");

      // Bulk commit #2 touching all 25 noise files + target.ts again (would outrank secondary.ts without filter!)
      for (let i = 1; i <= 25; i++) {
        await fs.appendFile(
          path.join(repo, "src", `bulk_${String(i).padStart(2, "0")}.ts`),
          "// bulk 2\n",
        );
      }
      await fs.appendFile(path.join(repo, "src", "target.ts"), "// bulk formatting 2\n");
      git("add", ".");
      git("commit", "-q", "-m", "bulk-format-2");

      const coChanges = await findGitCoChanges("src/target.ts", repo, 5_000);
      assert.deepEqual(coChanges, ["src/peer.ts (2/2)", "src/secondary.ts (1/2)"]);
      assert.ok(
        coChanges.every((entry) => !entry.includes("bulk_")),
        `Expected bulk commit noise to be excluded, got: ${coChanges.join(", ")}`,
      );

      // End-to-end `related` query via runBatchSearch
      const res = await runBatchSearch(
        {
          cwd: repo,
          queries: [{ type: "related", pattern: "src/target.ts" }],
        },
        { forceNodeFallback: true },
      );
      assert.equal(res.isError, false);
      const gitBlock = res.text.slice(res.text.indexOf("Git co-change:"));
      assert.match(gitBlock, /src\/peer\.ts \(2\/2\)/);
      assert.match(gitBlock, /src\/secondary\.ts \(1\/2\)/);
      assert.doesNotMatch(gitBlock, /bulk_/);
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(repo, { recursive: true, force: true });
    }
  });
});
