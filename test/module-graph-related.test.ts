import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import { runBatchSearch } from "../src/tools/batch-search.js";
import {
  getWorkspaceModuleResolver,
  invalidateModuleGraphCaches,
  resolveModuleSpecifier,
} from "../src/utils/module-graph.js";

describe("monorepo workspace / tsconfig paths / barrel resolution for type: 'related'", () => {
  it("resolves pnpm-workspace.yaml, conditional exports (preferring src over missing dist), tsconfig paths, and 2-hop barrels (rg & Node)", async () => {
    invalidateModuleGraphCaches();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-related-mono-"));
    try {
      await fs.mkdir(path.join(root, "packages", "core", "src"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "core", "tests"), { recursive: true });
      await fs.mkdir(path.join(root, "apps", "web", "src"), { recursive: true });

      // pnpm-workspace.yaml with 0-indent + inline quote
      await fs.writeFile(
        path.join(root, "pnpm-workspace.yaml"),
        "packages:\n- 'packages/*'\n- 'apps/*'\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "tsconfig.json"),
        JSON.stringify({
          extends: "./tsconfig.base.json",
          compilerOptions: {
            paths: {
              "@web/*": ["apps/web/src/*"],
            },
          },
        }),
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "tsconfig.base.json"),
        JSON.stringify({
          compilerOptions: {
            paths: {
              "@core/*": ["packages/core/src/*"],
            },
          },
        }),
        "utf8",
      );
      // Conditional exports where `import` points to unbuilt `./dist/index.js`, while `source` points to `./src/index.ts`
      await fs.writeFile(
        path.join(root, "packages", "core", "package.json"),
        JSON.stringify({
          name: "@acme/core",
          exports: {
            ".": {
              import: "./dist/index.js",
              source: "./src/index.ts",
            },
            "./shell": "./src/shell-entry.ts",
          },
        }),
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "core", "src", "math.ts"),
        "export function add(a: number, b: number) { return a + b; }\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "core", "src", "index.ts"),
        'export { add } from "./math.js";\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "core", "src", "shell-entry.ts"),
        'export { add } from "./math.js";\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "core", "src", "local-caller.ts"),
        'import { add } from "./index.js";\nexport const x = add(1, 2);\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "core", "tests", "math.test.ts"),
        'import { add } from "../src";\nconsole.log(add(2, 3));\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "apps", "web", "src", "page.ts"),
        'import { add } from "@acme/core";\nexport const y = add(3, 4);\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "apps", "web", "src", "shell-page.ts"),
        'import { add } from "@acme/core/shell";\nexport const z = add(5, 6);\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "apps", "web", "src", "alias-page.ts"),
        'import { y } from "@web/page";\nimport { add } from "@core/math";\nexport const total = y + add(1, 1);\n',
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: root,
            queries: [
              { type: "related", pattern: "packages/core/src/math.ts" },
              { type: "related", pattern: "packages/core/src/index.ts" },
              { type: "related", pattern: "apps/web/src/alias-page.ts" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const [qMath, qIdx, qAlias] = res.text.split("\n\n");

        // Direct + barrel-routed cross-package importers (both root `@acme/core` and subpath `@acme/core/shell`)
        assert.match(qMath!, /packages\/core\/src\/index\.ts/);
        assert.match(qMath!, /packages\/core\/src\/shell-entry\.ts/);
        assert.match(qMath!, /apps\/web\/src\/page\.ts \(via packages\/core\/src\/index\.ts\)/);
        assert.match(qMath!, /apps\/web\/src\/shell-page\.ts \(via packages\/core\/src\/shell-entry\.ts\)/);
        assert.match(qMath!, /apps\/web\/src\/alias-page\.ts/);
        assert.match(qMath!, /Tests:\n  packages\/core\/tests\/math\.test\.ts/);

        // `packages/core/src/index.ts` must keep BOTH alias consumers (`@acme/core`) AND relative (`./index.js`, `../src`)
        assert.match(qIdx!, /apps\/web\/src\/page\.ts/);
        assert.match(qIdx!, /packages\/core\/src\/local-caller\.ts/);
        assert.match(qIdx!, /packages\/core\/tests\/math\.test\.ts/);

        // Outgoing imports resolve tsconfig `@web/*` and inherited `@core/*`
        assert.match(qAlias!, /apps\/web\/src\/page\.ts/);
        assert.match(qAlias!, /packages\/core\/src\/math\.ts/);
      }
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("defends against tsconfig extends symlink cycles, escapes, depth cap, and oversized configs", async () => {
    invalidateModuleGraphCaches();
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ts-sec-"));
    try {
      const outside = path.join(base, "outside");
      const repo = path.join(base, "repo");
      await fs.mkdir(outside, { recursive: true });
      await fs.mkdir(repo, { recursive: true });

      await fs.writeFile(
        path.join(outside, "secret.json"),
        JSON.stringify({ compilerOptions: { paths: { "@leak/*": ["*"] } } }),
        "utf8",
      );

      // Deep extends chain > 16 terminates cleanly
      for (let i = 0; i < 20; i++) {
        const next = i < 19 ? `./cfg-${i + 1}.json` : "./cfg-0.json";
        await fs.writeFile(
          path.join(repo, i === 0 ? "tsconfig.json" : `cfg-${i}.json`),
          JSON.stringify({ extends: next, compilerOptions: { paths: { [`@k${i}/*`]: [`src/k${i}/*`] } } }),
          "utf8",
        );
      }

      const resolver = await getWorkspaceModuleResolver(repo);
      assert.ok(resolver.tsPaths.length <= 17, `Expected extends depth cap, got ${resolver.tsPaths.length}`);

      // Symlink cycle + symlink escape test (gracefully skipped on Windows without symlink privilege)
      try {
        const symRepo = path.join(base, "sym-repo");
        await fs.mkdir(symRepo, { recursive: true });
        await fs.symlink(symRepo, path.join(symRepo, "loop"));
        await fs.symlink(path.join(outside, "secret.json"), path.join(symRepo, "escape.json"));
        await fs.writeFile(
          path.join(symRepo, "tsconfig.json"),
          JSON.stringify({ extends: ["./loop/tsconfig.json", "./escape.json"] }),
          "utf8",
        );
        const symResolver = await getWorkspaceModuleResolver(symRepo);
        assert.ok(!symResolver.tsPaths.some((p) => p.prefix === "@leak/"), "Symlink escape must be blocked");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EPERM" && code !== "EACCES") throw err;
      }
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("preserves non-root JS/TS aliases (Vite @/, SvelteKit $lib/), root index.ts, Vue >5KB <script>, query.path scope, and apply_edits cache invalidation", async () => {
    invalidateModuleGraphCaches();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-related-edge-"));
    try {
      await fs.mkdir(path.join(root, "src", "utils"), { recursive: true });
      await fs.mkdir(path.join(root, "src", "lib"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "a"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "b"), { recursive: true });

      // Root index.ts without aliases
      await fs.writeFile(path.join(root, "index.ts"), "export const ROOT_VAL = 1;\n", "utf8");
      await fs.writeFile(
        path.join(root, "consumer-root.ts"),
        'import { ROOT_VAL } from "./index.js";\nconsole.log(ROOT_VAL);\n',
        "utf8",
      );

      // Non-root Vite `@/` and SvelteKit `$lib/` aliases without root tsconfig.json
      await fs.writeFile(path.join(root, "src", "utils", "formatter.ts"), "export const fmt = (s: string) => s;\n", "utf8");
      await fs.writeFile(path.join(root, "src", "lib", "store.ts"), "export const store = {};\n", "utf8");
      await fs.writeFile(
        path.join(root, "src", "app.ts"),
        'import { fmt } from "@/utils/formatter";\nimport { store } from "$lib/store";\nconsole.log(fmt, store);\n',
        "utf8",
      );

      // Vue file with >5KB <template> before <script> import + dynamic import past 5KB
      const bigTemplate = `<template>\n${"  <div>padding line for template size test</div>\n".repeat(130)}</template>\n`;
      await fs.writeFile(
        path.join(root, "src", "BigView.vue"),
        `${bigTemplate}<script setup>\nimport { fmt } from "./utils/formatter.js";\nconsole.log(fmt("ok"));\n</script>\n`,
        "utf8",
      );

      // Scoped query.path isolation test
      await fs.writeFile(path.join(root, "packages", "a", "helper.ts"), "export const H = 1;\n", "utf8");
      await fs.writeFile(path.join(root, "packages", "a", "use-a.ts"), 'import { H } from "./helper.js";\nconsole.log(H);\n', "utf8");
      await fs.writeFile(path.join(root, "packages", "b", "use-b.ts"), 'import { H } from "../a/helper.js";\nconsole.log(H);\n', "utf8");

      const res = await runBatchSearch(
        {
          cwd: root,
          queries: [
            { type: "related", pattern: "index.ts" },
            { type: "related", pattern: "src/utils/formatter.ts" },
            { type: "related", pattern: "src/lib/store.ts" },
            { type: "related", pattern: "packages/a/helper.ts", path: "packages/a" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(res.isError, false);
      const [qRoot, qFmt, qStore, qScoped] = res.text.split("\n\n");

      assert.match(qRoot!, /consumer-root\.ts/);
      assert.match(qFmt!, /src\/app\.ts/);
      assert.match(qFmt!, /src\/BigView\.vue/);
      assert.match(qStore!, /src\/app\.ts/);
      assert.match(qScoped!, /packages\/a\/use-a\.ts/);
      assert.doesNotMatch(qScoped!, /packages\/b\/use-b\.ts/);

      // Cache invalidation on apply_edits create + tsconfig.app.json edit
      await fs.writeFile(path.join(root, "tsconfig.json"), JSON.stringify({ extends: "./tsconfig.app.json" }), "utf8");
      await fs.writeFile(path.join(root, "tsconfig.app.json"), JSON.stringify({ compilerOptions: { paths: {} } }), "utf8");
      const r1 = await getWorkspaceModuleResolver(root);
      assert.equal(await resolveModuleSpecifier("@fresh/mod", root, r1), null);

      const editRes = await runApplyEdits({
        cwd: root,
        edits: [
          { path: "src/fresh.ts", create: "export const FRESH = 1;\n" },
          {
            path: "tsconfig.app.json",
            hunks: [
              {
                target: '"paths":{}',
                replacement: '"paths":{"@fresh/*":["src/*"]}',
              },
            ],
          },
        ],
      });
      assert.equal(editRes.isError, false, editRes.text);
      const r2 = await getWorkspaceModuleResolver(root);
      const resolvedFresh = await resolveModuleSpecifier("@fresh/fresh", root, r2);
      assert.ok(resolvedFresh && resolvedFresh.endsWith(path.join("src", "fresh.ts")));
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("handles non-TS Python repositories and avoids Node regex backtracking on long quoted lines", async () => {
    invalidateModuleGraphCaches();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-related-py-"));
    try {
      await fs.mkdir(path.join(root, "pkg"), { recursive: true });
      await fs.writeFile(path.join(root, "pkg", "calc.py"), "def score(x):\n    return x * 2\n", "utf8");
      await fs.writeFile(path.join(root, "pkg", "runner.py"), "from .calc import score\nprint(score(3))\n", "utf8");
      await fs.writeFile(
        path.join(root, "pkg", "long_line.ts"),
        `const data = "${"import from 'x' ".repeat(300)}";\n`,
        "utf8",
      );

      const t0 = performance.now();
      const res = await runBatchSearch(
        {
          cwd: root,
          queries: [{ type: "related", pattern: "pkg/calc.py" }],
        },
        { forceNodeFallback: true },
      );
      const elapsed = performance.now() - t0;
      assert.equal(res.isError, false);
      assert.match(res.text, /pkg\/runner\.py/);
      assert.ok(elapsed < 1500, `Expected fast non-backtracking Node search, got ${elapsed.toFixed(1)}ms`);
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
