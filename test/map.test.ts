import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runAgyFastCli } from "../src/cli-runner.js";
import { runBatchSearch } from "../src/tools/batch-search.js";
import {
  computeImportPageRank,
  getOrBuildWorkspaceImportGraph,
  invalidateModuleGraphCaches,
} from "../src/utils/module-graph.js";

describe("batch_search type: 'map' (multi-language bidirectional PageRank map)", () => {
  it("extracts real import edges across TypeScript, Python (multiline + absolute), Go (go.mod), and Rust (crate/mod/super) with bidirectional PPR", async () => {
    invalidateModuleGraphCaches();
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-map-lang-"));
    try {
      // 1. Python repo (multiline relative + absolute package imports)
      const pyDir = path.join(base, "py-repo");
      await fs.mkdir(path.join(pyDir, "mypkg"), { recursive: true });
      await fs.writeFile(path.join(pyDir, "mypkg", "__init__.py"), "", "utf8");
      await fs.writeFile(path.join(pyDir, "mypkg", "core.py"), "def compute(x):\n    return x * 2\n", "utf8");
      await fs.writeFile(
        path.join(pyDir, "mypkg", "service.py"),
        "from .core import (\n    compute,\n)\ndef run(x):\n    return compute(x)\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(pyDir, "mypkg", "cli.py"),
        "from mypkg.service import run\nimport mypkg.core\nprint(run(3))\n",
        "utf8",
      );

      const pyMap = await runBatchSearch({
        cwd: pyDir,
        queries: [{ type: "map", pattern: "*", outputMode: "count" }],
      });
      assert.equal(pyMap.isError, false, pyMap.text);
      assert.match(pyMap.text, /3 import edges/);
      assert.match(pyMap.text, /mypkg\/core\.py: in=2/);

      // 2. Go repo (`go.mod` + block import)
      const goDir = path.join(base, "go-repo");
      await fs.mkdir(path.join(goDir, "internal", "store"), { recursive: true });
      await fs.mkdir(path.join(goDir, "cmd", "server"), { recursive: true });
      await fs.writeFile(path.join(goDir, "go.mod"), "module github.com/acme/demo\n\ngo 1.22\n", "utf8");
      await fs.writeFile(path.join(goDir, "internal", "store", "store.go"), "package store\nfunc Get() int { return 1 }\n", "utf8");
      await fs.writeFile(
        path.join(goDir, "cmd", "server", "main.go"),
        'package main\nimport (\n  "fmt"\n  "github.com/acme/demo/internal/store"\n)\nfunc main() { fmt.Println(store.Get()) }\n',
        "utf8",
      );

      const goMap = await runBatchSearch({
        cwd: goDir,
        queries: [{ type: "map", pattern: "*", outputMode: "count" }],
      });
      assert.equal(goMap.isError, false, goMap.text);
      assert.match(goMap.text, /1 import edges/);
      assert.match(goMap.text, /internal\/store\/store\.go: in=1/);

      // 3. Rust repo (`mod`, `use crate::`, `use super::`)
      const rsDir = path.join(base, "rs-repo");
      await fs.mkdir(path.join(rsDir, "src", "net"), { recursive: true });
      await fs.writeFile(path.join(rsDir, "Cargo.toml"), '[package]\nname = "demo"\n', "utf8");
      await fs.writeFile(path.join(rsDir, "src", "lib.rs"), "pub mod config;\npub mod net;\n", "utf8");
      await fs.writeFile(path.join(rsDir, "src", "config.rs"), "pub struct Config;\n", "utf8");
      await fs.writeFile(
        path.join(rsDir, "src", "net", "mod.rs"),
        "use crate::config::Config;\npub mod client;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(rsDir, "src", "net", "client.rs"),
        "use super::super::config;\nuse crate::config::Config;\npub fn connect() {}\n",
        "utf8",
      );

      const rsMap = await runBatchSearch({
        cwd: rsDir,
        queries: [{ type: "map", pattern: "*", outputMode: "count" }],
      });
      assert.equal(rsMap.isError, false, rsMap.text);
      assert.match(rsMap.text, /src\/config\.rs: in=3/);

      // 4. Bidirectional PPR lifts BOTH dependencies and orchestrators of a seed
      const tsDir = path.join(base, "ts-repo");
      await fs.mkdir(path.join(tsDir, "src"), { recursive: true });
      await fs.writeFile(path.join(tsDir, "src", "leaf.ts"), "export const LEAF = 1;\n", "utf8");
      await fs.writeFile(path.join(tsDir, "src", "mid.ts"), 'import { LEAF } from "./leaf.js";\nexport const MID = LEAF + 1;\n', "utf8");
      await fs.writeFile(path.join(tsDir, "src", "orch.ts"), 'import { MID } from "./mid.js";\nexport const ORCH = MID + 1;\n', "utf8");
      await fs.writeFile(path.join(tsDir, "src", "isolated.ts"), "export const ISO = 0;\n", "utf8");

      const graph = await getOrBuildWorkspaceImportGraph(tsDir, tsDir);
      const ppr = computeImportPageRank(graph, { seeds: new Set(["src/mid.ts"]) });
      assert.ok((ppr.get("src/orch.ts") ?? 0) > (ppr.get("src/isolated.ts") ?? 0), "reverse edge must lift orchestrator above isolated node");
      assert.ok((ppr.get("src/leaf.ts") ?? 0) > (ppr.get("src/isolated.ts") ?? 0), "forward edge must lift dependency above isolated node");

      // 5. CLI `--map` support
      let cliOut = "";
      let cliErr = "";
      const exit = await runAgyFastCli(["search", "--cwd", tsDir, "--map", "*"], {
        cwd: tsDir,
        stdout: { write: (c: string) => { cliOut += c; return true; } } as unknown as NodeJS.WritableStream,
        stderr: { write: (c: string) => { cliErr += c; return true; } } as unknown as NodeJS.WritableStream,
      });
      assert.equal(exit, 0, cliErr);
      assert.match(cliOut, /\[map: 4 files · 2 import edges/);
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent in-flight graph builds, handles non-indexed repos cleanly, and invalidates cleanly", async () => {
    invalidateModuleGraphCaches();
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-map-dedupe-"));
    try {
      const repo = path.join(base, "ts");
      await fs.mkdir(path.join(repo, "src"), { recursive: true });
      await fs.writeFile(path.join(repo, "src", "a.ts"), "export const A = 1;\n", "utf8");
      await fs.writeFile(path.join(repo, "src", "b.ts"), 'import { A } from "./a.js";\nexport const B = A;\n', "utf8");

      // Concurrent calls share the exact same in-flight graph build result
      const [g1, g2] = await Promise.all([
        getOrBuildWorkspaceImportGraph(repo, repo),
        getOrBuildWorkspaceImportGraph(repo, repo),
      ]);
      assert.strictEqual(g1, g2, "Concurrent builds must dedupe to a single in-flight promise");

      // Non-indexed language repo returns clear, honest scope notice
      const javaDir = path.join(base, "java");
      await fs.mkdir(javaDir, { recursive: true });
      await fs.writeFile(path.join(javaDir, "Main.java"), "class Main {}\n", "utf8");
      const javaRes = await runBatchSearch({
        cwd: javaDir,
        queries: [{ type: "map", pattern: "*" }],
      });
      assert.equal(javaRes.isError, false);
      assert.match(javaRes.text, /no indexed JS\/TS\/Vue\/Svelte\/Python\/Go\/Rust source files in scope/);
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});
