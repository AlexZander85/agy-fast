import { build } from "esbuild";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");

const entrypoints = [
  {
    in: path.join(rootDir, "src", "mcp-server.ts"),
    out: path.join(distDir, "mcp-server.mjs"),
    banner: "#!/usr/bin/env node\n// agy-fast MCP Stdio Server (bundled zero-dependency ESM)\n",
    executable: true,
  },
  {
    in: path.join(rootDir, "src", "session-start.ts"),
    out: path.join(distDir, "session-start.mjs"),
    banner: "// agy-fast SessionStart Hook (bundled zero-dependency ESM)\n",
  },
  {
    in: path.join(rootDir, "src", "pre-tool-slim.ts"),
    out: path.join(distDir, "pre-tool-slim.mjs"),
    banner: "// agy-fast PreToolUse run_command Output Slimming Hook (bundled zero-dependency ESM)\n",
  },
  {
    in: path.join(rootDir, "src", "slim-runner.ts"),
    out: path.join(distDir, "slim-runner.mjs"),
    banner: "#!/usr/bin/env node\n// agy-fast Bounded Command Output Slimming Runner (bundled zero-dependency ESM)\n",
    executable: true,
  },
  {
    in: path.join(rootDir, "src", "pre-invocation-media.ts"),
    out: path.join(distDir, "pre-invocation-media.mjs"),
    banner: "// agy-fast PreInvocation Media Compression Hook (bundled zero-dependency ESM)\n",
  },
  {
    in: path.join(rootDir, "src", "pre-invocation-handoff.ts"),
    out: path.join(distDir, "pre-invocation-handoff.mjs"),
    banner: "// agy-fast PreInvocation Session Handoff Hook (bundled zero-dependency ESM)\n",
  },
  {
    in: path.join(rootDir, "src", "pre-invocation-idle-guard.ts"),
    out: path.join(distDir, "pre-invocation-idle-guard.mjs"),
    banner: "// agy-fast PreInvocation Idle-Wakeup Guard Hook (bundled zero-dependency ESM)\n",
  },
  {
    in: path.join(rootDir, "src", "pre-invocation-compact-anchor.ts"),
    out: path.join(distDir, "pre-invocation-compact-anchor.mjs"),
    banner: "// agy-fast PreInvocation Post-Compact Anchor Hook (bundled zero-dependency ESM)\n",
  },
  {
    in: path.join(rootDir, "src", "benchmark.ts"),
    out: path.join(distDir, "benchmark.mjs"),
    banner: "#!/usr/bin/env node\n// agy-fast Offline Transcript Benchmark CLI\n",
    executable: true,
  },
  {
    in: path.join(rootDir, "src", "updater.ts"),
    out: path.join(distDir, "updater.mjs"),
    banner: "#!/usr/bin/env node\n// agy-fast Background & CLI Auto-Updater (zero-dependency ESM)\n",
    executable: true,
  },
];

await fs.mkdir(distDir, { recursive: true });

for (const entry of entrypoints) {
  await build({
    entryPoints: [entry.in],
    outfile: entry.out,
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: false,
    sourcemap: false,
    legalComments: "none",
    banner: { js: entry.banner },
  });
  if (entry.executable && process.platform !== "win32") {
    await fs.chmod(entry.out, 0o755);
  }
  const stat = await fs.stat(entry.out);
  const rel = path.relative(rootDir, entry.out);
  console.log(`Built ${rel} (${(stat.size / 1024).toFixed(1)} KB)`);
}
