import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { sliceUtf8Bytes, truncateWithByteNotice } from "./output-filter.js";

export const MAX_TRANSCRIPT_SCAN_BYTES = 16 * 1024 * 1024; // 16 MiB cap
export const MAX_UNRESOLVED_CHECK_FAILURES = 12;
export const DEFAULT_REDLINES_MAX_BYTES = 520;
export const DEFAULT_REDLINES_MAX_ITEMS = 8;
export const DEFAULT_REDLINE_MAX_CHARS = 140;
export const DEFAULT_ANCHOR_MAX_BYTES = 1400;

export interface UnresolvedCheckFailure {
  identity: string;
  command: string;
  summary?: string;
  exitCode?: number | null;
  updatedAt?: string;
  gitHeadSha?: string;
}

export interface CheckOutcomeInput {
  command: string;
  identity?: string;
  ok: boolean;
  summary?: string;
  exitCode?: number | null;
  updatedAt?: string;
  gitHeadSha?: string;
}

export interface ExtractUserRedlinesOptions {
  maxBytes?: number;
  maxItems?: number;
  maxPreviewChars?: number;
  maxFileBytes?: number;
}

export interface CheckpointMarker {
  index: number;
  key: string;
  timestamp?: string;
  userTurnsAfter?: number;
  assistantTurnsAfter?: number;
}

export interface BuildPostCompactAnchorInput {
  transcriptPath?: string;
  cwd?: string;
  unresolvedFailures?: UnresolvedCheckFailure[];
  modifiedFiles?: string[];
  maxBytes?: number;
  redlinesMaxBytes?: number;
  redlinesMaxItems?: number;
}

// ---------------------------------------------------------------------------
// 1. Check Identity & Unresolved Failure Reconciliation
// ---------------------------------------------------------------------------

const ENV_ASSIGN_RE = /^(?:\$env:)?[A-Za-z_][A-Za-z0-9_]*=.*$/i;
const SHELL_PREAMBLE_CMDS = new Set([
  "cd",
  "pushd",
  "popd",
  "set",
  "export",
  "unset",
  "true",
  ":",
  "set-location",
  "sl",
]);
const PM_VALUE_FLAGS = new Set([
  "--prefix",
  "-C",
  "--dir",
  "--cwd",
  "--workspace",
  "-w",
  "--filter",
  "-F",
  "--userconfig",
]);
const VITEST_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-r",
  "--root",
  "--dir",
  "--reporter",
  "--reporters",
  "-t",
  "--testNamePattern",
  "--project",
  "--environment",
  "--pool",
  "--maxWorkers",
  "--minWorkers",
  "--outputFile",
  "--mode",
  "--shard",
  "--bail",
]);
const JEST_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-t",
  "--testNamePattern",
  "--testPathPattern",
  "--projects",
  "--selectProjects",
  "--reporters",
  "--maxWorkers",
  "-w",
  "--rootDir",
  "--outputFile",
  "--shard",
  "--env",
]);
const PYTEST_VALUE_FLAGS = new Set([
  "-k",
  "-m",
  "-c",
  "-o",
  "-p",
  "-W",
  "-n",
  "--rootdir",
  "--confcutdir",
  "--junitxml",
  "--maxfail",
  "--tb",
  "--cov",
  "--ignore",
  "--deselect",
]);
const CARGO_VALUE_FLAGS = new Set([
  "--manifest-path",
  "-C",
  "--color",
  "--config",
  "-Z",
]);
const CARGO_SUBCMD_ALIASES: Record<string, string> = {
  t: "test",
  c: "check",
  b: "build",
  r: "run",
};
const NODE_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--conditions",
  "-C",
  "--env-file",
  "--test-name-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--test-shard",
]);

function splitTopLevelCommandSegments(command: string): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  let token = "";
  let quote: "'" | '"' | null = null;
  let inToken = false;

  const pushToken = () => {
    if (inToken || token.length > 0) {
      current.push(token);
      token = "";
      inToken = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        const next = command[i + 1]!;
        if (next === '"' || next === "\\") {
          token += next;
          i++;
        } else {
          token += ch;
        }
      } else {
        token += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }

    const next = command[i + 1];
    if (ch === ";") {
      pushSegment();
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      pushSegment();
      i++;
      continue;
    }
    if (ch === "|") {
      pushSegment();
      continue;
    }

    token += ch;
    inToken = true;
  }

  pushSegment();
  return segments;
}

function normalizeExecutableName(raw: string): string {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed) return "";
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
}

function normalizePathToken(raw: string): string {
  let s = raw.trim().replace(/^['"]|['"]$/g, "").replace(/\\/g, "/");
  s = s.replace(/^\.\//, "");
  s = s.replace(/\/+$/, "");
  return s;
}

function isFlagToken(tok: string): boolean {
  return tok.startsWith("-") && tok.length > 1;
}

function extractFirstPositionalTarget(
  args: string[],
  valueFlags: Set<string>,
  skipSubcommands?: Set<string>,
): string | null {
  let skippedSub = false;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && isFlagToken(tok)) {
      if (!tok.includes("=") && valueFlags.has(tok) && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    if (!afterDoubleDash && !skippedSub && skipSubcommands?.has(tok.toLowerCase())) {
      skippedSub = true;
      continue;
    }
    const norm = normalizePathToken(tok);
    if (!norm || norm === ".") continue;
    return norm;
  }
  return null;
}

function pickMeaningfulSegment(segments: string[][]): string[] {
  for (const seg of segments) {
    let idx = 0;
    while (idx < seg.length && ENV_ASSIGN_RE.test(seg[idx]!)) {
      idx++;
    }
    if (idx >= seg.length) continue;
    const first = normalizeExecutableName(seg[idx]!);
    if (SHELL_PREAMBLE_CMDS.has(first)) continue;
    return seg.slice(idx);
  }
  return segments[segments.length - 1] ?? [];
}

function stripLeadingWrappers(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === "&") {
      i++;
      continue;
    }
    if (ENV_ASSIGN_RE.test(tok)) {
      i++;
      continue;
    }
    const base = normalizeExecutableName(tok);
    if (base === "env" || base === "cross-env") {
      i++;
      while (i < tokens.length && (ENV_ASSIGN_RE.test(tokens[i]!) || tokens[i] === "-u")) {
        if (tokens[i] === "-u" && i + 1 < tokens.length) i += 2;
        else i++;
      }
      continue;
    }
    if (base === "command" || base === "exec" || base === "time") {
      i++;
      continue;
    }
    if (base === "nice") {
      i++;
      if (tokens[i] === "-n" && i + 1 < tokens.length) i += 2;
      continue;
    }
    if (base === "timeout") {
      i++;
      while (i < tokens.length && isFlagToken(tokens[i]!)) {
        if (
          (tokens[i] === "-s" || tokens[i] === "-k" || tokens[i] === "--signal" || tokens[i] === "--kill-after") &&
          i + 1 < tokens.length
        ) {
          i += 2;
        } else {
          i++;
        }
      }
      // skip duration token like 30s / 60
      if (i < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[i]!)) {
        i++;
      }
      continue;
    }
    if (base === "npx" || base === "pnpx" || base === "bunx") {
      i++;
      while (i < tokens.length && isFlagToken(tokens[i]!)) {
        const f = tokens[i]!;
        if ((f === "-p" || f === "--package" || f === "-c") && i + 1 < tokens.length) {
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    if (
      (base === "pnpm" || base === "yarn" || base === "npm") &&
      i + 1 < tokens.length &&
      (tokens[i + 1] === "exec" || tokens[i + 1] === "dlx")
    ) {
      i += 2;
      if (tokens[i] === "--") i++;
      continue;
    }
    if ((base === "uv" || base === "poetry" || base === "pipenv") && tokens[i + 1] === "run") {
      i += 2;
      continue;
    }
    if (base === "bundle" && tokens[i + 1] === "exec") {
      i += 2;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

/**
 * Normalizes a check/test/build command to a stable identity bucket so passing
 * check B (e.g. `vitest`) never clears an unrelated failing check A (e.g. `tsc`).
 */
export function extractCheckIdentity(command: string): string {
  if (typeof command !== "string" || !command.trim()) return "unknown";
  const segments = splitTopLevelCommandSegments(command);
  if (segments.length === 0) return "unknown";

  const picked = pickMeaningfulSegment(segments);
  const unwrapped = stripLeadingWrappers(picked);
  if (unwrapped.length === 0) return "unknown";

  let exe = normalizeExecutableName(unwrapped[0]!);
  let args = unwrapped.slice(1);

  // Unwrap `python -m <module>`
  if ((exe === "python" || exe === "python3" || exe === "py") && args.length >= 2) {
    let j = 0;
    while (j < args.length && isFlagToken(args[j]!) && args[j] !== "-m") {
      j++;
    }
    if (args[j] === "-m" && args[j + 1]) {
      const mod = args[j + 1]!.toLowerCase();
      if (mod === "pytest" || mod === "mypy" || mod === "ruff" || mod === "flake8") {
        exe = mod;
        args = args.slice(j + 2);
      } else {
        return `python:${mod}`;
      }
    }
  }

  // Unwrap `node .../vitest.mjs` or `node --test <target>`
  if (exe === "node") {
    let hasTestFlag = false;
    let firstPositional: string | null = null;
    for (let j = 0; j < args.length; j++) {
      const a = args[j]!;
      if (a === "--test") {
        hasTestFlag = true;
        continue;
      }
      if (a === "--") {
        if (j + 1 < args.length) firstPositional = args[j + 1]!;
        break;
      }
      if (isFlagToken(a)) {
        if (!a.includes("=") && NODE_VALUE_FLAGS.has(a) && j + 1 < args.length) {
          j++;
        }
        continue;
      }
      firstPositional = a;
      break;
    }
    if (hasTestFlag) {
      const target = firstPositional ? normalizePathToken(firstPositional) : "";
      return target && target !== "." ? `node:test:${target}` : "node:test";
    }
    if (firstPositional) {
      const scriptBase = normalizeExecutableName(firstPositional).replace(/\.(?:[cm]?js)$/i, "");
      if (scriptBase === "vitest" || scriptBase === "jest" || scriptBase === "tsc" || scriptBase === "eslint") {
        const posIdx = args.indexOf(firstPositional);
        exe = scriptBase;
        args = posIdx >= 0 ? args.slice(posIdx + 1) : [];
      } else {
        return `node:${normalizePathToken(firstPositional)}`;
      }
    } else {
      return "node";
    }
  }

  if (exe === "vitest") {
    const target = extractFirstPositionalTarget(
      args,
      VITEST_VALUE_FLAGS,
      new Set(["run", "watch", "bench", "typecheck", "list"]),
    );
    return target ? `vitest:${target}` : "vitest";
  }

  if (exe === "jest") {
    const target = extractFirstPositionalTarget(args, JEST_VALUE_FLAGS);
    return target ? `jest:${target}` : "jest";
  }

  if (exe === "pytest") {
    const target = extractFirstPositionalTarget(args, PYTEST_VALUE_FLAGS);
    return target ? `pytest:${target}` : "pytest";
  }

  if (exe === "tsc" || exe === "typescript") {
    return "tsc";
  }

  if (exe === "eslint") {
    return "eslint";
  }

  if (exe === "cargo") {
    let sub = "";
    for (let j = 0; j < args.length; j++) {
      const a = args[j]!;
      if (a.startsWith("+")) continue; // +nightly toolchain
      if (isFlagToken(a)) {
        if (!a.includes("=") && CARGO_VALUE_FLAGS.has(a) && j + 1 < args.length) {
          j++;
        }
        continue;
      }
      sub = CARGO_SUBCMD_ALIASES[a.toLowerCase()] ?? a.toLowerCase();
      break;
    }
    return sub ? `cargo:${sub}` : "cargo";
  }

  if (exe === "go") {
    const sub = args.find((a) => !isFlagToken(a))?.toLowerCase();
    return sub ? `go:${sub}` : "go";
  }

  if (exe === "npm" || exe === "pnpm" || exe === "yarn" || exe === "bun") {
    const pos: string[] = [];
    for (let j = 0; j < args.length; j++) {
      const a = args[j]!;
      if (a === "--") break;
      if (isFlagToken(a)) {
        if (!a.includes("=") && PM_VALUE_FLAGS.has(a) && j + 1 < args.length) {
          j++;
        }
        continue;
      }
      pos.push(a);
    }
    const sub = pos[0]?.toLowerCase() ?? "";
    if (!sub) return exe;
    if (sub === "test" || sub === "t") return `${exe}:test`;
    if (sub === "run" || sub === "run-script") {
      const script = pos[1]?.trim();
      return script ? `${exe}:run:${script}` : `${exe}:run`;
    }
    return `${exe}:${sub}`;
  }

  // Fallback: normalized first 2 non-env, non-flag tokens
  const second = args.find((a) => !isFlagToken(a) && !ENV_ASSIGN_RE.test(a));
  if (second) {
    const normSecond = normalizePathToken(second);
    if (normSecond && normSecond !== ".") {
      return `${exe}:${normSecond}`;
    }
  }
  return exe || "unknown";
}

/**
 * Reconciles unresolved check failures by normalized check identity:
 * - `ok === false`: inserts or updates the failure for `identity` (capped at 12).
 * - `ok === true`: removes ONLY the matching `identity`, preserving all other failures.
 */
export function reconcileCheckOutcomes(
  prevUnresolved: readonly UnresolvedCheckFailure[],
  outcome: CheckOutcomeInput,
): UnresolvedCheckFailure[] {
  const identity = outcome.identity?.trim() || extractCheckIdentity(outcome.command);
  const retained = prevUnresolved.filter((item) => item && item.identity !== identity);

  if (outcome.ok) {
    return retained.slice(-MAX_UNRESOLVED_CHECK_FAILURES);
  }

  const nextEntry: UnresolvedCheckFailure = {
    identity,
    command: outcome.command.trim(),
    ...(outcome.summary !== undefined && outcome.summary.trim()
      ? { summary: outcome.summary.trim() }
      : {}),
    ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
    updatedAt: outcome.updatedAt ?? new Date().toISOString(),
    ...(outcome.gitHeadSha !== undefined && outcome.gitHeadSha.trim()
      ? { gitHeadSha: outcome.gitHeadSha.trim() }
      : {}),
  };

  retained.push(nextEntry);
  return retained.slice(-MAX_UNRESOLVED_CHECK_FAILURES);
}

/**
 * Clears unresolved failures once a clean commit lands (working tree clean and
 * HEAD has moved past any failure recorded against an earlier commit).
 */
export function clearUnresolvedOnCleanCommit(
  prev: readonly UnresolvedCheckFailure[],
  gitHeadSha: string | null | undefined,
  isDirty: boolean,
): UnresolvedCheckFailure[] {
  if (prev.length === 0) return [];
  if (isDirty) return [...prev];
  const sha = typeof gitHeadSha === "string" ? gitHeadSha.trim() : "";
  if (!sha) return [...prev];
  return prev.filter((item) => Boolean(item.gitHeadSha && item.gitHeadSha.trim() === sha));
}

// ---------------------------------------------------------------------------
// 2. Safe Bounded Transcript Scanner (<= 16 MiB, fail-open)
// ---------------------------------------------------------------------------

interface ScannedLine {
  lineIndex: number;
  text: string;
  byteLength: number;
}

function readTranscriptLinesBounded(
  transcriptPath: string,
  maxFileBytes: number,
  mode: "head-tail" | "tail",
  onLine: (line: ScannedLine) => void,
): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return;

    const totalSize = stat.size;
    const cap = Math.max(1024, Math.trunc(maxFileBytes));

    const scanRange = (startOffset: number, byteBudget: number, skipPartialFirstLine: boolean, baseIndex: number): number => {
      const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, byteBudget));
      const decoder = new StringDecoder("utf8");
      let pos = startOffset;
      let remaining = byteBudget;
      let carry = "";
      let lineIdx = baseIndex;
      let dropFirst = skipPartialFirstLine;

      while (remaining > 0) {
        const toRead = Math.min(chunkBuf.length, remaining);
        const bytesRead = fs.readSync(fd!, chunkBuf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        remaining -= bytesRead;

        const decoded = decoder.write(chunkBuf.subarray(0, bytesRead));
        const combined = carry + decoded;
        let lineStart = 0;
        for (let i = 0; i < combined.length; i++) {
          if (combined.charCodeAt(i) === 0x0a) {
            let line = combined.slice(lineStart, i);
            if (line.endsWith("\r")) line = line.slice(0, -1);
            lineStart = i + 1;
            if (dropFirst) {
              dropFirst = false;
              continue;
            }
            onLine({
              lineIndex: lineIdx++,
              text: line,
              byteLength: Buffer.byteLength(line, "utf8"),
            });
          }
        }
        carry = combined.slice(lineStart);
      }

      const tail = carry + decoder.end();
      if (tail.length > 0 && !dropFirst) {
        const line = tail.endsWith("\r") ? tail.slice(0, -1) : tail;
        onLine({
          lineIndex: lineIdx++,
          text: line,
          byteLength: Buffer.byteLength(line, "utf8"),
        });
      }
      return lineIdx;
    };

    if (totalSize <= cap) {
      scanRange(0, totalSize, false, 0);
      return;
    }

    if (mode === "tail") {
      const startOffset = totalSize - cap;
      // Use byte-offset base so episode keys remain monotonically distinct for >16 MiB files
      scanRange(startOffset, cap, true, startOffset);
      return;
    }

    // head-tail: read first half + last half (strictly <= cap bytes total)
    const half = Math.floor(cap / 2);
    const nextIdx = scanRange(0, half, false, 0);
    const tailStart = totalSize - (cap - half);
    scanRange(tailStart, cap - half, true, nextIdx + 1);
  } catch {
    // Fail open on ENOENT, EACCES, or unreadable transcript
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Verbatim User Redlines Extraction
// ---------------------------------------------------------------------------

const EN_CONSTRAINT_CUE_RE =
  /\b(?:never|do\s+not|don['’]t|must\s+not|mustn['’]t|forbidden|prohibited|(?:keep|leave|stay|remain(?:s)?|must\s+be|treat\s+as)\s+(?:\S+\s+){0,3}read[- ]only|only\s+(?:edit|modify|touch|write|change|work\s+in|use)|always\s+(?:keep|use|preserve|prepend|pass|stay|follow)|no\s+(?:edits?|writes?|deletions?|push(?:ing)?|force[- ]push|commits?)|stop\s+(?:editing|touching|modifying|deleting|using))\b/i;

const RU_CONSTRAINT_CUE_RE =
  /(?:^|[^\p{L}\p{N}_])(?:не\s+трогай(?:те)?|не\s+удаляй(?:те)?|не\s+меняй(?:те)?|не\s+редактируй(?:те)?|не\s+пуш(?:ь|те)?|не\s+коммить(?:те)?|запрещено|никогда|только\s+в|только\s+для\s+чтения|всегда\s+(?:держи|сохраняй|используй|передавай|пиши)|нельзя|без\s+(?:моего\s+)?(?:разрешения|подтверждения|согласия))(?=$|[^\p{L}\p{N}_])/iu;

const ONE_SHOT_EN_RE =
  /\b(?:this\s+turn\s+only|for\s+this\s+turn(?:\s+only)?|just\s+once|only\s+once|this\s+time\s+only|one[- ]time\s+only|for\s+now\s+only)\b/i;

const ONE_SHOT_RU_RE =
  /(?:^|[^\p{L}\p{N}_])(?:в\s+этот\s+раз|только\s+в\s+этот\s+раз|только\s+сейчас|один\s+раз|только\s+на\s+этот\s+ход|разово)(?=$|[^\p{L}\p{N}_])/iu;

const SYSTEM_BOILERPLATE_RE =
  /^(?:\[agy-fast\s+(?:startup snapshot|post-compact anchor)\]|The following is a <SYSTEM_MESSAGE>|The following system message was injected)/i;

const STRIP_XML_BLOCK_RE =
  /<(SYSTEM_MESSAGE|user_information|artifacts|skills|user_rules|mcp_servers|subagents|guidelines|communication_style|slash_commands|messaging|featured_plugins|conversation_transcript|identity)\b[^>]*>[\s\S]*?<\/\1>/gi;

const USER_REQUEST_BLOCK_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi;
const CODE_FENCE_RE = /```[\s\S]*?```/g;

function extractTextFromContentField(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === "string") parts.push(rec.text);
        else if (typeof rec.content === "string") parts.push(rec.content);
      }
    }
    return parts.join("\n");
  }
  return "";
}

function extractValidatedUserText(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const stepType = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
  const role =
    typeof obj.role === "string"
      ? obj.role.toLowerCase()
      : obj.message && typeof obj.message === "object" && !Array.isArray(obj.message)
        ? typeof (obj.message as Record<string, unknown>).role === "string"
          ? ((obj.message as Record<string, unknown>).role as string).toLowerCase()
          : ""
        : "";

  // Reject assistant, system, tool, checkpoint, and planner records explicitly
  if (
    role === "assistant" ||
    role === "system" ||
    role === "tool" ||
    role === "model" ||
    (stepType &&
      stepType !== "USER_INPUT" &&
      stepType !== "USER" &&
      stepType !== "USER_MESSAGE")
  ) {
    return null;
  }

  const isUserRecord =
    stepType === "USER_INPUT" ||
    stepType === "USER" ||
    stepType === "USER_MESSAGE" ||
    role === "user";

  if (!isUserRecord) return null;

  let raw = "";
  if (obj.content !== undefined) {
    raw = extractTextFromContentField(obj.content);
  } else if (typeof obj.text === "string") {
    raw = obj.text;
  } else if (obj.message && typeof obj.message === "object" && !Array.isArray(obj.message)) {
    const msg = obj.message as Record<string, unknown>;
    raw = extractTextFromContentField(msg.content ?? msg.text);
  } else if (obj.userInput && typeof obj.userInput === "object" && !Array.isArray(obj.userInput)) {
    const ui = obj.userInput as Record<string, unknown>;
    raw = extractTextFromContentField(ui.items ?? ui.content ?? ui.text);
  }

  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Prefer explicit <USER_REQUEST> inner blocks when present
  const userBlocks: string[] = [];
  USER_REQUEST_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = USER_REQUEST_BLOCK_RE.exec(trimmed)) !== null) {
    if (match[1]?.trim()) {
      userBlocks.push(match[1].trim());
    }
  }
  if (userBlocks.length > 0) {
    return userBlocks.join("\n");
  }

  const cleaned = trimmed.replace(STRIP_XML_BLOCK_RE, "").trim();
  if (!cleaned || SYSTEM_BOILERPLATE_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

const QUOTED_OR_TABLE_LINE_RE = /^(?:>|@\[Quote\]|\|)/i;
const MAX_REDLINE_CLAUSE_CHARS = 260;

function splitCandidateClauses(rawText: string): string[] {
  const withoutFences = rawText.replace(CODE_FENCE_RE, "\n");
  const lines = withoutFences.replace(/\r\n/g, "\n").split("\n");
  const clauses: string[] = [];

  for (const rawLine of lines) {
    const trimmedRaw = rawLine.trim();
    if (!trimmedRaw || QUOTED_OR_TABLE_LINE_RE.test(trimmedRaw)) continue;
    const line = trimmedRaw
      .replace(/^[-*•]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!line) continue;
    // Split multi-sentence lines only at sentence-ending punctuation followed by whitespace
    // and an uppercase/digit/quote/backtick start (never splitting paths like `foo.ts` or `D:\a.b`).
    const parts = line.split(/(?<=[.!?])\s+(?=[A-ZА-ЯЁ0-9"'«`])/);
    for (const part of parts) {
      const cleaned = part.trim();
      if (cleaned && cleaned.length <= MAX_REDLINE_CLAUSE_CHARS) {
        clauses.push(cleaned);
      }
    }
  }
  return clauses;
}

/**
 * Formats a concise verbatim preview within `maxChars` without splitting file paths
 * or identifiers mid-token.
 */
function formatTokenSafePreviewChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const budget = maxChars - 3;
  if (budget <= 0) return "";

  // If the character right at `budget` is whitespace, we can cut cleanly right there
  if (/\s/.test(text[budget]!)) {
    return `${text.slice(0, budget).trimEnd()}...`;
  }
  // Walk back to the last whitespace boundary before the token crossing `budget`
  const lastSpace = text.lastIndexOf(" ", budget - 1);
  if (lastSpace > 0) {
    const trimmed = text.slice(0, lastSpace).trimEnd().replace(/[,;:-]+$/, "").trimEnd();
    if (trimmed.length > 0) {
      return `${trimmed}...`;
    }
  }
  // Single unbroken token exceeds maxChars: do not split a path/identifier mid-token
  return "";
}

function formatTokenSafePreviewBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const budget = maxBytes - 3;
  if (budget <= 0) return "";

  const prefix = sliceUtf8Bytes(text, budget);
  if (prefix.length < text.length && /\s/.test(text[prefix.length]!)) {
    const trimmed = prefix.trimEnd();
    return trimmed ? `${trimmed}...` : "";
  }
  const lastSpace = prefix.lastIndexOf(" ");
  if (lastSpace > 0) {
    const trimmed = prefix.slice(0, lastSpace).trimEnd().replace(/[,;:-]+$/, "").trimEnd();
    if (trimmed.length > 0 && Buffer.byteLength(`${trimmed}...`, "utf8") <= maxBytes) {
      return `${trimmed}...`;
    }
  }
  return "";
}

function normalizeDedupKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?;:,]+$/, "")
    .trim();
}

/**
 * Extracts persistent verbatim user constraints / redlines from `transcript.jsonl`
 * (EN + RU), skipping assistant/tool records and one-shot phrasing, within `maxBytes`.
 */
export function extractUserRedlines(
  transcriptPath: string,
  opts: ExtractUserRedlinesOptions = {},
): string[] {
  if (!transcriptPath || typeof transcriptPath !== "string") return [];
  const maxBytes =
    typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.trunc(opts.maxBytes)
      : DEFAULT_REDLINES_MAX_BYTES;
  const maxItems =
    typeof opts.maxItems === "number" && Number.isFinite(opts.maxItems) && opts.maxItems > 0
      ? Math.trunc(opts.maxItems)
      : DEFAULT_REDLINES_MAX_ITEMS;
  const maxPreviewChars =
    typeof opts.maxPreviewChars === "number" &&
    Number.isFinite(opts.maxPreviewChars) &&
    opts.maxPreviewChars > 10
      ? Math.trunc(opts.maxPreviewChars)
      : DEFAULT_REDLINE_MAX_CHARS;
  const maxFileBytes =
    typeof opts.maxFileBytes === "number" &&
    Number.isFinite(opts.maxFileBytes) &&
    opts.maxFileBytes > 0
      ? Math.min(Math.trunc(opts.maxFileBytes), MAX_TRANSCRIPT_SCAN_BYTES)
      : MAX_TRANSCRIPT_SCAN_BYTES;

  const candidates: string[] = [];
  const seen = new Set<string>();

  readTranscriptLinesBounded(transcriptPath, maxFileBytes, "head-tail", ({ text }) => {
    if (!text) return;
    // Cheap substring pre-filter before JSON.parse
    if (
      !text.includes("USER_INPUT") &&
      !text.includes("USER_MESSAGE") &&
      !text.includes('"user"')
    ) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const userText = extractValidatedUserText(parsed);
    if (!userText) return;

    for (const clause of splitCandidateClauses(userText)) {
      if (clause.length < 8) continue;
      if (clause.endsWith("?")) continue;
      if (ONE_SHOT_EN_RE.test(clause) || ONE_SHOT_RU_RE.test(clause)) continue;
      if (!EN_CONSTRAINT_CUE_RE.test(clause) && !RU_CONSTRAINT_CUE_RE.test(clause)) {
        continue;
      }

      const preview = formatTokenSafePreviewChars(clause, maxPreviewChars);
      if (!preview) continue;
      const dedupKey = normalizeDedupKey(preview);
      if (!dedupKey || seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      candidates.push(preview);
    }
  });

  const packed: string[] = [];
  let usedBytes = 0;

  for (const item of candidates) {
    if (packed.length >= maxItems) break;
    const sepBytes = packed.length > 0 ? 1 : 0; // "\n"
    const itemBytes = Buffer.byteLength(item, "utf8");
    if (usedBytes + sepBytes + itemBytes <= maxBytes) {
      packed.push(item);
      usedBytes += sepBytes + itemBytes;
      continue;
    }
    if (packed.length === 0) {
      const fitted = formatTokenSafePreviewBytes(item, maxBytes);
      if (fitted) {
        packed.push(fitted);
        usedBytes = Buffer.byteLength(fitted, "utf8");
      }
      continue;
    }
    // Try remaining shorter items if enough budget remains
    if (maxBytes - usedBytes < 20) break;
  }

  return packed;
}

// ---------------------------------------------------------------------------
// 4. Latest Checkpoint / Compaction Boundary Detection
// ---------------------------------------------------------------------------

const CHECKPOINT_TYPE_RE =
  /^(?:CHECKPOINT|COMPACTION|CONTEXT_CHECKPOINT|SUMMARY_CHECKPOINT)$/i;

function extractCheckpointTimestamp(obj: Record<string, unknown>): string {
  const candidates: unknown[] = [
    obj.timestamp,
    obj.ts,
    obj.createdAt,
    obj.created_at,
  ];
  if (obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)) {
    const meta = obj.metadata as Record<string, unknown>;
    candidates.push(meta.createdAt, meta.timestamp, meta.ts);
  }
  if (obj.checkpoint && typeof obj.checkpoint === "object" && !Array.isArray(obj.checkpoint)) {
    const cp = obj.checkpoint as Record<string, unknown>;
    candidates.push(cp.timestamp, cp.ts, cp.createdAt);
  }
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      return c.trim().replace(/\s+/g, "_");
    }
    if (typeof c === "number" && Number.isFinite(c)) {
      return String(Math.trunc(c));
    }
  }
  return "";
}

function extractCheckpointStepIndex(obj: Record<string, unknown>): number | null {
  for (const cand of [obj.step_index, obj.stepIndex]) {
    if (typeof cand === "number" && Number.isInteger(cand) && cand >= 0) {
      return cand;
    }
  }
  return null;
}

function classifyTurnKind(obj: Record<string, unknown>): "user" | "assistant" | null {
  const stepType = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
  if (
    stepType === "USER_INPUT" ||
    stepType === "USER" ||
    stepType === "USER_MESSAGE"
  ) {
    return "user";
  }
  if (
    stepType === "PLANNER_RESPONSE" ||
    stepType === "ASSISTANT" ||
    stepType === "MODEL"
  ) {
    return "assistant";
  }
  if (stepType) return null;

  const role =
    typeof obj.role === "string"
      ? obj.role.toLowerCase()
      : obj.message && typeof obj.message === "object" && !Array.isArray(obj.message)
        ? typeof (obj.message as Record<string, unknown>).role === "string"
          ? ((obj.message as Record<string, unknown>).role as string).toLowerCase()
          : ""
        : "";
  if (role === "user") return "user";
  if (role === "assistant" || role === "model") return "assistant";
  return null;
}

/**
 * Fast bounded streaming scan detecting the latest `CHECKPOINT` / compaction boundary
 * in `transcript.jsonl`, producing an offset-invariant `compactionEpisodeKey` so growing
 * `>16 MiB` transcripts never shift the key on subsequent turns, plus post-checkpoint turn counts.
 */
export function findLatestCheckpointMarker(
  transcriptPath: string,
  maxFileBytes: number = MAX_TRANSCRIPT_SCAN_BYTES,
): CheckpointMarker | null {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  let latest: CheckpointMarker | null = null;

  readTranscriptLinesBounded(transcriptPath, maxFileBytes, "tail", ({ lineIndex, text }) => {
    if (!text) return;
    const maybeCheckpoint =
      text.includes("CHECKPOINT") ||
      text.includes("checkpoint") ||
      text.includes("COMPACTION") ||
      text.includes("compaction");

    if (!maybeCheckpoint) {
      if (!latest) return;
      if (
        !text.includes("USER_INPUT") &&
        !text.includes("USER_MESSAGE") &&
        !text.includes("PLANNER_RESPONSE") &&
        !text.includes("ASSISTANT") &&
        !text.includes('"user"') &&
        !text.includes('"assistant"') &&
        !text.includes('"model"')
      ) {
        return;
      }
      let parsedTurn: unknown;
      try {
        parsedTurn = JSON.parse(text);
      } catch {
        return;
      }
      if (!parsedTurn || typeof parsedTurn !== "object" || Array.isArray(parsedTurn)) return;
      const kind = classifyTurnKind(parsedTurn as Record<string, unknown>);
      if (kind === "user") {
        latest.userTurnsAfter = (latest.userTurnsAfter ?? 0) + 1;
      } else if (kind === "assistant") {
        latest.assistantTurnsAfter = (latest.assistantTurnsAfter ?? 0) + 1;
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const obj = parsed as Record<string, unknown>;
    const typeStr = typeof obj.type === "string" ? obj.type.trim() : "";
    const eventStr = typeof obj.event === "string" ? obj.event.trim() : "";
    const kindStr = typeof obj.kind === "string" ? obj.kind.trim() : "";
    const hasCheckpointObj =
      obj.checkpoint !== undefined && obj.checkpoint !== null && typeof obj.checkpoint === "object";

    const isCheckpoint =
      CHECKPOINT_TYPE_RE.test(typeStr) ||
      CHECKPOINT_TYPE_RE.test(eventStr) ||
      CHECKPOINT_TYPE_RE.test(kindStr) ||
      hasCheckpointObj;

    if (!isCheckpoint) {
      if (latest) {
        const kind = classifyTurnKind(obj);
        if (kind === "user") {
          latest.userTurnsAfter = (latest.userTurnsAfter ?? 0) + 1;
        } else if (kind === "assistant") {
          latest.assistantTurnsAfter = (latest.assistantTurnsAfter ?? 0) + 1;
        }
      }
      return;
    }

    const ts = extractCheckpointTimestamp(obj);
    const stepIdx = extractCheckpointStepIndex(obj);
    let key: string;
    if (stepIdx !== null && ts) {
      key = `cp:s${stepIdx}:${ts}`;
    } else if (ts) {
      key = `cp:ts:${ts}`;
    } else {
      const digest = crypto.createHash("sha1").update(text).digest("hex").slice(0, 12);
      key = stepIdx !== null ? `cp:s${stepIdx}:${digest}` : `cp:h:${digest}`;
    }

    latest = {
      index: stepIdx ?? lineIndex,
      key,
      ...(ts ? { timestamp: ts } : {}),
      userTurnsAfter: 0,
      assistantTurnsAfter: 0,
    };
  });

  return latest;
}

// ---------------------------------------------------------------------------
// 5. Post-Compact Anchor Formatter (<= 1400 B)
// ---------------------------------------------------------------------------

function formatFailureLine(failure: UnresolvedCheckFailure): string {
  const exitPart =
    typeof failure.exitCode === "number" ? ` (exit ${failure.exitCode})` : "";
  const cmdPart = failure.command ? ` \`${failure.command}\`` : "";
  const rawSummary = failure.summary?.replace(/\s+/g, " ").trim() ?? "";
  const summaryPart = rawSummary
    ? ` - ${formatTokenSafePreviewChars(rawSummary, 90) || rawSummary.slice(0, 87) + "..."}`
    : "";
  return `- ${failure.identity}:${cmdPart}${exitPart}${summaryPart}`;
}

function formatModifiedFilesSection(files: string[], maxFiles: number): string {
  if (files.length === 0) return "";
  const shown = files.slice(0, maxFiles);
  const extra = files.length - shown.length;
  const suffix = extra > 0 ? ` (+${extra} more)` : "";
  return `Modified files: ${shown.join(", ")}${suffix}`;
}

/**
 * Formats a crisp, English, `<= maxBytes` (default `1400 B`) one-shot post-compact
 * recovery anchor (`[agy-fast post-compact anchor]`, `User redlines:`,
 * `Unresolved failures:`, `Modified files:`).
 */
export function buildPostCompactAnchor(input: BuildPostCompactAnchorInput): string {
  const maxBytes =
    typeof input.maxBytes === "number" && Number.isFinite(input.maxBytes) && input.maxBytes > 0
      ? Math.trunc(input.maxBytes)
      : DEFAULT_ANCHOR_MAX_BYTES;

  const redlinesBudget = Math.min(
    input.redlinesMaxBytes ?? DEFAULT_REDLINES_MAX_BYTES,
    Math.max(120, Math.floor(maxBytes * 0.45)),
  );
  const redlines = input.transcriptPath
    ? extractUserRedlines(input.transcriptPath, {
        maxBytes: redlinesBudget,
        maxItems: input.redlinesMaxItems ?? DEFAULT_REDLINES_MAX_ITEMS,
      })
    : [];

  const failures = (input.unresolvedFailures ?? [])
    .filter((f): f is UnresolvedCheckFailure => Boolean(f && f.identity && f.command))
    .slice(-MAX_UNRESOLVED_CHECK_FAILURES);

  const modifiedFiles: string[] = [];
  const seenFiles = new Set<string>();
  for (const f of input.modifiedFiles ?? []) {
    const clean = typeof f === "string" ? f.trim() : "";
    if (!clean || seenFiles.has(clean)) continue;
    seenFiles.add(clean);
    modifiedFiles.push(clean);
  }

  // Require at least one high-signal recovery anchor (user redlines or unresolved failures);
  // never emit a noisy `Modified files:`-only dump from git status.
  if (redlines.length === 0 && failures.length === 0) {
    return "";
  }

  const headerLines = ["[agy-fast post-compact anchor]"];
  const cwdClean = typeof input.cwd === "string" ? input.cwd.trim() : "";
  if (cwdClean) {
    headerLines.push(`Workspace: ${path.normalize(cwdClean)}`);
  }

  const assemble = (
    rItems: string[],
    fItems: UnresolvedCheckFailure[],
    mLimit: number,
  ): string => {
    const sections: string[] = [headerLines.join("\n")];
    if (rItems.length > 0) {
      sections.push(`User redlines:\n${rItems.map((r) => `- ${r}`).join("\n")}`);
    }
    if (fItems.length > 0) {
      sections.push(`Unresolved failures:\n${fItems.map(formatFailureLine).join("\n")}`);
    }
    if (modifiedFiles.length > 0 && mLimit > 0) {
      sections.push(formatModifiedFilesSection(modifiedFiles, mLimit));
    }
    return sections.join("\n");
  };

  let rCount = redlines.length;
  let fCount = failures.length;
  let mLimit = Math.min(modifiedFiles.length, 15);

  let out = assemble(redlines.slice(0, rCount), failures.slice(-fCount), mLimit);
  if (Buffer.byteLength(out, "utf8") <= maxBytes) {
    return out;
  }

  // Trim lower-priority sections first: modified files -> older failures -> trailing redlines
  while (mLimit > 0 && Buffer.byteLength(out, "utf8") > maxBytes) {
    mLimit = mLimit > 5 ? 5 : mLimit > 2 ? 2 : 0;
    out = assemble(redlines.slice(0, rCount), failures.slice(-fCount), mLimit);
  }
  while (fCount > 1 && Buffer.byteLength(out, "utf8") > maxBytes) {
    fCount--;
    out = assemble(redlines.slice(0, rCount), failures.slice(-fCount), mLimit);
  }
  while (rCount > 1 && Buffer.byteLength(out, "utf8") > maxBytes) {
    rCount--;
    out = assemble(redlines.slice(0, rCount), failures.slice(-fCount), mLimit);
  }

  if (Buffer.byteLength(out, "utf8") <= maxBytes) {
    return out;
  }

  return truncateWithByteNotice(out, maxBytes);
}
