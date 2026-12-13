import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compressCommandOutput,
  createBoundedStreamCollector,
  DEFAULT_MAX_LOG_BYTES,
} from "./utils/command-slim.js";
import {
  ensureSafeCacheSubdir,
  isSpillEnabled,
  rotateSpillFiles,
} from "./utils/spill.js";

interface SlimSpec {
  version?: number;
  commandLine?: string;
}

function parseSpecArg(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--spec" && i + 1 < argv.length) {
      return argv[i + 1]!;
    }
    if (arg.startsWith("--spec=")) {
      return arg.slice("--spec=".length);
    }
  }
  return null;
}

/**
 * Wraps a Windows PowerShell command so UTF-8 encoding is enabled and exact
 * `$LASTEXITCODE` / `$?` exit semantics are preserved without `pwsh -Command`
 * collapsing native non-zero exit codes to `1`.
 */
export function buildWindowsPowerShellWrapperScript(commandLine: string): string {
  return [
    "$global:LASTEXITCODE = 0",
    "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    commandLine,
    "$__agy_ok = $?",
    "$__agy_ec = $LASTEXITCODE",
    "if (-not $__agy_ok) {",
    "  if ($null -ne $__agy_ec -and $__agy_ec -ne 0) { exit $__agy_ec }",
    "  exit 1",
    "}",
    "exit 0",
  ].join("\n");
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function allocateSpillTarget(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { spillDir: string; fileName: string; filePath: string } | null {
  if (!isSpillEnabled(env, platform)) return null;
  const spillDir = ensureSafeCacheSubdir("spills", env, platform);
  if (!spillDir) return null;
  const nowMs = Date.now();
  const randHex = crypto.randomBytes(6).toString("hex");
  const fileName = `spill-${nowMs}-run_command-${randHex}.txt`;
  return {
    spillDir,
    fileName,
    filePath: path.join(spillDir, fileName),
  };
}

function spawnShellCommand(
  commandLine: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  preferWindowsFallback = false,
): ChildProcess {
  if (platform === "win32") {
    const bin = preferWindowsFallback ? "powershell.exe" : "pwsh";
    const encoded = encodePowerShellCommand(buildWindowsPowerShellWrapperScript(commandLine));
    return spawn(
      bin,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
  }
  return spawn("/bin/sh", ["-c", commandLine], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runCommandWithCollector(
  commandLine: string,
  collector: ReturnType<typeof createBoundedStreamCollector>,
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<{ exitCode: number }> {
  return new Promise<{ exitCode: number }>((resolve) => {
    let activeChild: ChildProcess | null = null;
    let settled = false;

    const forwardSignal = (sig: NodeJS.Signals) => {
      if (activeChild && !activeChild.killed) {
        try {
          activeChild.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const onSigInt = () => forwardSignal("SIGINT");
    const onSigTerm = () => forwardSignal("SIGTERM");
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    const done = (exitCode: number) => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      resolve({ exitCode });
    };

    const launch = (useWindowsFallback: boolean) => {
      const child = spawnShellCommand(commandLine, cwd, env, platform, useWindowsFallback);
      activeChild = child;
      let sawFallback = false;

      child.stdout?.on("data", (chunk: Buffer) => {
        collector.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        collector.push(chunk);
      });

      child.on("error", (err: NodeJS.ErrnoException) => {
        if (platform === "win32" && !useWindowsFallback && err.code === "ENOENT") {
          sawFallback = true;
          launch(true);
          return;
        }
        collector.push(`agy-fast slim-runner failed to start shell: ${err.message}\n`);
        done(1);
      });

      child.on("close", (code, signal) => {
        if (sawFallback) return;
        const exitCode = code !== null ? code : signal ? 128 : 1;
        done(exitCode);
      });
    };

    launch(false);
  });
}

function flushStdoutAndExit(output: string, exitCode: number): void {
  let exited = false;
  const finish = () => {
    if (exited) return;
    exited = true;
    process.exit(exitCode);
  };
  const failsafe = setTimeout(finish, 300);
  failsafe.unref();
  process.stdout.on("error", finish);
  try {
    if (output.length === 0) {
      finish();
      return;
    }
    process.stdout.write(output, finish);
  } catch {
    finish();
  }
}

async function main(): Promise<void> {
  const specPath = parseSpecArg(process.argv.slice(2));
  if (!specPath) {
    process.stderr.write("agy-fast slim-runner: missing --spec <path>\n");
    process.exit(2);
    return;
  }

  let commandLine = "";
  try {
    const raw = fs.readFileSync(specPath, "utf8");
    const parsed = JSON.parse(raw) as SlimSpec;
    if (typeof parsed?.commandLine === "string" && parsed.commandLine.trim().length > 0) {
      commandLine = parsed.commandLine;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`agy-fast slim-runner: failed to read spec: ${msg}\n`);
    process.exit(2);
    return;
  } finally {
    // Delete temp spec file best-effort once read
    try {
      fs.unlinkSync(specPath);
    } catch {
      // ignore
    }
  }

  if (!commandLine) {
    process.stderr.write("agy-fast slim-runner: spec missing commandLine\n");
    process.exit(2);
    return;
  }

  const spillTarget = allocateSpillTarget();
  const collector = createBoundedStreamCollector({
    logFilePath: spillTarget?.filePath,
    maxLogBytes: DEFAULT_MAX_LOG_BYTES,
  });

  const { exitCode } = await runCommandWithCollector(commandLine, collector);
  const collected = collector.finish();

  const compressed = compressCommandOutput(collected.text, {
    logFilePath: collected.logFilePath,
    exitCode,
    origTotalBytes: collected.totalBytes,
    logCapHit: collected.logCapHit,
    maxLogBytes: DEFAULT_MAX_LOG_BYTES,
  });

  if (!compressed.slimmed) {
    if (spillTarget?.filePath) {
      try {
        fs.unlinkSync(spillTarget.filePath);
      } catch {
        // Best-effort cleanup of unused raw log file
      }
    }
    flushStdoutAndExit(compressed.text, exitCode);
    return;
  }

  if (spillTarget && collected.logFilePath) {
    rotateSpillFiles(spillTarget.spillDir, spillTarget.fileName);
  }

  const out = compressed.text.endsWith("\n") ? compressed.text : `${compressed.text}\n`;
  flushStdoutAndExit(out, exitCode);
}

function isBuiltRunnerEntrypoint(): boolean {
  try {
    return path.basename(fileURLToPath(import.meta.url)) === "slim-runner.mjs";
  } catch {
    return false;
  }
}

if (isBuiltRunnerEntrypoint()) {
  void main();
}
