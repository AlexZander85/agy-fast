import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { formatCliOutputWithAbsolutePaths } from "../src/cli-runner.js";

const MCP_SERVER_SCRIPT = path.resolve(process.cwd(), "dist", "mcp-server.mjs");
const INSTALL_SCRIPT = path.resolve(process.cwd(), "scripts", "install.mjs");
const IS_WIN = process.platform === "win32";

interface InstallHelpers {
  getDefaultBinShimDirs: (env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform) => string[];
  renderSwarmBrief: (
    selectedTools: string[] | null,
    mcpEntryPosix: string,
    platform?: NodeJS.Platform,
  ) => string;
}

function runCliSubprocess(
  args: string[],
  cwd: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT, "--cli", ...args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out for args: ${args.join(" ")}`));
    }, 15_000);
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
    child.stdin.end();
  });
}

describe("CLI --abs flag, Windows isolated-profile shim discovery, and hardened swarm-brief", () => {
  let tmpDir: string;
  let helpers: InstallHelpers;

  before(async () => {
    helpers = (await import(pathToFileURL(INSTALL_SCRIPT).href)) as InstallHelpers;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-d4-"));
    await fs.mkdir(path.join(tmpDir, "src", "nested"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "src", "math.ts"),
      [
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
        "export function multiply(a: number, b: number): number {",
        "  return a * b;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "src", "nested", "use-math.ts"),
      [
        'import { multiply } from "../math.js";',
        "",
        "export function square(n: number): number {",
        "  return multiply(n, n);",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("emits Root: header and absolute paths under --abs / --absolute-paths for search and outline while keeping default unchanged", async () => {
    const absMath = path.resolve(tmpDir, "src", "math.ts");
    const absUseMath = path.resolve(tmpDir, "src", "nested", "use-math.ts");

    // 1. Default --cli search remains unchanged (no Root: header, relative paths)
    const defaultSearch = await runCliSubprocess(
      ["search", "--text", "multiply", "--glob", "src/**/*.ts"],
      tmpDir,
    );
    assert.equal(defaultSearch.code, 0, defaultSearch.stderr);
    assert.doesNotMatch(defaultSearch.stdout, /^Root:/m);
    assert.ok(defaultSearch.stdout.includes("src/math.ts"));
    assert.ok(!defaultSearch.stdout.includes(absMath));

    // 2. --cli search --abs rewrites text, glob, count, files_with_matches, symbol, and related paths
    const absSearch = await runCliSubprocess(
      [
        "search",
        "--abs",
        "--text",
        "multiply",
        "--output-mode",
        "count",
        "--text",
        "multiply",
        "--output-mode",
        "files_with_matches",
        "--text",
        "multiply",
        "--glob",
        "src/**/*.ts",
        "--symbol",
        "multiply",
        "--related",
        "src/nested/use-math.ts",
      ],
      tmpDir,
    );
    assert.equal(absSearch.code, 0, absSearch.stderr);
    const searchLines = absSearch.stdout.trimEnd().split("\n");
    assert.equal(searchLines[0], `Root: ${path.resolve(tmpDir)}`);
    assert.ok(absSearch.stdout.includes(`\n${absMath}\n  5: export function multiply`));
    assert.ok(absSearch.stdout.includes(`\n${absMath}: 1 matching lines`));
    assert.ok(absSearch.stdout.includes(`\n${absUseMath}\n`));
    assert.ok(absSearch.stdout.includes(`\n  ${absMath}\n`));
    // Ensure code snippet lines and colons remain intact
    assert.ok(absSearch.stdout.includes("  5: export function multiply(a: number, b: number): number {"));

    // 3. --cli search --absolute-paths alias with explicit --cwd works
    const absAliasSearch = await runCliSubprocess(
      ["search", "--absolute-paths", "--cwd", tmpDir, "--text", "square"],
      os.tmpdir(),
    );
    assert.equal(absAliasSearch.code, 0, absAliasSearch.stderr);
    assert.equal(absAliasSearch.stdout.split("\n")[0], `Root: ${path.resolve(tmpDir)}`);
    assert.ok(absAliasSearch.stdout.includes(`\n${absUseMath}\n`));

    // 4. Default --cli outline remains unchanged (no Root:, relative header path)
    const defaultOutline = await runCliSubprocess(["outline", "src/math.ts"], tmpDir);
    assert.equal(defaultOutline.code, 0, defaultOutline.stderr);
    assert.doesNotMatch(defaultOutline.stdout, /^Root:/m);
    assert.ok(defaultOutline.stdout.includes("## Outline: src/math.ts ("));

    // 5. --cli outline --abs and --skeleton --absolute-paths emit Root: and absolute header paths
    const absOutline = await runCliSubprocess(["outline", "--abs", "src/math.ts", "src/nested/use-math.ts"], tmpDir);
    assert.equal(absOutline.code, 0, absOutline.stderr);
    assert.equal(absOutline.stdout.split("\n")[0], `Root: ${path.resolve(tmpDir)}`);
    assert.ok(absOutline.stdout.includes(`## Outline: ${absMath} (`));
    assert.ok(absOutline.stdout.includes(`## Outline: ${absUseMath} (`));
    assert.match(absOutline.stdout, /\[function\] multiply/);

    const absSkeleton = await runCliSubprocess(
      ["outline", "--skeleton", "--absolute-paths", "src/math.ts"],
      tmpDir,
    );
    assert.equal(absSkeleton.code, 0, absSkeleton.stderr);
    assert.equal(absSkeleton.stdout.split("\n")[0], `Root: ${path.resolve(tmpDir)}`);
    assert.ok(absSkeleton.stdout.includes(`## Skeleton: ${absMath} (`));

    // 6. --cli --help documents --abs
    const helpRes = await runCliSubprocess(["--help"], tmpDir);
    assert.equal(helpRes.code, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--abs\|--absolute-paths/);

    // 7. Pure helper leaves git sections and multi-line ERROR blocks untouched
    const sample = [
      "## Query 1 [git] log -n 1 --oneline",
      "abc1234 fix: keep src/math.ts intact",
      "",
      "## Query 2 [text] foo (in missing)",
      "ERROR: Path does not exist: missing",
      'Example: {"queries":[{"type":"text","pattern":"foo"}]}',
    ].join("\n");
    const rewritten = formatCliOutputWithAbsolutePaths("batch_search", sample, tmpDir);
    assert.equal(rewritten.split("\n")[0], `Root: ${path.resolve(tmpDir)}`);
    assert.ok(rewritten.includes("abc1234 fix: keep src/math.ts intact"));
    assert.ok(rewritten.includes('Example: {"queries":[{"type":"text","pattern":"foo"}]}'));
  });

  it("discovers Windows PATH *.local\\bin fallback for isolated profiles without duplicates", async () => {
    const isolatedDirs = helpers.getDefaultBinShimDirs(
      {
        USERPROFILE: "C:\\Users\\Alice\\AntigravityProfiles\\acc1",
        PATH: [
          "C:\\Windows\\System32",
          '"C:\\Users\\Alice\\.local\\bin\\"',
          "c:/users/alice/.local/bin",
          "relative\\.local\\bin",
          "D:\\SharedTools\\.LOCAL\\Bin",
        ].join(";"),
      },
      "win32",
    );
    assert.deepEqual(isolatedDirs, [
      "C:\\Users\\Alice\\AntigravityProfiles\\acc1\\.local\\bin",
      "C:\\Users\\Alice\\AntigravityProfiles\\acc1\\bin",
      "C:\\Users\\Alice\\.local\\bin",
      "D:\\SharedTools\\.LOCAL\\Bin",
    ]);

    // Standard Windows profile deduplicates USERPROFILE\.local\bin when also on PATH
    const standardDirs = helpers.getDefaultBinShimDirs(
      {
        USERPROFILE: "C:\\Users\\Alice",
        Path: "C:\\Users\\Alice\\.local\\bin;C:\\Windows\\System32",
      },
      "win32",
    );
    assert.deepEqual(standardDirs, [
      "C:\\Users\\Alice\\.local\\bin",
      "C:\\Users\\Alice\\bin",
    ]);

    // POSIX platforms do not pull extra PATH entries into default shim dirs
    const linuxDirs = helpers.getDefaultBinShimDirs(
      {
        HOME: "/home/alice/profiles/acc1",
        PATH: "/home/alice/.local/bin:/usr/bin",
      },
      "linux",
    );
    assert.deepEqual(linuxDirs, [
      "/home/alice/profiles/acc1/.local/bin",
      "/home/alice/profiles/acc1/bin",
    ]);

    // End-to-end Windows install/doctor/uninstall test with isolated USERPROFILE and host .local\bin on PATH
    if (IS_WIN) {
      const hostUser = path.join(tmpDir, "win-users", "Alice");
      const hostLocalBin = path.join(hostUser, ".local", "bin");
      const missingLocalBin = path.join(tmpDir, "win-users", "Ghost", ".local", "bin");
      const isolatedHome = path.join(hostUser, "AntigravityProfiles", "acc1");
      const pluginDir = path.join(tmpDir, "win-isolated-plugin");
      await fs.mkdir(hostLocalBin, { recursive: true });
      await fs.mkdir(isolatedHome, { recursive: true });

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        PATH: [
          missingLocalBin,
          hostLocalBin,
          path.dirname(process.execPath),
          process.env.SystemRoot
            ? path.join(process.env.SystemRoot, "System32")
            : "C:\\Windows\\System32",
        ].join(path.delimiter),
      };
      delete env.Path;
      delete env.GEMINI_HOME;
      delete env.ANTIGRAVITY_APP_DATA_DIR;
      const drive = path.parse(isolatedHome).root.replace(/[\\/]+$/, "");
      env.HOMEDRIVE = drive;
      env.HOMEPATH = isolatedHome.slice(drive.length);

      const installOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--target", pluginDir, "--bin-shim", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.ok(installOut.includes(`Installed bin shim(s) in ${hostLocalBin}:`));
      assert.ok(await fs.lstat(path.join(hostLocalBin, "agy-fast-mcp.cmd")));

      const doctorOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--target", pluginDir, "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(doctorOut, /Bin shims\s+: OK /);
      assert.ok(doctorOut.includes(hostLocalBin));

      const uninstallOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "uninstall", "--target", pluginDir, "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(uninstallOut, /Removed bin shim\(s\) from /);
      await assert.rejects(fs.lstat(path.join(hostLocalBin, "agy-fast-mcp.cmd")));
    }
  });

  it("renders hardened swarm-brief with --abs, absolute-path guidance, shim preference, outline cap, and PNG cap within 1 KB", () => {
    const entry = "/Users/alice/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs";
    for (const platform of ["win32", "linux"] as const) {
      const brief = helpers.renderSwarmBrief(null, entry, platform);
      assert.match(brief, /Worker CLI Tooling \(agy-fast --cli\)/);
      assert.match(brief, /agy-fast-mcp --cli/);
      assert.match(brief, /absolute paths/i);
      assert.match(brief, /--cli search --abs/);
      assert.match(brief, /--cli outline --abs/);
      assert.match(brief, />800-line/);
      assert.match(brief, /--cli edit --best-effort --from-file edits\.json/);
      assert.match(brief, /PNG/);
      assert.doesNotMatch(brief, /SessionStart|read_file|>150k/);
      assert.ok(
        Buffer.byteLength(brief, "utf8") <= 1024,
        `swarm-brief for ${platform} exceeded 1024 bytes (${Buffer.byteLength(brief, "utf8")}B)`,
      );
    }
  });
});
