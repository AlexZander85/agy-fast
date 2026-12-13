import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isCommandSlimEnabled, shouldSlimCommand } from "./utils/command-slim.js";
import { ensureSafeCacheSubdir } from "./utils/spill.js";

const MAX_STDIN_BYTES = 256 * 1024;
const SPEC_TTL_MS = 24 * 60 * 60 * 1000;
const SPEC_CLEANUP_SCAN_CAP = 200;
const SPEC_FILENAME_RE = /^spec-\d+-[0-9a-f]+\.json$/;
const UNSAFE_CONTROL_CHAR_RE = /[\0\r\n]/;

export interface PreToolSlimDecision {
  decision: "allow";
  overwrite?: Record<string, string>;
}

export interface ProcessPreToolSlimOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeExecPath?: string;
  slimRunnerPath?: string;
  specDir?: string;
  verifyRunnerExists?: boolean;
  nowMs?: number;
}

const ALLOW_ONLY: PreToolSlimDecision = { decision: "allow" };

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function extractToolInvocation(
  payload: Record<string, unknown>,
): { toolName: string; args: Record<string, unknown> } | null {
  const toolCall = isPlainObject(payload.toolCall)
    ? payload.toolCall
    : isPlainObject(payload.tool_call)
      ? payload.tool_call
      : null;

  if (toolCall) {
    const toolName =
      typeof toolCall.name === "string"
        ? toolCall.name
        : typeof toolCall.toolName === "string"
          ? toolCall.toolName
          : typeof toolCall.tool_name === "string"
            ? toolCall.tool_name
            : "";
    const args = isPlainObject(toolCall.args)
      ? toolCall.args
      : isPlainObject(toolCall.arguments)
        ? toolCall.arguments
        : null;
    if (toolName && args) {
      return { toolName, args };
    }
  }

  const topToolName =
    typeof payload.toolName === "string"
      ? payload.toolName
      : typeof payload.tool_name === "string"
        ? payload.tool_name
        : "";
  const topArgs = isPlainObject(payload.args)
    ? payload.args
    : isPlainObject(payload.toolInput)
      ? payload.toolInput
      : isPlainObject(payload.tool_input)
        ? payload.tool_input
        : null;
  if (topToolName && topArgs) {
    return { toolName: topToolName, args: topArgs };
  }

  return null;
}

function extractCommandField(
  args: Record<string, unknown>,
): { cmdKey: string; commandLine: string } | null {
  for (const key of ["CommandLine", "commandLine", "command"] as const) {
    const val = args[key];
    if (typeof val === "string") {
      return { cmdKey: key, commandLine: val };
    }
  }
  return null;
}

function cleanupStaleSpecFiles(specDir: string, nowMs: number): void {
  try {
    const names = fs.readdirSync(specDir);
    const cutoffMs = nowMs - SPEC_TTL_MS;
    const limit = Math.min(names.length, SPEC_CLEANUP_SCAN_CAP);
    for (let i = 0; i < limit; i++) {
      const name = names[i]!;
      if (!SPEC_FILENAME_RE.test(name)) continue;
      const fullPath = path.join(specDir, name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.mtimeMs < cutoffMs) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // Best-effort cleanup
      }
    }
  } catch {
    // Fail-open: never block hook execution on cleanup errors
  }
}

function writeExclusiveSpecFile(
  specDir: string,
  commandLine: string,
  nowMs: number,
  platform: NodeJS.Platform,
): string | null {
  const payload = JSON.stringify({
    version: 1,
    commandLine,
    createdAt: nowMs,
  });

  for (let attempt = 0; attempt < 3; attempt++) {
    const randHex = crypto.randomBytes(6).toString("hex");
    const fileName = `spec-${nowMs}-${randHex}.json`;
    const filePath = path.join(specDir, fileName);
    let fd: number | undefined;
    try {
      fd = fs.openSync(filePath, "wx", 0o600);
      fs.writeFileSync(fd, payload, "utf8");
      if (platform !== "win32") {
        fs.fchmodSync(fd, 0o600);
      }
      fs.closeSync(fd);
      fd = undefined;
      return filePath;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
        fd = undefined;
        try {
          fs.unlinkSync(filePath);
        } catch {
          // ignore partial cleanup error
        }
      }
      if (code === "EEXIST") continue;
      return null;
    }
  }
  return null;
}

function quoteShellArg(arg: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    // PowerShell double-quoted strings expand `$` and `` ` ``; fall back to single quotes when present.
    if (/[`"$]/.test(arg)) {
      return `'${arg.replace(/'/g, "''")}'`;
    }
    return `"${arg}"`;
  }
  if (/["$`\\]/.test(arg)) {
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }
  return `"${arg}"`;
}

function formatWrappedCommand(
  nodeExec: string,
  slimRunnerPath: string,
  specPath: string,
  platform: NodeJS.Platform,
): string | null {
  if (
    UNSAFE_CONTROL_CHAR_RE.test(nodeExec) ||
    UNSAFE_CONTROL_CHAR_RE.test(slimRunnerPath) ||
    UNSAFE_CONTROL_CHAR_RE.test(specPath)
  ) {
    return null;
  }
  const qNode = quoteShellArg(nodeExec, platform);
  const qRunner = quoteShellArg(slimRunnerPath, platform);
  const qSpec = quoteShellArg(specPath, platform);
  // PowerShell treats a leading quoted path as a string literal unless invoked via `&`.
  if (platform === "win32") {
    return `& ${qNode} ${qRunner} --spec ${qSpec}`;
  }
  return `${qNode} ${qRunner} --spec ${qSpec}`;
}

/**
 * Pure PreToolUse decision handler (exported for unit tests).
 * Fails open with `{ decision: "allow" }` on any non-matching or invalid input.
 */
export function processPreToolSlim(
  payload: unknown,
  opts: ProcessPreToolSlimOptions = {},
): PreToolSlimDecision {
  try {
    if (!isPlainObject(payload)) return ALLOW_ONLY;

    const hookEvent =
      typeof payload.hookEventName === "string"
        ? payload.hookEventName
        : typeof payload.hook_event_name === "string"
          ? payload.hook_event_name
          : "";
    if (hookEvent && hookEvent !== "PreToolUse" && hookEvent !== "pre_tool_use") {
      return ALLOW_ONLY;
    }

    const invocation = extractToolInvocation(payload);
    if (!invocation || invocation.toolName !== "run_command") {
      return ALLOW_ONLY;
    }

    const env = opts.env ?? process.env;
    const platform = opts.platform ?? process.platform;
    if (!isCommandSlimEnabled(env, platform)) {
      return ALLOW_ONLY;
    }

    const cmdField = extractCommandField(invocation.args);
    if (!cmdField) return ALLOW_ONLY;

    if (!shouldSlimCommand(cmdField.commandLine, invocation.args)) {
      return ALLOW_ONLY;
    }

    const nodeExec = opts.nodeExecPath ?? process.execPath;
    const slimRunnerPath =
      opts.slimRunnerPath ??
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "slim-runner.mjs");
    const shouldVerifyRunner = opts.verifyRunnerExists ?? !opts.slimRunnerPath;
    if (shouldVerifyRunner && !fs.existsSync(slimRunnerPath)) {
      return ALLOW_ONLY;
    }

    const nowMs =
      opts.nowMs !== undefined && Number.isFinite(opts.nowMs)
        ? Math.max(0, Math.trunc(opts.nowMs))
        : Date.now();

    let specDir: string | null = null;
    if (opts.specDir) {
      fs.mkdirSync(opts.specDir, { recursive: true, mode: 0o700 });
      specDir = opts.specDir;
    } else {
      specDir = ensureSafeCacheSubdir("slim-specs", env, platform);
    }
    if (!specDir) return ALLOW_ONLY;

    const specPath = writeExclusiveSpecFile(specDir, cmdField.commandLine, nowMs, platform);
    if (!specPath) return ALLOW_ONLY;

    cleanupStaleSpecFiles(specDir, nowMs);

    const wrapped = formatWrappedCommand(nodeExec, slimRunnerPath, specPath, platform);
    if (!wrapped) {
      try {
        fs.unlinkSync(specPath);
      } catch {
        // ignore cleanup error
      }
      return ALLOW_ONLY;
    }

    return {
      decision: "allow",
      overwrite: {
        [cmdField.cmdKey]: wrapped,
      },
    };
  } catch {
    return ALLOW_ONLY;
  }
}

async function readStdin(timeoutMs = 1500): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const endsWithCloseBrace = (buf: Buffer): boolean => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i]!;
        if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
        return b === 0x7d;
      }
      return false;
    };

    const hasCompleteJsonObject = (): boolean => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text) as unknown;
        return isPlainObject(parsed);
      } catch {
        return false;
      }
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const remaining = MAX_STDIN_BYTES - totalBytes;
      if (remaining <= 0) {
        finish();
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        finish();
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
        if (endsWithCloseBrace(buf) && hasCompleteJsonObject()) {
          finish();
        }
      }
    };

    const onEnd = () => finish();
    const onError = () => finish();
    const ignoreLateError = () => {};

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onEnd);
      process.stdin.off("error", onError);
      process.stdin.on("error", ignoreLateError);
      process.stdin.pause();
      if (typeof (process.stdin as { unref?: () => void }).unref === "function") {
        (process.stdin as { unref: () => void }).unref();
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref();

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onEnd);
    process.stdin.on("error", onError);
  });
}

function writeAndExit(payload: string): void {
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  const failsafe = setTimeout(done, 150);
  failsafe.unref();
  process.stdout.on("error", done);
  try {
    process.stdout.write(payload, done);
  } catch {
    done();
  }
}

async function main(): Promise<void> {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit('{"decision":"allow"}\n');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      writeAndExit('{"decision":"allow"}\n');
      return;
    }
    const decision = processPreToolSlim(parsed);
    writeAndExit(`${JSON.stringify(decision)}\n`);
  } catch {
    writeAndExit('{"decision":"allow"}\n');
  }
}

function isBuiltHookEntrypoint(): boolean {
  try {
    return path.basename(fileURLToPath(import.meta.url)) === "pre-tool-slim.mjs";
  } catch {
    return false;
  }
}

if (isBuiltHookEntrypoint()) {
  void main();
}
