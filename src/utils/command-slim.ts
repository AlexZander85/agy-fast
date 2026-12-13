import fs from "node:fs";
import path from "node:path";
import { compactFailureWithErrorAnchors } from "./failure-anchors.js";
import { tryCrushStructuredJson } from "./json-crusher.js";
import {
  normalizeTerminalOutput,
  sliceSafeChars,
  sliceUtf8Bytes,
  truncateHeadTailWithByteNotice,
} from "./output-filter.js";
import { scrubPemPrivateKeys } from "./output-pem-filter.js";
import { formatSpillByteSize, readCacheConfigFlag } from "./spill.js";

export const DEFAULT_SLIM_THRESHOLD_BYTES = 8_500;
export const DEFAULT_SLIM_MAX_OUTPUT_BYTES = 7_600;
export const DEFAULT_MAX_LINE_CHARS = 4_000;
export const DEFAULT_MAX_LOG_BYTES = 16 * 1024 * 1024;
export const DEFAULT_HEAD_CAP_BYTES = 1024 * 1024;
export const DEFAULT_TAIL_CAP_BYTES = 1024 * 1024;

const DISABLED_VALUES = new Set(["0", "off", "false", "no"]);

function getEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

/**
 * Checks whether PreToolUse `run_command` output slimming is enabled.
 * Enabled by default; disabled via `AGY_FAST_SLIM_RUN_COMMAND=0|off|false|no`
 * or `slimRunCommand: false` in `~/.gemini/cache/agy-fast/config.json`.
 */
export function isCommandSlimEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const raw = getEnvValue(env, "AGY_FAST_SLIM_RUN_COMMAND", platform)
    ?.trim()
    .toLowerCase();
  if (raw) {
    return !DISABLED_VALUES.has(raw);
  }
  const configFlag = readCacheConfigFlag("slimRunCommand", env, platform);
  return configFlag !== null ? configFlag : true;
}

const ALREADY_WRAPPED_RE = /\b(?:slim-runner|pre-tool-slim)\.mjs\b/i;

const INTERACTIVE_OR_TTY_BINS = new Set([
  "vim",
  "nvim",
  "nano",
  "less",
  "more",
  "top",
  "htop",
  "ssh",
  "scp",
  "sftp",
  "su",
  "sudo",
  "watch",
  "tmux",
  "screen",
]);

const DESTRUCTIVE_BINS = new Set(["format", "shutdown", "reboot"]);

const WRAPPER_PREFIX_BINS = new Set(["env", "command", "nohup", "time", "nice"]);

const NOISY_PACKAGE_SUBCOMMANDS = new Set([
  "test",
  "t",
  "install",
  "i",
  "ci",
  "audit",
  "ls",
  "list",
  "outdated",
]);

const NOISY_SCRIPT_NAME_RE =
  /(?:^|[:_-])(?:test|build|lint|check|typecheck|e2e|bench|compile|verify|coverage)(?:$|[:_-])/i;

const NOISY_NPX_BINS = new Set([
  "tsc",
  "eslint",
  "vitest",
  "jest",
  "playwright",
  "vite",
  "webpack",
  "next",
  "turbo",
]);

const NOISY_DIRECT_BINS = new Set([
  "pytest",
  "mvn",
  "gradle",
  "gradlew",
  "make",
  "cmake",
  "tsc",
  "eslint",
  "vitest",
  "jest",
  "rg",
  "grep",
  "findstr",
  "select-string",
  "find",
  "fd",
  "tree",
  "awk",
  "sed",
  "curl",
  "invoke-restmethod",
  "invoke-webrequest",
]);

/**
 * Splits a shell command line on top-level unquoted statement separators
 * (`&&`, `||`, `;`, `\r`, `\n`).
 */
function splitShellStatements(commandLine: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i]!;
    const next = commandLine[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if ((ch === "\\" || ch === "`") && next !== undefined) {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      i++;
      continue;
    }

    if (ch === ";" || ch === "\n" || ch === "\r") {
      const seg = commandLine.slice(start, i).trim();
      if (seg) segments.push(seg);
      start = i + 1;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      const seg = commandLine.slice(start, i).trim();
      if (seg) segments.push(seg);
      i++;
      start = i + 1;
    }
  }

  const tail = commandLine.slice(start).trim();
  if (tail) segments.push(tail);
  return segments;
}

/**
 * Splits a single shell statement into unquoted pipeline stages (`|`, never `||`).
 */
function splitPipelineStages(statement: string): string[] {
  const stages: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < statement.length; i++) {
    const ch = statement[i]!;
    const next = statement[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if ((ch === "\\" || ch === "`") && next !== undefined) {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      i++;
      continue;
    }

    if (ch === "|") {
      if (next === "|") {
        i++;
        continue;
      }
      const stage = statement.slice(start, i).trim();
      if (stage) stages.push(stage);
      start = i + 1;
    }
  }

  const tail = statement.slice(start).trim();
  if (tail) stages.push(tail);
  return stages;
}

/** Tokenizes a shell stage preserving quoted strings as single tokens (unquoted). */
function tokenizeStage(stage: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i]!;
    const next = stage[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") {
          cur += "'";
          i++;
        } else {
          quote = null;
        }
      } else {
        cur += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && (next === '"' || next === "\\")) {
        cur += next;
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }

  if (inToken) tokens.push(cur);
  return tokens;
}

function normalizeBinName(token: string): string {
  const stripped = token.replace(/^["']|["']$/g, "");
  const base = path.win32.basename(stripped.replace(/\//g, "\\"));
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1|sh)$/, "");
}

function parseLeadingCommand(stage: string): { bin: string; rest: string[] } | null {
  const rawTokens = tokenizeStage(stage);
  let idx = 0;

  // Strip leading PowerShell call operator `&`, subshell parens, env vars, and benign wrappers
  while (idx < rawTokens.length) {
    let tok = rawTokens[idx]!;
    if (tok === "&" || tok === "." || tok === "(") {
      idx++;
      continue;
    }
    if (tok.startsWith("(") && tok.length > 1) {
      tok = tok.slice(1);
      rawTokens[idx] = tok;
    }
    // POSIX `FOO=bar` assignment
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    const lower = normalizeBinName(tok);
    if (WRAPPER_PREFIX_BINS.has(lower)) {
      idx++;
      // Skip wrapper flags (e.g. `env -i`, `nice -n 10`)
      while (idx < rawTokens.length && rawTokens[idx]!.startsWith("-")) {
        idx++;
      }
      continue;
    }
    break;
  }

  if (idx >= rawTokens.length) return null;
  const bin = normalizeBinName(rawTokens[idx]!);
  if (!bin) return null;
  return { bin, rest: rawTokens.slice(idx + 1) };
}

function extractGitSubcommand(rest: string[]): { sub: string; subArgs: string[] } | null {
  let i = 0;
  while (i < rest.length) {
    const tok = rest[i]!;
    if (!tok.startsWith("-")) {
      return { sub: tok.toLowerCase(), subArgs: rest.slice(i + 1) };
    }
    if (tok === "-C" || tok === "-c" || tok === "--git-dir" || tok === "--work-tree") {
      i += 2;
      continue;
    }
    i++;
  }
  return null;
}

function isStageInteractiveOrDestructive(stage: string): boolean {
  const parsed = parseLeadingCommand(stage);
  if (!parsed) return false;
  const { bin, rest } = parsed;

  if (INTERACTIVE_OR_TTY_BINS.has(bin) || DESTRUCTIVE_BINS.has(bin)) {
    return true;
  }

  // `rm -rf` / `rm -fr` / `rm -r -f` / `rm --recursive --force`
  if (bin === "rm") {
    let hasR = false;
    let hasF = false;
    for (const arg of rest) {
      if (arg === "--recursive") hasR = true;
      else if (arg === "--force") hasF = true;
      else if (arg.startsWith("-") && !arg.startsWith("--")) {
        if (/[rR]/.test(arg)) hasR = true;
        if (/f/.test(arg)) hasF = true;
      }
    }
    if (hasR && hasF) return true;
  }

  // `Remove-Item ... -Recurse`
  if (bin === "remove-item" || bin === "ri") {
    if (rest.some((a) => /^-(?:recurse|r)$/i.test(a))) return true;
  }

  // `del /s|q|f`
  if (bin === "del" || bin === "erase") {
    if (rest.some((a) => /^\/[sqf]$/i.test(a))) return true;
  }

  // `git push --force|-f`, `git reset --hard`, `git clean -f`
  if (bin === "git") {
    const gitCmd = extractGitSubcommand(rest);
    if (gitCmd) {
      const { sub, subArgs } = gitCmd;
      if (
        sub === "push" &&
        subArgs.some((a) => a === "--force" || a === "--force-with-lease" || a === "-f")
      ) {
        return true;
      }
      if (sub === "reset" && subArgs.some((a) => a === "--hard")) {
        return true;
      }
      if (
        sub === "clean" &&
        subArgs.some(
          (a) => a === "--force" || (a.startsWith("-") && !a.startsWith("--") && /f/.test(a)),
        )
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Returns true ONLY for explicitly BYTE-bounded or count-only final pipe stages:
 * `| head -c N`, `| tail -c N`, `| wc ...`, `| Measure-Object ...`.
 * NEVER skips line-only pipes (`head -n`, `tail -n`, `Select-Object -First/-Last`).
 */
function isByteBoundedOrCountOnlyPipeStage(stage: string): boolean {
  const parsed = parseLeadingCommand(stage);
  if (!parsed) return false;
  const { bin, rest } = parsed;

  if (bin === "wc" || bin === "measure-object") {
    return true;
  }

  if (bin === "head" || bin === "tail") {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === "-c" || arg === "--bytes") {
        const next = rest[i + 1];
        // Exclude `tail -c +N` which streams from byte N to unbounded EOF
        if (next && /^\d+[a-zA-Z]*$/.test(next)) {
          return true;
        }
      } else if (/^-c\d+[a-zA-Z]*$/.test(arg)) {
        return true;
      } else if (/^--bytes=\d+[a-zA-Z]*$/.test(arg)) {
        return true;
      }
    }
  }

  return false;
}

function isShortBoundedGitOrHttpStage(stage: string): boolean {
  const parsed = parseLeadingCommand(stage);
  if (!parsed) return false;
  const { bin, rest } = parsed;

  if (bin === "git") {
    const gitCmd = extractGitSubcommand(rest);
    if (!gitCmd || (gitCmd.sub !== "log" && gitCmd.sub !== "diff")) return false;
    const { subArgs } = gitCmd;
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (
        a === "--stat" ||
        a === "--shortstat" ||
        a === "--name-only" ||
        a === "--name-status"
      ) {
        return true;
      }
      if (a === "-n" || a === "--max-count") {
        const next = subArgs[i + 1];
        if (next && /^[1-9]$/.test(next)) return true;
      }
      if (/^-n[1-9]$/.test(a) || /^--max-count=[1-9]$/.test(a)) {
        return true;
      }
    }
    return false;
  }

  if (bin === "curl") {
    return rest.some((a) => a === "-I" || a === "--head");
  }

  return false;
}

function isNoisyStage(stage: string): boolean {
  const parsed = parseLeadingCommand(stage);
  if (!parsed) return false;
  const { bin, rest } = parsed;

  if (NOISY_DIRECT_BINS.has(bin)) {
    return true;
  }

  if (bin === "npm" || bin === "pnpm" || bin === "yarn") {
    const sub = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    if (!sub) return false;
    if (NOISY_PACKAGE_SUBCOMMANDS.has(sub)) return true;
    if (sub === "run" || sub === "run-script") {
      const subIdx = rest.findIndex((a) => !a.startsWith("-"));
      const scriptName = rest.slice(subIdx + 1).find((a) => !a.startsWith("-"));
      return Boolean(scriptName && NOISY_SCRIPT_NAME_RE.test(scriptName));
    }
    if ((bin === "pnpm" || bin === "yarn") && NOISY_SCRIPT_NAME_RE.test(sub)) {
      return true;
    }
    return false;
  }

  if (bin === "npx") {
    let i = 0;
    while (i < rest.length && rest[i]!.startsWith("-")) {
      if (rest[i] === "-p" || rest[i] === "--package") i += 2;
      else i++;
    }
    const target = rest[i] ? normalizeBinName(rest[i]!) : "";
    return NOISY_NPX_BINS.has(target);
  }

  if (/^python(?:3(?:\.\d+)?)?$|^py$/.test(bin)) {
    if (rest.length === 0) return false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "-m") {
        const mod = rest[i + 1]?.toLowerCase();
        return mod === "pytest" || mod === "unittest";
      }
      if (a === "-c" || a === "-V" || a === "--version" || a === "-h" || a === "--help") {
        return false;
      }
      if (a.startsWith("-")) {
        if (a === "-W" || a === "-X") i++;
        continue;
      }
      // `python <script>`
      return true;
    }
    return false;
  }

  if (bin === "pip" || bin === "pip3") {
    const sub = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    return sub === "install" || sub === "list" || sub === "freeze" || sub === "check";
  }

  if (bin === "uv") {
    const sub = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    return sub === "pip" || sub === "sync" || sub === "run";
  }

  if (bin === "cargo") {
    const sub = rest.find((a) => !a.startsWith("-") && !a.startsWith("+"))?.toLowerCase();
    return sub === "test" || sub === "build" || sub === "check" || sub === "clippy";
  }

  if (bin === "go") {
    const sub = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    return sub === "test" || sub === "build" || sub === "vet";
  }

  if (bin === "dotnet") {
    const sub = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    return sub === "test" || sub === "build";
  }

  if (bin === "docker") {
    const sub = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    return sub === "logs" || sub === "build";
  }

  if (bin === "kubectl") {
    const sub = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    return sub === "logs";
  }

  if (bin === "git") {
    const gitCmd = extractGitSubcommand(rest);
    return Boolean(
      gitCmd &&
        (gitCmd.sub === "log" ||
          gitCmd.sub === "diff" ||
          gitCmd.sub === "show" ||
          gitCmd.sub === "grep"),
    );
  }

  if (bin === "get-childitem" || bin === "gci") {
    return rest.some((a) => /^-(?:recurse|r)$/i.test(a));
  }

  if (bin === "cat" || bin === "type" || bin === "get-content" || bin === "gc") {
    return rest.some((a) => a.length > 0 && !a.startsWith("-"));
  }

  return false;
}

/**
 * Decides whether a `run_command` invocation should be wrapped by the bounded
 * output slimmer.
 */
export function shouldSlimCommand(
  commandLine: string,
  args?: Record<string, unknown>,
): boolean {
  if (args?.IsDaemon === true || args?.isDaemon === true) return false;
  if (typeof commandLine !== "string") return false;
  const trimmed = commandLine.trim();
  if (trimmed.length < 4 || trimmed.length > 8_000) return false;
  if (ALREADY_WRAPPED_RE.test(trimmed)) return false;

  const statements = splitShellStatements(trimmed);
  if (statements.length === 0) return false;

  let anyNoisyUnbounded = false;

  for (const stmt of statements) {
    const stages = splitPipelineStages(stmt);
    if (stages.length === 0) continue;

    for (const stage of stages) {
      if (isStageInteractiveOrDestructive(stage)) {
        return false;
      }
    }

    // Skip statements whose final pipe stage explicitly caps output BYTES or returns counts only.
    // Line-only pipes (`head -n`, `tail -n`, `Select-Object -First/-Last`) are intentionally NOT skipped.
    if (stages.length > 1 && isByteBoundedOrCountOnlyPipeStage(stages[stages.length - 1]!)) {
      continue;
    }

    // Skip short bounded git/http commands (e.g., `git log --stat`, `git log -n 5`, `curl -I`)
    if (stages.length === 1 && isShortBoundedGitOrHttpStage(stages[0]!)) {
      continue;
    }

    if (stages.some((stage) => isNoisyStage(stage))) {
      anyNoisyUnbounded = true;
    }
  }

  return anyNoisyUnbounded;
}

/**
 * Truncates runaway single lines (e.g. minified JSON/bundles) cleanly with a
 * deterministic character-count marker.
 */
export function truncateLongLine(
  line: string,
  maxChars: number = DEFAULT_MAX_LINE_CHARS,
): string {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : DEFAULT_MAX_LINE_CHARS;
  if (line.length <= limit) return line;
  const suffix = `... [line truncated from ${line.length} chars]`;
  if (limit <= suffix.length) {
    return sliceSafeChars(line, limit);
  }
  return `${sliceSafeChars(line, limit - suffix.length)}${suffix}`;
}

export interface BoundedStreamCollectorOptions {
  logFilePath?: string;
  maxLogBytes?: number;
  headCapBytes?: number;
  tailCapBytes?: number;
}

export interface CollectedStreamResult {
  text: string;
  totalBytes: number;
  diskWrittenBytes: number;
  logCapHit: boolean;
  logFilePath?: string;
  overflowedMemory: boolean;
}

export interface BoundedStreamCollector {
  push(chunk: Buffer | string): void;
  finish(): CollectedStreamResult;
}

function stripTrailingIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  const minIdx = Math.max(0, buf.length - 4);
  while (i >= minIdx && (buf[i]! & 0xc0) === 0x80) {
    i--;
  }
  if (i < minIdx) return buf;
  const lead = buf[i]!;
  if ((lead & 0x80) === 0) return buf;
  let expectedLen = 0;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf;
  return buf.length - i < expectedLen ? buf.subarray(0, i) : buf;
}

function stripLeadingUtf8Continuations(buf: Buffer): Buffer {
  let i = 0;
  const maxSkip = Math.min(buf.length, 4);
  while (i < maxSkip && (buf[i]! & 0xc0) === 0x80) {
    i++;
  }
  return i > 0 ? buf.subarray(i) : buf;
}

/**
 * Streams raw command output sequentially to disk up to a hard `maxLogBytes` cap
 * (default 16 MB), then closes the fd and only counts bytes to prevent SSD write
 * amplification. Simultaneously maintains bounded in-memory head + rolling tail
 * buffers so RAM stays strictly capped regardless of total output size.
 */
export function createBoundedStreamCollector(
  options: BoundedStreamCollectorOptions = {},
): BoundedStreamCollector {
  const logFilePath = options.logFilePath;
  const maxLogBytes =
    options.maxLogBytes !== undefined && Number.isFinite(options.maxLogBytes) && options.maxLogBytes > 0
      ? Math.trunc(options.maxLogBytes)
      : DEFAULT_MAX_LOG_BYTES;
  const headCapBytes =
    options.headCapBytes !== undefined && Number.isFinite(options.headCapBytes) && options.headCapBytes >= 0
      ? Math.trunc(options.headCapBytes)
      : DEFAULT_HEAD_CAP_BYTES;
  const tailCapBytes =
    options.tailCapBytes !== undefined && Number.isFinite(options.tailCapBytes) && options.tailCapBytes >= 0
      ? Math.trunc(options.tailCapBytes)
      : DEFAULT_TAIL_CAP_BYTES;

  let totalBytes = 0;
  let diskWrittenBytes = 0;
  let logCapHit = false;
  let diskError = false;
  let fd: number | null = null;
  let finished = false;
  let cachedResult: CollectedStreamResult | null = null;

  const headChunks: Buffer[] = [];
  let headBytes = 0;
  let tailChunks: Buffer[] = [];
  let tailBytes = 0;
  let overflowedMemory = false;

  const closeDisk = (): void => {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
      fd = null;
    }
  };

  const ensureDiskOpen = (): boolean => {
    if (!logFilePath || diskError) return false;
    if (fd !== null) return true;
    try {
      try {
        const st = fs.lstatSync(logFilePath);
        if (st.isSymbolicLink()) {
          diskError = true;
          return false;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          diskError = true;
          return false;
        }
      }
      const noFollow =
        process.platform !== "win32" && typeof fs.constants.O_NOFOLLOW === "number"
          ? fs.constants.O_NOFOLLOW
          : 0;
      fd = fs.openSync(
        logFilePath,
        fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC | noFollow,
        0o600,
      );
      if (process.platform !== "win32") {
        try {
          fs.fchmodSync(fd, 0o600);
        } catch {
          // Best-effort permission hardening
        }
      }
      return true;
    } catch {
      diskError = true;
      closeDisk();
      return false;
    }
  };

  const writeBufferToFd = (buf: Buffer): boolean => {
    if (fd === null) return false;
    try {
      let offset = 0;
      while (offset < buf.length) {
        const written = fs.writeSync(fd, buf, offset, buf.length - offset);
        if (written <= 0) break;
        offset += written;
      }
      diskWrittenBytes += offset;
      return offset === buf.length;
    } catch {
      diskError = true;
      closeDisk();
      return false;
    }
  };

  const pushTail = (slice: Buffer): void => {
    if (slice.length === 0) return;
    if (tailCapBytes <= 0) {
      overflowedMemory = true;
      return;
    }
    if (slice.length >= tailCapBytes) {
      if (tailBytes > 0 || slice.length > tailCapBytes) {
        overflowedMemory = true;
      }
      tailChunks = [Buffer.from(slice.subarray(slice.length - tailCapBytes))];
      tailBytes = tailCapBytes;
      return;
    }
    tailChunks.push(Buffer.from(slice));
    tailBytes += slice.length;
    while (tailBytes > tailCapBytes && tailChunks.length > 0) {
      overflowedMemory = true;
      const excess = tailBytes - tailCapBytes;
      const first = tailChunks[0]!;
      if (first.length <= excess) {
        tailChunks.shift();
        tailBytes -= first.length;
      } else {
        tailChunks[0] = first.subarray(excess);
        tailBytes -= excess;
      }
    }
  };

  return {
    push(chunk: Buffer | string): void {
      if (finished) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (buf.length === 0) return;

      totalBytes += buf.length;

      // 1. Sequential disk stream with hard SSD write-amplification cap
      if (logFilePath && !logCapHit && !diskError) {
        const remaining = maxLogBytes - diskWrittenBytes;
        if (remaining <= 0) {
          logCapHit = true;
          closeDisk();
        } else if (ensureDiskOpen()) {
          if (buf.length <= remaining) {
            writeBufferToFd(buf);
          } else {
            writeBufferToFd(buf.subarray(0, remaining));
            logCapHit = true;
            closeDisk();
          }
        }
      }

      // 2. Bounded in-memory head + rolling tail
      if (headBytes < headCapBytes) {
        const take = Math.min(buf.length, headCapBytes - headBytes);
        headChunks.push(Buffer.from(buf.subarray(0, take)));
        headBytes += take;
        if (take < buf.length) {
          pushTail(buf.subarray(take));
        }
      } else {
        pushTail(buf);
      }
    },

    finish(): CollectedStreamResult {
      if (finished && cachedResult) return cachedResult;
      finished = true;
      closeDisk();

      let text: string;
      if (!overflowedMemory) {
        text = Buffer.concat([...headChunks, ...tailChunks], headBytes + tailBytes).toString("utf8");
      } else {
        const headBuf = stripTrailingIncompleteUtf8(Buffer.concat(headChunks, headBytes));
        const tailBuf = stripLeadingUtf8Continuations(Buffer.concat(tailChunks, tailBytes));
        const omittedBytes = Math.max(1, totalBytes - headBytes - tailBytes);
        const headText = headBuf.toString("utf8");
        const tailText = tailBuf.toString("utf8");
        const gap = `\n... [${formatSpillByteSize(omittedBytes)} middle output streamed to log] ...\n`;
        text = `${headText}${gap}${tailText}`;
      }

      cachedResult = {
        text,
        totalBytes,
        diskWrittenBytes,
        logCapHit,
        logFilePath: !diskError && diskWrittenBytes > 0 ? logFilePath : undefined,
        overflowedMemory,
      };
      return cachedResult;
    },
  };
}

const BENIGN_ZERO_COUNT_RE =
  /\b(?:0|no)\s+(?:errors?|warnings?|fail(?:ed|ures?|ing)?)(?:\(s\))?(?=$|[\s,;.)\]|])|\b(?:errors?|warnings?|failures?|failed|failing)\s*(?:(?::|=)\s*0(?=$|[\s,;.)\]|])|\(\s*0\s*\))/gi;

const HIGH_SIGNAL_LINE_RE =
  /(?:\berr!|\b(?:errors?|fail(?:ed|ing|ure|ures)?|warns?|warnings?|exceptions?|tracebacks?|panics?|fatals?|assertions?|syntaxerror|typeerror|referenceerror|ts\d{4}|e\d{4}|cannot find|not found|timed out|timeout|oom|out of memory|sigkill|sigsegv|sigabrt|denied|refused)\b|^\s*(?:not ok\b|[✖✕✘✗×]\s+\S|E\s{2,}\S)|caused by:|compilation error|<<<\s*(?:failure|error))/i;

function isHighSignalLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  const cleaned = trimmed.replace(BENIGN_ZERO_COUNT_RE, " ");
  return HIGH_SIGNAL_LINE_RE.test(cleaned);
}

function formatCapLabel(maxLogBytes: number): string {
  if (maxLogBytes >= 1024 * 1024 && maxLogBytes % (1024 * 1024) === 0) {
    return `${maxLogBytes / (1024 * 1024)}MB`;
  }
  return formatSpillByteSize(maxLogBytes).replace(/\s+/g, "");
}

function buildSlimFooter(params: {
  origBytes: number;
  slimBytes: number;
  exitCode: number;
  logFilePath?: string;
  logCapHit?: boolean;
  maxLogBytes: number;
}): string {
  const savedPct =
    params.origBytes > 0
      ? Math.max(0, Math.min(99, Math.round((1 - params.slimBytes / params.origBytes) * 100)))
      : 0;
  const logPart = params.logFilePath ? ` | full log: ${params.logFilePath}` : "";
  const capPart = params.logCapHit ? ` | ssd-cap ${formatCapLabel(params.maxLogBytes)} reached` : "";
  return `[agy-fast slim: ${formatSpillByteSize(params.origBytes)} -> ${formatSpillByteSize(params.slimBytes)} (saved ${savedPct}%, exit=${params.exitCode})${logPart}${capPart}]`;
}

export interface CompressCommandOutputOptions {
  logFilePath?: string;
  exitCode: number;
  origTotalBytes?: number;
  logCapHit?: boolean;
  maxLogBytes?: number;
  thresholdBytes?: number;
  maxOutputBytes?: number;
  maxLineChars?: number;
}

export interface CompressCommandOutputResult {
  text: string;
  slimmed: boolean;
  origBytes: number;
  slimBytes: number;
}

/**
 * Compresses noisy `run_command` output to stay strictly within `<= 7600` UTF-8 bytes
 * (head + middle high-signal errors/warnings + tail + concise 1-line footer),
 * while passing through small outputs (`<= thresholdBytes && !logCapHit`) unchanged.
 */
export function compressCommandOutput(
  rawText: string,
  options: CompressCommandOutputOptions,
): CompressCommandOutputResult {
  const thresholdBytes =
    options.thresholdBytes !== undefined && Number.isFinite(options.thresholdBytes) && options.thresholdBytes > 0
      ? Math.trunc(options.thresholdBytes)
      : DEFAULT_SLIM_THRESHOLD_BYTES;
  const maxOutputBytes =
    options.maxOutputBytes !== undefined && Number.isFinite(options.maxOutputBytes) && options.maxOutputBytes > 256
      ? Math.trunc(options.maxOutputBytes)
      : DEFAULT_SLIM_MAX_OUTPUT_BYTES;
  const maxLogBytes =
    options.maxLogBytes !== undefined && Number.isFinite(options.maxLogBytes) && options.maxLogBytes > 0
      ? Math.trunc(options.maxLogBytes)
      : DEFAULT_MAX_LOG_BYTES;
  const maxLineChars =
    options.maxLineChars !== undefined && Number.isFinite(options.maxLineChars) && options.maxLineChars > 64
      ? Math.trunc(options.maxLineChars)
      : DEFAULT_MAX_LINE_CHARS;

  const rawBytes = Buffer.byteLength(rawText, "utf8");
  const origBytes =
    options.origTotalBytes !== undefined &&
    Number.isFinite(options.origTotalBytes) &&
    options.origTotalBytes > rawBytes
      ? Math.trunc(options.origTotalBytes)
      : rawBytes;

  if (origBytes <= thresholdBytes && !options.logCapHit) {
    const safeText = rawText.includes("PRIVATE KEY")
      ? scrubPemPrivateKeys(rawText)
      : rawText;
    return {
      text: safeText,
      slimmed: false,
      origBytes,
      slimBytes: Buffer.byteLength(safeText, "utf8"),
    };
  }

  // 1. Strip ANSI/CR spinner noise and cap runaway single lines
  const normalized = normalizeTerminalOutput(rawText);
  const rawLines = normalized.split("\n");
  const lines: string[] = [];
  let prevBlank = false;
  for (const rawLine of rawLines) {
    const capped = truncateLongLine(rawLine, maxLineChars);
    const isBlank = capped.trim().length === 0;
    if (isBlank && prevBlank) continue;
    lines.push(capped);
    prevBlank = isBlank;
  }

  // 2. Reserve exact byte headroom for the 1-line footer
  const worstFooter = buildSlimFooter({
    origBytes,
    slimBytes: maxOutputBytes,
    exitCode: options.exitCode,
    logFilePath: options.logFilePath,
    logCapHit: options.logCapHit,
    maxLogBytes,
  });
  const footerReserve = Buffer.byteLength(worstFooter, "utf8") + 4;
  const bodyBudget = Math.max(256, maxOutputBytes - footerReserve);

  // 3. Build body: prefer anomaly-preserving JSON/JSONL crush, then error-anchor
  //    compaction on failing outputs, falling back to head + high-signal + tail.
  let body: string | null = null;
  const trimmedNorm = normalized.trimStart();
  if (trimmedNorm.startsWith("{") || trimmedNorm.startsWith("[")) {
    const crushed = tryCrushStructuredJson(normalized, bodyBudget);
    if (crushed.crushed && Buffer.byteLength(crushed.text, "utf8") <= bodyBudget) {
      body = crushed.text;
    }
  }
  if (body === null && options.exitCode !== 0) {
    const anchored = compactFailureWithErrorAnchors(lines.join("\n"), bodyBudget);
    if (anchored.anchored && Buffer.byteLength(anchored.text, "utf8") <= bodyBudget) {
      body = anchored.text;
    }
  }
  if (body === null) {
    body = selectHeadSignalTail(lines, bodyBudget);
  }

  // 4. Compute exact slimmed byte count and attach concise 1-line footer
  let assembledBody = body;
  const provisionalFooter = buildSlimFooter({
    origBytes,
    slimBytes: Buffer.byteLength(assembledBody, "utf8") + footerReserve,
    exitCode: options.exitCode,
    logFilePath: options.logFilePath,
    logCapHit: options.logCapHit,
    maxLogBytes,
  });
  let finalText = assembledBody ? `${assembledBody}\n${provisionalFooter}` : provisionalFooter;
  let finalBytes = Buffer.byteLength(finalText, "utf8");

  // Re-render footer with exact final byte count
  let exactFooter = buildSlimFooter({
    origBytes,
    slimBytes: finalBytes,
    exitCode: options.exitCode,
    logFilePath: options.logFilePath,
    logCapHit: options.logCapHit,
    maxLogBytes,
  });
  finalText = assembledBody ? `${assembledBody}\n${exactFooter}` : exactFooter;
  finalBytes = Buffer.byteLength(finalText, "utf8");

  // Hard invariant: final output MUST stay <= maxOutputBytes
  if (finalBytes > maxOutputBytes) {
    const exactFooterBytes = Buffer.byteLength(exactFooter, "utf8");
    const tightBodyBudget = Math.max(0, maxOutputBytes - exactFooterBytes - 1);
    assembledBody =
      tightBodyBudget > 0
        ? truncateHeadTailWithByteNotice(assembledBody, tightBodyBudget)
        : "";
    finalText = assembledBody ? `${assembledBody}\n${exactFooter}` : sliceUtf8Bytes(exactFooter, maxOutputBytes);
    finalBytes = Buffer.byteLength(finalText, "utf8");
    if (finalBytes > maxOutputBytes) {
      finalText = sliceUtf8Bytes(finalText, maxOutputBytes);
      finalBytes = Buffer.byteLength(finalText, "utf8");
    }
  }

  return {
    text: finalText,
    slimmed: true,
    origBytes,
    slimBytes: finalBytes,
  };
}

function selectHeadSignalTail(lines: string[], bodyBudget: number): string {
  if (lines.length === 0) return "";
  const fullJoined = lines.join("\n");
  if (Buffer.byteLength(fullJoined, "utf8") <= bodyBudget) {
    return fullJoined;
  }

  if (lines.length === 1) {
    return truncateHeadTailWithByteNotice(lines[0]!, bodyBudget);
  }

  const headTargetBytes = Math.max(160, Math.floor(bodyBudget * 0.24));
  const tailTargetBytes = Math.max(240, Math.floor(bodyBudget * 0.42));
  const MAX_HEAD_LINES = 18;
  const MAX_TAIL_LINES = 30;
  const MAX_SIGNAL_LINES = 24;

  // Pick head lines from index 0
  const headIndices: number[] = [];
  let headBytes = 0;
  for (let i = 0; i < lines.length && headIndices.length < MAX_HEAD_LINES; i++) {
    const lineBytes = Buffer.byteLength(lines[i]!, "utf8") + (headIndices.length > 0 ? 1 : 0);
    if (headIndices.length > 0 && headBytes + lineBytes > headTargetBytes) break;
    if (headIndices.length === 0 && lineBytes > headTargetBytes) {
      // Single huge first line: clamp it cleanly so head+tail both fit
      headIndices.push(i);
      headBytes = headTargetBytes;
      break;
    }
    headIndices.push(i);
    headBytes += lineBytes;
  }
  const headEnd = headIndices.length > 0 ? headIndices[headIndices.length - 1]! : -1;

  // Pick tail lines working backward from the end (strictly after headEnd)
  const tailIndicesRev: number[] = [];
  let tailBytes = 0;
  const initialTailBudget = Math.max(tailTargetBytes, bodyBudget - headBytes - 120);
  const reserveForSignal = Math.floor(bodyBudget * 0.34);

  // Scan middle first to know if any high-signal lines exist
  const candidateTailMinIdx = Math.max(headEnd + 1, lines.length - MAX_TAIL_LINES);
  const middleSignalIndices: number[] = [];
  const seenSignals = new Set<string>();
  for (let i = headEnd + 1; i < candidateTailMinIdx; i++) {
    const line = lines[i]!;
    if (!isHighSignalLine(line)) continue;
    const key = line.trim();
    if (seenSignals.has(key)) continue;
    seenSignals.add(key);
    middleSignalIndices.push(i);
    if (middleSignalIndices.length >= MAX_SIGNAL_LINES) break;
  }

  const effectiveTailBudget =
    middleSignalIndices.length > 0
      ? Math.max(tailTargetBytes, bodyBudget - headBytes - reserveForSignal - 80)
      : initialTailBudget;

  for (
    let i = lines.length - 1;
    i > headEnd && tailIndicesRev.length < MAX_TAIL_LINES;
    i--
  ) {
    const lineBytes = Buffer.byteLength(lines[i]!, "utf8") + (tailIndicesRev.length > 0 ? 1 : 0);
    if (tailIndicesRev.length > 0 && tailBytes + lineBytes > effectiveTailBudget) break;
    if (tailIndicesRev.length === 0 && lineBytes > effectiveTailBudget) {
      tailIndicesRev.push(i);
      tailBytes = effectiveTailBudget;
      break;
    }
    tailIndicesRev.push(i);
    tailBytes += lineBytes;
  }
  const tailIndices = tailIndicesRev.reverse();
  const tailStart = tailIndices.length > 0 ? tailIndices[0]! : lines.length;

  // Pick high-signal lines strictly between headEnd and tailStart within remaining budget
  const chosenSignals: number[] = [];
  let signalBudget = Math.max(0, bodyBudget - headBytes - tailBytes - 96);
  let signalBytes = 0;
  if (signalBudget > 40) {
    const seen = new Set<string>();
    for (let i = headEnd + 1; i < tailStart && chosenSignals.length < MAX_SIGNAL_LINES; i++) {
      const line = lines[i]!;
      if (!isHighSignalLine(line)) continue;
      const key = line.trim();
      if (seen.has(key)) continue;
      const lineBytes = Buffer.byteLength(line, "utf8") + (chosenSignals.length > 0 ? 1 : 0);
      if (signalBytes + lineBytes > signalBudget) continue;
      seen.add(key);
      chosenSignals.push(i);
      signalBytes += lineBytes;
    }
  }

  // Merge selected indices in sorted order with omission markers between gaps
  const selected = [...headIndices, ...chosenSignals, ...tailIndices];
  selected.sort((a, b) => a - b);

  const out: string[] = [];
  let prev = -1;
  for (const idx of selected) {
    if (idx === prev) continue;
    if (prev !== -1 && idx > prev + 1) {
      out.push(`... [${idx - prev - 1} lines omitted] ...`);
    }
    let text = lines[idx]!;
    if (idx === 0 && Buffer.byteLength(text, "utf8") > headTargetBytes) {
      text = truncateHeadTailWithByteNotice(text, headTargetBytes);
    } else if (idx === lines.length - 1 && Buffer.byteLength(text, "utf8") > effectiveTailBudget) {
      text = truncateHeadTailWithByteNotice(text, effectiveTailBudget);
    }
    out.push(text);
    prev = idx;
  }

  const joined = out.join("\n");
  return Buffer.byteLength(joined, "utf8") <= bodyBudget
    ? joined
    : truncateHeadTailWithByteNotice(joined, bodyBudget);
}
