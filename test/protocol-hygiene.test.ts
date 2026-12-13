import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createAgyFastServer,
  parseMcpServerCliArgs,
} from "../src/mcp-server-core.js";
import { McpStdioServer } from "../src/protocol/mcp.js";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import { sanitizeToolArguments } from "../src/utils/arg-validation.js";
import { detectGitLayout } from "../src/utils/git-layout.js";
import { buildWorkspaceSnapshot } from "../src/utils/snapshot.js";
import {
  bumpWorkspaceEpoch,
  clearWorkspaceCaches,
  getCachedWorkspaceFileIndex,
  getOrBuildWorkspaceFileIndex,
  getWorkspaceEpoch,
  storeWorkspaceFileIndex,
} from "../src/utils/workspace-cache.js";

const MCP_SERVER_SCRIPT = path.resolve(process.cwd(), "dist", "mcp-server.mjs");

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hygiene-"));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function runMcpServerOnce(
  messages: unknown[],
  extraEnv: Record<string, string | undefined> = {},
  extraArgs: string[] = [],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ANTIGRAVITY_LS_VERSION;
    delete env.ANTIGRAVITY_APP_DATA_DIR;
    delete env.AGY_FAST_HOST;
    delete env.AGY_FAST_EDITS_FORMAT;
    delete env.AGY_FAST_SCHEMA_COMPAT;
    delete env.AGY_FAST_TOOLS;
    delete env.AGY_FAST_TOOL_ANNOTATIONS;
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }

    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT, ...extraArgs], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("MCP server test timed out"));
    }, 10_000);
    timer.unref();

    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });

    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
    child.stdin.end();
  });
}

describe("detectGitLayout (zero-subprocess)", () => {
  it("detects normal .git dir, nested subdirs, linked worktrees, detached HEAD, bare repos, and non-git dirs", async () => {
    await withTempDir(async (root) => {
      // (a) Normal .git directory + nested subdirectory
      const normalRepo = path.join(root, "normal-repo");
      const nestedSub = path.join(normalRepo, "packages", "core");
      await fs.mkdir(path.join(normalRepo, ".git"), { recursive: true });
      await fs.mkdir(nestedSub, { recursive: true });
      await fs.writeFile(path.join(normalRepo, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
      await fs.writeFile(
        path.join(normalRepo, ".git", "config"),
        "[core]\n\tbare = false\n",
        "utf8",
      );

      const normalLayout = detectGitLayout(nestedSub);
      assert.ok(normalLayout);
      assert.equal(normalLayout.repoRoot, path.resolve(normalRepo));
      assert.equal(normalLayout.gitDir, path.resolve(normalRepo, ".git"));
      assert.equal(normalLayout.commonDir, path.resolve(normalRepo, ".git"));
      assert.equal(normalLayout.isWorktree, false);
      assert.equal(normalLayout.isBare, false);
      assert.equal(normalLayout.headRef, "main");
      assert.equal(normalLayout.headDetached, false);

      // (b) Linked worktree with relative .git file pointer + commondir
      const wtGitDir = path.join(normalRepo, ".git", "worktrees", "feat-c8");
      const wtDir = path.join(root, "wt-c8");
      await fs.mkdir(wtGitDir, { recursive: true });
      await fs.mkdir(wtDir, { recursive: true });
      await fs.writeFile(
        path.join(wtDir, ".git"),
        "gitdir: ../normal-repo/.git/worktrees/feat-c8\n",
        "utf8",
      );
      await fs.writeFile(path.join(wtGitDir, "commondir"), "../..\n", "utf8");
      await fs.writeFile(
        path.join(wtGitDir, "HEAD"),
        "ref: refs/heads/feat/protocol-hygiene\n",
        "utf8",
      );

      const wtLayout = detectGitLayout(wtDir);
      assert.ok(wtLayout);
      assert.equal(wtLayout.repoRoot, path.resolve(wtDir));
      assert.equal(wtLayout.gitDir, path.resolve(wtGitDir));
      assert.equal(wtLayout.commonDir, path.resolve(normalRepo, ".git"));
      assert.equal(wtLayout.isWorktree, true);
      assert.equal(wtLayout.isBare, false);
      assert.equal(wtLayout.headRef, "feat/protocol-hygiene");
      assert.equal(wtLayout.headDetached, false);

      // Snapshot surfaces `(worktree)` tag and fast fallback when git spawn fails
      await fs.writeFile(path.join(wtDir, "index.ts"), "export const ok = 1;\n", "utf8");
      const wtSnap = await buildWorkspaceSnapshot(wtDir, {
        gitExec: async () => ({
          exitCode: null,
          signal: null,
          timedOut: false,
          error: "spawn git ENOENT",
          durationMs: 1,
          stdout: "",
          stderr: "",
          truncated: false,
        }),
      });
      assert.ok(wtSnap);
      assert.match(wtSnap, /Git: branch `feat\/protocol-hygiene` \(worktree\)/);
      assert.match(wtSnap, /Working tree: unknown \(git status failed\)/);

      // (c) Detached HEAD -> 7-char lowercase SHA prefix
      const detachedRepo = path.join(root, "detached-repo");
      await fs.mkdir(path.join(detachedRepo, ".git"), { recursive: true });
      await fs.writeFile(
        path.join(detachedRepo, ".git", "HEAD"),
        "A1B2C3D4E5F60718293A4B5C6D7E8F9012345678\n",
        "utf8",
      );
      const detachedLayout = detectGitLayout(detachedRepo);
      assert.ok(detachedLayout);
      assert.equal(detachedLayout.headRef, "a1b2c3d");
      assert.equal(detachedLayout.headDetached, true);
      assert.equal(detachedLayout.isWorktree, false);

      // (d) Bare repository
      const bareRepo = path.join(root, "bare.git");
      await fs.mkdir(path.join(bareRepo, "objects"), { recursive: true });
      await fs.mkdir(path.join(bareRepo, "refs"), { recursive: true });
      await fs.writeFile(path.join(bareRepo, "HEAD"), "ref: refs/heads/main\n", "utf8");
      await fs.writeFile(path.join(bareRepo, "config"), "[core]\n\tbare = true\n", "utf8");
      const bareLayout = detectGitLayout(bareRepo);
      assert.ok(bareLayout);
      assert.equal(bareLayout.isBare, true);
      assert.equal(bareLayout.isWorktree, false);
      assert.equal(bareLayout.headRef, "main");

      // (e) Non-git dir & malformed .git file -> null (never throws)
      const nonGit = path.join(root, "plain-dir");
      await fs.mkdir(nonGit, { recursive: true });
      assert.equal(detectGitLayout(nonGit), null);

      const badPointerDir = path.join(root, "bad-ptr");
      await fs.mkdir(badPointerDir, { recursive: true });
      await fs.writeFile(path.join(badPointerDir, ".git"), "gitdir: ./does-not-exist\n", "utf8");
      assert.equal(detectGitLayout(badPointerDir), null);
      assert.equal(detectGitLayout(path.join(root, "missing-dir-xyz")), null);
    });
  });
});

describe("MCP input tolerance (stray meta stripping + JSON-string coercion)", () => {
  it("strips benign stray LLM meta fields unless declared and coerces valid stringified arrays/objects", () => {
    const schema = {
      type: "object",
      properties: {
        queries: { type: "array" },
        meta: { type: "object" },
        reasoning: { type: "string" }, // explicitly declared -> must NOT be stripped
      },
    };

    const sanitized = sanitizeToolArguments(
      {
        queries: '[{"type":"text","pattern":"hello"}]',
        meta: '{"flag":true}',
        reasoning: "kept because declared",
        explanation: "should be stripped",
        thought: "should be stripped",
        rationale: "should be stripped",
        toolSummary: "should be stripped",
        tool_summary: "should be stripped",
      },
      schema,
    );

    assert.deepEqual(sanitized, {
      queries: [{ type: "text", pattern: "hello" }],
      meta: { flag: true },
      reasoning: "kept because declared",
    });

    // Invalid JSON or mismatched decoded type stays untouched so tool validation reports exact error
    const invalid = sanitizeToolArguments(
      {
        queries: "[not valid json",
        meta: '["array-not-object"]',
      },
      schema,
    );
    assert.equal(invalid.queries, "[not valid json");
    assert.equal(invalid.meta, '["array-not-object"]');
  });

  it("handles stray fields and stringified queries/paths end-to-end in McpStdioServer and preserves invalid JSON errors", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(
        path.join(dir, "sample.ts"),
        "export function computeAnswer() {\n  return 42;\n}\n",
        "utf8",
      );

      // Direct McpStdioServer handler receives stripped/coerced args
      let seenArgs: Record<string, unknown> | null = null;
      const customServer = new McpStdioServer({ name: "test", version: "0.1.0" });
      customServer.registerTool(
        {
          name: "probe",
          description: "probe",
          inputSchema: {
            type: "object",
            properties: {
              items: { type: "array" },
              opts: { type: "object" },
            },
          },
        },
        async (args) => {
          seenArgs = args;
          return { text: "ok" };
        },
      );
      const probeRes = await customServer.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "probe",
          arguments: {
            items: '["a","b"]',
            opts: '{"nested":1}',
            reasoning: "stray",
            toolSummary: "stray summary",
          },
        },
      });
      assert.ok(probeRes && "result" in probeRes);
      assert.deepEqual(seenArgs, { items: ["a", "b"], opts: { nested: 1 } });

      // Full agy-fast server with stringified queries + paths + stray meta fields
      const server = createAgyFastServer({ env: {} });
      const searchRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "batch_search",
          arguments: {
            cwd: dir,
            queries: JSON.stringify([{ type: "text", pattern: "computeAnswer" }]),
            reasoning: "searching symbol",
            toolSummary: "Find computeAnswer",
          },
        },
      });
      const searchResult = searchRes?.result as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(searchResult.isError, false);
      assert.match(searchResult.content[0]!.text, /computeAnswer/);

      const outlineRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "quick_outline",
          arguments: {
            cwd: dir,
            paths: JSON.stringify(["sample.ts"]),
            explanation: "inspect symbols",
          },
        },
      });
      const outlineResult = outlineRes?.result as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(outlineResult.isError, false);
      assert.match(outlineResult.content[0]!.text, /\[function\] computeAnswer/);

      // Invalid JSON in queries still returns validation error
      const badJsonRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "batch_search",
          arguments: {
            cwd: dir,
            queries: "[{broken-json",
            toolSummary: "Bad call",
          },
        },
      });
      const badResult = badJsonRes?.result as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(badResult.isError, true);
      assert.match(badResult.content[0]!.text, /queries/i);

      // Invalid JSON in apply_edits (both array and string modes) still returns validation error
      const badEditRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "apply_edits",
          arguments: {
            cwd: dir,
            edits: "[{broken-edit-json",
            toolSummary: "Broken edit",
          },
        },
      });
      const badEditResult = badEditRes?.result as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(badEditResult.isError, true);
      assert.match(badEditResult.content[0]!.text, /not a valid JSON array/i);
    });
  });
});

describe("Opt-in MCP ToolAnnotations", () => {
  it("omits annotations by default (+0 B, <= 1280 B) and emits exact hints when enabled via flag or env", async () => {
    const parsedDefault = parseMcpServerCliArgs([], {});
    assert.equal(parsedDefault.ok, true);
    if (parsedDefault.ok && !parsedDefault.help) {
      assert.equal(parsedDefault.toolAnnotations, undefined);
    }

    const parsedFlag = parseMcpServerCliArgs(["--tool-annotations"], {});
    assert.equal(parsedFlag.ok, true);
    if (parsedFlag.ok && !parsedFlag.help) {
      assert.equal(parsedFlag.toolAnnotations, true);
    }

    // 1. Default stdio server: annotations absent and every tool <= 1280 UTF-8 bytes
    for (const compat of ["standard", "minimal"] as const) {
      const defaultRes = await runMcpServerOnce(
        [{ jsonrpc: "2.0", id: 1, method: "tools/list" }],
        { AGY_FAST_SCHEMA_COMPAT: compat },
      );
      assert.equal(defaultRes.code, 0);
      assert.equal(defaultRes.stderr, "");
      const payload = JSON.parse(defaultRes.stdout.trim()) as {
        result: { tools: Array<Record<string, unknown>> };
      };
      assert.equal(payload.result.tools.length, 5);
      for (const tool of payload.result.tools) {
        assert.equal("annotations" in tool, false, `${String(tool.name)} must omit annotations by default`);
        const bytes = Buffer.byteLength(JSON.stringify(tool), "utf8");
        assert.ok(
          bytes <= 1280,
          `${String(tool.name)} (${compat}) exceeded 1280B budget: ${bytes}B`,
        );
      }
    }

    const expectedAnnotations: Record<string, Record<string, boolean>> = {
      batch_search: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      read_slices: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      quick_outline: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      apply_edits: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      run_checks: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    };

    // 2. Enabled via AGY_FAST_TOOL_ANNOTATIONS=1
    const envRes = await runMcpServerOnce(
      [{ jsonrpc: "2.0", id: 1, method: "tools/list" }],
      { AGY_FAST_TOOL_ANNOTATIONS: "1" },
    );
    assert.equal(envRes.code, 0);
    const envTools = (
      JSON.parse(envRes.stdout.trim()) as {
        result: { tools: Array<{ name: string; annotations?: Record<string, boolean> }> };
      }
    ).result.tools;
    for (const tool of envTools) {
      assert.deepEqual(tool.annotations, expectedAnnotations[tool.name]);
    }

    // 3. Enabled via --tool-annotations CLI flag
    const flagRes = await runMcpServerOnce(
      [{ jsonrpc: "2.0", id: 1, method: "tools/list" }],
      {},
      ["--tool-annotations"],
    );
    assert.equal(flagRes.code, 0);
    const flagTools = (
      JSON.parse(flagRes.stdout.trim()) as {
        result: { tools: Array<{ name: string; annotations?: Record<string, boolean> }> };
      }
    ).result.tools;
    for (const tool of flagTools) {
      assert.deepEqual(tool.annotations, expectedAnnotations[tool.name]);
    }
  });
});

describe("workspace-cache epoch invalidation", () => {
  it("discards stale writes after bumpWorkspaceEpoch and bumps epoch on apply_edits writes", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, "a.ts"), "export const v = 1;\n", "utf8");

      assert.equal(getWorkspaceEpoch(dir), 0);
      const startEpoch = getWorkspaceEpoch(dir);

      // Simulate concurrent async scan started at epoch 0 while bumpWorkspaceEpoch runs mid-flight
      const inflightScan = getOrBuildWorkspaceFileIndex(dir);
      const nextEpoch = bumpWorkspaceEpoch(dir);
      assert.equal(nextEpoch, 1);
      assert.equal(getWorkspaceEpoch(dir), 1);

      const scanResult = await inflightScan;
      assert.ok(scanResult.files.includes("a.ts"));
      // Because epoch advanced during the async scan, stale result MUST NOT populate the cache
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      // Direct storeWorkspaceFileIndex with stale startEpoch (0) is also rejected
      const storedStale = storeWorkspaceFileIndex(
        {
          rootDir: dir,
          includeHidden: false,
          files: ["a.ts"],
          truncated: false,
          timedOut: false,
          dirsTruncated: false,
          createdAtMs: Date.now(),
        },
        undefined,
        startEpoch,
      );
      assert.equal(storedStale, false);
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      // Storing with current epoch (1) succeeds
      const storedFresh = storeWorkspaceFileIndex(
        {
          rootDir: dir,
          includeHidden: false,
          files: ["a.ts"],
          truncated: false,
          timedOut: false,
          dirsTruncated: false,
          createdAtMs: Date.now(),
        },
        undefined,
        getWorkspaceEpoch(dir),
      );
      assert.equal(storedFresh, true);
      assert.notEqual(getCachedWorkspaceFileIndex(dir), null);

      // apply_edits bumps the workspace epoch on write (even modifying an existing file)
      const beforeEditEpoch = getWorkspaceEpoch(dir);
      const editRes = await runApplyEdits({
        cwd: dir,
        edits: [
          {
            path: "a.ts",
            hunks: [{ target: "export const v = 1;", replacement: "export const v = 2;" }],
          },
        ],
      });
      assert.equal(editRes.isError, false);
      assert.ok(
        getWorkspaceEpoch(dir) > beforeEditEpoch,
        "apply_edits write must advance workspace epoch",
      );
      assert.equal(getCachedWorkspaceFileIndex(dir), null);
    });
  });
});

describe("SessionStart compact Infra: line", () => {
  it("reports CI workflows, git hooks, and .env.example key count while never reading .env secrets", async () => {
    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, ".github", "workflows"), { recursive: true });
      await fs.mkdir(path.join(dir, ".husky"), { recursive: true });
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      await fs.writeFile(path.join(dir, "src", "index.ts"), "export const x = 1;\n", "utf8");
      await fs.writeFile(path.join(dir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");
      await fs.writeFile(path.join(dir, ".github", "workflows", "release.yaml"), "name: Rel\n", "utf8");
      await fs.writeFile(path.join(dir, ".github", "workflows", "README.md"), "# ignore\n", "utf8");
      await fs.writeFile(
        path.join(dir, ".env.example"),
        [
          "# Database config",
          "DATABASE_URL=postgres://localhost/app",
          "",
          "API_KEY=",
          "export PORT=3000",
          "NODE_ENV=development",
          "# COMMENTED_KEY=ignored",
        ].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        path.join(dir, ".env"),
        "TOP_SECRET_TOKEN=super-secret-value-never-leak\n",
        "utf8",
      );

      const snap = await buildWorkspaceSnapshot(dir);
      assert.ok(snap);
      const infraLine = snap.split("\n").find((l) => l.startsWith("Infra:")) ?? "";
      assert.equal(
        infraLine,
        "Infra: CI(2 workflows), hooks(husky), env(.env.example: 4 keys)",
      );
      assert.ok(infraLine.length <= 110);
      assert.doesNotMatch(snap, /super-secret-value-never-leak/);
      assert.doesNotMatch(snap, /TOP_SECRET_TOKEN/);
    });
  });

  it("never reads .env when .env.example/.env.sample is absent and omits Infra: when no signals exist", async () => {
    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      await fs.writeFile(path.join(dir, "src", "app.ts"), "export const a = 1;\n", "utf8");
      await fs.writeFile(
        path.join(dir, ".env"),
        "PROD_SECRET=must-never-be-counted-or-read\n",
        "utf8",
      );

      const snap = await buildWorkspaceSnapshot(dir);
      assert.ok(snap);
      assert.doesNotMatch(snap, /^Infra:/m);
      assert.doesNotMatch(snap, /must-never-be-counted-or-read/);

      // Detects lefthook.yml, .pre-commit-config.yaml, and .env.sample
      await fs.writeFile(path.join(dir, "lefthook.yml"), "pre-commit:\n", "utf8");
      await fs.writeFile(path.join(dir, ".pre-commit-config.yaml"), "repos: []\n", "utf8");
      await fs.writeFile(path.join(dir, ".env.sample"), "FOO=1\nBAR=2\n", "utf8");

      const snap2 = await buildWorkspaceSnapshot(dir);
      assert.ok(snap2);
      const infraLine2 = snap2.split("\n").find((l) => l.startsWith("Infra:")) ?? "";
      assert.equal(
        infraLine2,
        "Infra: hooks(lefthook, pre-commit), env(.env.sample: 2 keys)",
      );
      assert.ok(infraLine2.length <= 110);

      // Tight byte budget drops Infra: gracefully before starving Layout
      const tight = await buildWorkspaceSnapshot(dir, { maxChars: 170, maxBytes: 170 });
      assert.ok(tight);
      assert.ok(Buffer.byteLength(tight, "utf8") <= 170);
      assert.match(tight, /Layout \(2 levels\):/);
    });
  });
});
