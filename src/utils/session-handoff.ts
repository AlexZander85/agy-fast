import fs from "node:fs";
import { createReadStream, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import {
  sliceSafeChars,
  sliceUtf8Bytes,
  stripAnsi,
  truncateHeadTailWithByteNotice,
  truncateHeadTailWithNotice,
  truncateWithByteNotice,
} from "./output-filter.js";
import { formatSpillByteSize } from "./spill.js";

export const DEFAULT_HANDOFF_MAX_BYTES = 8_500;
export const DEFAULT_HANDOFF_MAX_TOOL_CHARS = 420;
export const MAX_CANDIDATE_SESSION_UUIDS = 6;
const HANDOFF_CONFIG_MAX_BYTES = 64 * 1024;
const MAX_HYDRATE_FULL_FILE_BYTES = 64 * 1024 * 1024;

const DISABLED_VALUES = new Set(["0", "off", "false", "no"]);
const ENABLED_VALUES = new Set(["1", "on", "true", "yes"]);

const SESSION_UUID_RE =
  /(conversation:\/\/)?(?<![0-9a-fA-F-])([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?![0-9a-fA-F-])/gi;

const CODE_FENCE_STRIP_RE = /```[\s\S]*?```/g;
const QUOTED_OR_LOG_LINE_RE = /^(?:>|@\[Quote\]|\[Message\]|\s*\{[\s\S]*"(?:conversationId|conversation_id|sender|recipient|transcriptPath)"\s*:)/i;
const SESSION_HANDOFF_CUE_RE =
  /(?:\b(?:session|conversation|handoff|resume|continue|pick\s+up|previous\s+(?:chat|session|thread)|prior\s+(?:chat|session|thread)|from\s+(?:chat|session|thread)|conv(?:Id)?)\b|(?:^|[^\p{L}\p{N}_])(?:сесси\p{L}*|диалог\p{L}*|чат\p{L}*|продолж\p{L}*|перенес\p{L}*|подхват\p{L}*|контекст\p{L}*|хэндофф\p{L}*))/iu;
const PATH_EXT_AFTER_UUID_RE = /^\.[A-Za-z0-9]{1,8}(?=$|[\s)"'`,:;\]>])/;

const SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const READ_FILE_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "view_code_item",
  "cat_file",
]);

const EDIT_FILE_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "apply_edits",
  "mcp_agy-fast_fast_apply_edits",
]);

const COMMAND_TOOL_NAMES = new Set([
  "run_command",
  "run_checks",
  "mcp_agy-fast_fast_run_checks",
  "execute_command",
  "bash",
  "shell",
  "terminal",
]);

const REWIND_STATUS_RE = /^(?:REWOUND|DELETED|SUPERSEDED|ROLLED_BACK)$/i;
const REWIND_STEP_TYPE_RE = /^(?:REWIND|ROLLBACK|STEP_REWIND|BRANCH_REWIND)$/i;
const CHECKPOINT_STEP_TYPE_RE = /^(?:CHECKPOINT|COMPACTION|COMPACTION_SUMMARY)$/i;
const TOOL_RESULT_STEP_TYPE_RE = /^(?:GENERIC|TOOL_RESULT|TOOL_OUTPUT)$/i;

const CONSTRAINT_LINE_RE =
  /\b(?:must|never|do not|don't|strictly|invariant|constraint|decision|forbidden|required|do NOT|always|keep\b|avoid\b|zero external|read-only|fail-open|fail-closed)\b/i;

const FILE_PATH_EXTRACT_RE =
  /(?:^|[\s(`"'])((?:[A-Za-z]:[\\/]|[./~])?[\w.-]+(?:[\\/][\w.-]+)+\.[A-Za-z0-9]{1,10})(?=$|[\s)`"',:;])/g;

export interface RawTranscriptToolCall {
  id?: string;
  call_id?: string;
  tool_call_id?: string;
  name?: string;
  args?: Record<string, unknown> | string;
  arguments?: Record<string, unknown> | string;
}

export interface ActiveTranscriptStep {
  step_index?: number;
  id?: string;
  call_id?: string;
  tool_call_id?: string;
  source?: string;
  type?: string;
  status?: string;
  error?: unknown;
  created_at?: string;
  model?: string;
  response?: string;
  content?: string;
  summary?: string;
  text?: string;
  message?: string;
  tool_calls?: RawTranscriptToolCall[];
  truncated_fields?: string[];
}

export interface LoadedTranscript {
  steps: ActiveTranscriptStep[];
  rawBytes: number;
  totalLines: number;
  malformedLines: number;
  rewoundSteps: number;
  sourcePath: string;
}

export type HandoffDigestMode = "compact" | "qa";
export type SessionSearchScope = "all" | "qa" | "tools" | "commands";

export interface BuildSessionDigestOptions {
  appDataDir?: string;
  target: string;
  mode?: HandoffDigestMode;
  maxToolChars?: number;
  maxBytes?: number;
  preTurns?: number;
  full?: boolean;
  preserve?: string | string[];
  dropTopics?: string | string[];
  currentConvId?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface SessionDigestResult {
  ok: boolean;
  convId?: string;
  shortId?: string;
  digest: string;
  rawBytes: number;
  outBytes: number;
  estTokens: number;
  reductionPct: number;
  rewoundSteps: number;
  hasCheckpoint: boolean;
  fellBackToQa: boolean;
  error?: string;
}

export interface LocalSessionSummary {
  convId: string;
  shortId: string;
  mtimeMs: number;
  mtimeIso: string;
  rawBytes: number;
  firstUserPrompt: string;
  hasCheckpoint: boolean;
  transcriptPath: string;
}

export interface ListLocalSessionsOptions {
  appDataDir?: string;
  limit?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface SessionSearchMatch {
  convId: string;
  shortId: string;
  mtimeMs: number;
  stepIndex: number | null;
  kind: "user" | "assistant" | "checkpoint" | "tool" | "command";
  snippet: string;
}

export interface SearchLocalSessionsOptions {
  appDataDir?: string;
  query: string;
  scope?: SessionSearchScope;
  regex?: boolean;
  limit?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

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

function hasUnsafeControlChars(p: string): boolean {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}

function getPrivateHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "win32") {
    const userProfile = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const drive = getEnvValue(env, "HOMEDRIVE", platform);
    const homePath = getEnvValue(env, "HOMEPATH", platform);
    const driveHome = drive && homePath ? `${drive}${homePath}`.trim() : "";
    if (driveHome) return driveHome;
    const home = getEnvValue(env, "HOME", platform)?.trim();
    if (home) return home;
  } else {
    const home = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (home) return home;
  }
  try {
    const fallback = os.homedir()?.trim();
    return fallback || null;
  } catch {
    return null;
  }
}

export function resolveHandoffCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    return path.resolve(customCache);
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    return path.join(path.resolve(geminiHome), "cache", "agy-fast");
  }
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  return path.join(path.resolve(home), ".gemini", "cache", "agy-fast");
}

function isOwnedByCurrentUser(st: fs.Stats, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}

function parseBoolConfigValue(val: unknown): boolean | null {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    if (!norm) return null;
    if (DISABLED_VALUES.has(norm)) return false;
    if (ENABLED_VALUES.has(norm)) return true;
  }
  return null;
}

function readSafeHandoffConfigFlag(
  cacheDir: string,
  platform: NodeJS.Platform,
): boolean | null {
  let realCacheDir: string;
  try {
    const dirSt = fs.lstatSync(cacheDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory() || !isOwnedByCurrentUser(dirSt, platform)) {
      return null;
    }
    realCacheDir = fs.realpathSync(cacheDir);
  } catch {
    return null;
  }

  const configPath = path.join(realCacheDir, "config.json");
  let fd: number | undefined;
  try {
    const st = fs.lstatSync(configPath);
    if (
      st.isSymbolicLink() ||
      !st.isFile() ||
      !isOwnedByCurrentUser(st, platform) ||
      st.size > HANDOFF_CONFIG_MAX_BYTES
    ) {
      return null;
    }
    const noFollow =
      platform !== "win32" && typeof fs.constants.O_NOFOLLOW === "number"
        ? fs.constants.O_NOFOLLOW
        : 0;
    fd = fs.openSync(configPath, fs.constants.O_RDONLY | noFollow);
    const fdStat = fs.fstatSync(fd);
    if (
      !fdStat.isFile() ||
      !isOwnedByCurrentUser(fdStat, platform) ||
      fdStat.size > HANDOFF_CONFIG_MAX_BYTES
    ) {
      return null;
    }
    const raw = fs.readFileSync(fd, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parseBoolConfigValue((parsed as Record<string, unknown>).sessionHandoff);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function isSessionHandoffEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const raw = getEnvValue(env, "AGY_FAST_SESSION_HANDOFF", platform)?.trim().toLowerCase();
  if (raw) {
    if (DISABLED_VALUES.has(raw)) return false;
    if (ENABLED_VALUES.has(raw)) return true;
  }
  const cacheDir = resolveHandoffCacheDir(env, platform);
  if (cacheDir) {
    const flag = readSafeHandoffConfigFlag(cacheDir, platform);
    if (flag !== null) return flag;
  }
  return true;
}

export function extractCandidateSessionUuids(
  text: string,
  excludeConvId?: string,
): string[] {
  if (!text || text.length < 36) return [];
  const excluded =
    excludeConvId
      ?.trim()
      .replace(/^conversation:\/\//i, "")
      .trim()
      .toLowerCase() ?? "";

  // Strip fenced code blocks and quoted/JSON-log lines so pasted logs or stack traces
  // never trigger unintended session-handoff injections.
  const sanitized = text
    .replace(CODE_FENCE_STRIP_RE, "\n")
    .split(/\r?\n/)
    .filter((line) => !QUOTED_OR_LOG_LINE_RE.test(line.trim()))
    .join("\n");

  if (sanitized.length < 36) return [];

  const hasExplicitSessionCue = SESSION_HANDOFF_CUE_RE.test(sanitized);
  const seen = new Set<string>();
  const out: string[] = [];
  SESSION_UUID_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SESSION_UUID_RE.exec(sanitized)) !== null) {
    const hasProtocol = Boolean(m[1]);
    const uuid = m[2]!.toLowerCase();
    if (uuid === excluded || seen.has(uuid)) continue;

    if (!hasProtocol) {
      // Reject bare UUIDs embedded inside filesystem paths, URLs, filenames, or JSON strings
      const prevChar = m.index > 0 ? sanitized[m.index - 1]! : "";
      const afterIdx = m.index + m[0].length;
      const nextChar = afterIdx < sanitized.length ? sanitized[afterIdx]! : "";
      const afterSlice = sanitized.slice(afterIdx, afterIdx + 12);
      if (
        prevChar === "/" ||
        prevChar === "\\" ||
        nextChar === "/" ||
        nextChar === "\\" ||
        PATH_EXT_AFTER_UUID_RE.test(afterSlice)
      ) {
        continue;
      }
      // Without `conversation://`, require an explicit session/handoff intent cue
      if (!hasExplicitSessionCue) {
        continue;
      }
    }

    seen.add(uuid);
    out.push(uuid);
    if (out.length >= MAX_CANDIDATE_SESSION_UUIDS) break;
  }
  return out;
}

export function inferAppDataDirFromPath(rawPath?: string): string | null {
  if (!rawPath || typeof rawPath !== "string" || !rawPath.trim()) return null;
  const resolved = path.resolve(rawPath.trim());
  const normalized = resolved.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const marker = "/brain/";
  const idx = lower.lastIndexOf(marker);
  if (idx > 0) {
    const parent = resolved.slice(0, idx);
    if (parent) return parent;
  }
  if (lower.endsWith("/brain")) {
    return path.dirname(resolved);
  }
  return null;
}

export function resolveDefaultAppDataDir(
  options: {
    appDataDir?: string;
    transcriptPath?: string;
    artifactDirectoryPath?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (options.appDataDir?.trim()) {
    if (hasUnsafeControlChars(options.appDataDir)) return null;
    return path.resolve(options.appDataDir.trim());
  }
  const fromArtifact = inferAppDataDirFromPath(options.artifactDirectoryPath);
  if (fromArtifact) return fromArtifact;
  const fromTranscript = inferAppDataDirFromPath(options.transcriptPath);
  if (fromTranscript) return fromTranscript;

  const envAppData = getEnvValue(env, "ANTIGRAVITY_APP_DATA_DIR", platform)?.trim();
  if (envAppData && !hasUnsafeControlChars(envAppData)) {
    return path.resolve(envAppData);
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome && !hasUnsafeControlChars(geminiHome)) {
    return path.join(path.resolve(geminiHome), "antigravity");
  }
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  return path.join(path.resolve(home), ".gemini", "antigravity");
}

function isSafeConvId(convId: string): boolean {
  return (
    Boolean(convId) &&
    SAFE_CONV_ID_RE.test(convId) &&
    convId !== "." &&
    convId !== ".." &&
    !convId.includes("..")
  );
}

export function getTranscriptPathsForSession(
  appDataDir: string,
  convId: string,
): { compactPath: string; fullPath: string } | null {
  if (!appDataDir || !isSafeConvId(convId)) return null;
  const logsDir = path.join(path.resolve(appDataDir), "brain", convId, ".system_generated", "logs");
  return {
    compactPath: path.join(logsDir, "transcript.jsonl"),
    fullPath: path.join(logsDir, "transcript_full.jsonl"),
  };
}

function isRegularFileSync(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function hasLocalTranscriptSync(appDataDir: string, convId: string): boolean {
  const paths = getTranscriptPathsForSession(appDataDir, convId);
  if (!paths) return false;
  return isRegularFileSync(paths.compactPath) || isRegularFileSync(paths.fullPath);
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function stripThinkingFields(raw: Record<string, unknown>): ActiveTranscriptStep {
  const step: ActiveTranscriptStep = {};
  if (typeof raw.step_index === "number" && Number.isInteger(raw.step_index)) {
    step.step_index = raw.step_index;
  } else if (typeof raw.stepIndex === "number" && Number.isInteger(raw.stepIndex)) {
    step.step_index = raw.stepIndex;
  }
  if (typeof raw.id === "string") step.id = raw.id;
  if (typeof raw.call_id === "string") step.call_id = raw.call_id;
  if (typeof raw.tool_call_id === "string") step.tool_call_id = raw.tool_call_id;
  if (typeof raw.source === "string") step.source = raw.source;
  if (typeof raw.type === "string") step.type = raw.type;
  if (typeof raw.status === "string") step.status = raw.status;
  if (raw.error !== undefined) step.error = raw.error;
  if (typeof raw.created_at === "string") step.created_at = raw.created_at;
  if (typeof raw.model === "string") step.model = raw.model;
  if (typeof raw.response === "string") step.response = raw.response;
  if (typeof raw.content === "string") step.content = raw.content;
  if (typeof raw.summary === "string") step.summary = raw.summary;
  if (typeof raw.text === "string") step.text = raw.text;
  if (typeof raw.message === "string") step.message = raw.message;
  if (Array.isArray(raw.tool_calls)) {
    step.tool_calls = raw.tool_calls.filter(isPlainRecord) as RawTranscriptToolCall[];
  }
  if (Array.isArray(raw.truncated_fields)) {
    step.truncated_fields = raw.truncated_fields.filter(
      (f): f is string => typeof f === "string",
    );
  }
  // Explicitly omit `thinking`, `thought`, `thoughts`, `reasoning`, `thinking_summary`.
  return step;
}

function isExplicitlyRewoundStep(raw: Record<string, unknown>): boolean {
  if (
    raw.rewound === true ||
    raw.isRewound === true ||
    raw.is_rewound === true ||
    raw.deleted === true ||
    raw.isDeleted === true ||
    raw.is_deleted === true ||
    raw.superseded === true ||
    raw.is_superseded === true
  ) {
    return true;
  }
  if (typeof raw.status === "string" && REWIND_STATUS_RE.test(raw.status.trim())) {
    return true;
  }
  return false;
}

function getRewindTargetIndex(raw: Record<string, unknown>): number | null {
  const candidates = [
    raw.rewind_to_step_index,
    raw.target_step_index,
    raw.rewindToStepIndex,
    raw.targetStepIndex,
    raw.step_index,
    raw.stepIndex,
  ];
  for (const cand of candidates) {
    if (typeof cand === "number" && Number.isInteger(cand) && cand >= 0) {
      return cand;
    }
  }
  return null;
}

async function streamParseTranscriptFile(filePath: string): Promise<LoadedTranscript> {
  const st = await fsp.stat(filePath);
  const activeSteps: ActiveTranscriptStep[] = [];
  let totalLines = 0;
  let malformedLines = 0;
  let rewoundSteps = 0;

  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      totalLines += 1;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        malformedLines += 1;
        continue;
      }
      if (!isPlainRecord(parsed)) {
        malformedLines += 1;
        continue;
      }

      if (isExplicitlyRewoundStep(parsed)) {
        rewoundSteps += 1;
        continue;
      }

      if (typeof parsed.type === "string" && REWIND_STEP_TYPE_RE.test(parsed.type.trim())) {
        const targetIdx = getRewindTargetIndex(parsed);
        if (targetIdx !== null) {
          const cutIdx = activeSteps.findIndex(
            (s) => typeof s.step_index === "number" && s.step_index >= targetIdx,
          );
          if (cutIdx !== -1) {
            rewoundSteps += activeSteps.length - cutIdx;
            activeSteps.length = cutIdx;
          }
        }
        continue;
      }

      const cleanStep = stripThinkingFields(parsed);
      if (typeof cleanStep.step_index === "number") {
        // Detect implicit branch rollback where Antigravity appends a new branch starting at an earlier step_index
        const lastIdx = activeSteps.length - 1;
        const lastStepIndex = lastIdx >= 0 ? activeSteps[lastIdx]!.step_index : undefined;
        if (lastStepIndex !== undefined && cleanStep.step_index <= lastStepIndex) {
          const cutIdx = activeSteps.findIndex(
            (s) => typeof s.step_index === "number" && s.step_index >= cleanStep.step_index!,
          );
          if (cutIdx !== -1) {
            rewoundSteps += activeSteps.length - cutIdx;
            activeSteps.length = cutIdx;
          }
        }
      }

      activeSteps.push(cleanStep);
    }
  } finally {
    stream.on("error", () => {});
    rl.close();
    stream.destroy();
  }

  return {
    steps: activeSteps,
    rawBytes: st.size,
    totalLines,
    malformedLines,
    rewoundSteps,
    sourcePath: filePath,
  };
}

async function hydrateImportantTruncatedSteps(
  loaded: LoadedTranscript,
  fullPath: string,
): Promise<void> {
  const neededIndices = new Set<number>();
  for (const step of loaded.steps) {
    if (
      typeof step.step_index !== "number" ||
      !Array.isArray(step.truncated_fields) ||
      step.truncated_fields.length === 0
    ) {
      continue;
    }
    const type = step.type ?? "";
    if (
      type === "USER_INPUT" ||
      CHECKPOINT_STEP_TYPE_RE.test(type) ||
      (type === "PLANNER_RESPONSE" && step.truncated_fields.includes("response"))
    ) {
      neededIndices.add(step.step_index);
    }
  }
  if (neededIndices.size === 0) return;

  try {
    const fullStat = await fsp.stat(fullPath);
    if (!fullStat.isFile() || fullStat.size > MAX_HYDRATE_FULL_FILE_BYTES) return;
  } catch {
    return;
  }

  const hydrated = new Map<number, ActiveTranscriptStep>();
  const stream = createReadStream(fullPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isPlainRecord(parsed) || isExplicitlyRewoundStep(parsed)) continue;
      const idx =
        typeof parsed.step_index === "number"
          ? parsed.step_index
          : typeof parsed.stepIndex === "number"
            ? parsed.stepIndex
            : undefined;
      if (idx !== undefined && neededIndices.has(idx)) {
        // Keep latest active copy for that step_index
        hydrated.set(idx, stripThinkingFields(parsed));
      }
    }
  } finally {
    stream.on("error", () => {});
    rl.close();
    stream.destroy();
  }

  for (const step of loaded.steps) {
    if (typeof step.step_index !== "number") continue;
    const replacement = hydrated.get(step.step_index);
    if (!replacement) continue;
    if (replacement.content && step.truncated_fields?.includes("content")) {
      step.content = replacement.content;
    }
    if (replacement.response && step.truncated_fields?.includes("response")) {
      step.response = replacement.response;
    }
    if (replacement.summary && step.truncated_fields?.includes("summary")) {
      step.summary = replacement.summary;
    }
  }
}

export async function loadActiveTranscript(
  compactPath?: string | null,
  fullPath?: string | null,
): Promise<LoadedTranscript> {
  const hasCompact = Boolean(compactPath && isRegularFileSync(compactPath));
  const hasFull = Boolean(fullPath && isRegularFileSync(fullPath));

  if (!hasCompact && !hasFull) {
    throw new Error("No transcript file found");
  }

  if (hasCompact && compactPath) {
    const loaded = await streamParseTranscriptFile(compactPath);
    if (hasFull && fullPath && fullPath !== compactPath) {
      await hydrateImportantTruncatedSteps(loaded, fullPath).catch(() => {});
    }
    return loaded;
  }

  return streamParseTranscriptFile(fullPath!);
}

function unwrapJsonString(val: unknown): string {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through
    }
  }
  return val;
}

function parseToolCallArgs(call: RawTranscriptToolCall): Record<string, unknown> | undefined {
  const raw = call.args ?? call.arguments;
  if (!raw) return undefined;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isPlainRecord(parsed)) return parsed;
    } catch {
      return undefined;
    }
    return undefined;
  }
  return isPlainRecord(raw) ? raw : undefined;
}

function getStepText(step: ActiveTranscriptStep): string {
  const raw =
    step.content ??
    step.summary ??
    step.response ??
    step.text ??
    step.message ??
    "";
  return typeof raw === "string" ? raw : "";
}

function cleanUserText(raw: string): string {
  let text = raw.trim();
  // Unwrap <USER_REQUEST>...</USER_REQUEST> if present
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  if (m?.[1]) {
    text = m[1].trim();
  }
  return text.replace(/\r\n/g, "\n").trim();
}

function cleanToolResultContent(raw: string): string {
  let text = stripAnsi(raw).replace(/\r\n/g, "\n");
  text = text.replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/i, "");
  return text.trim();
}

function collapseToSingleLine(raw: string, maxChars: number): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  if (maxChars <= 3) return sliceSafeChars(single, maxChars);
  return `${sliceSafeChars(single, maxChars - 3)}...`;
}

function normalizeKeywordList(input?: string | string[]): string[] {
  if (!input) return [];
  const rawItems = Array.isArray(input) ? input : input.split(",");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawItems) {
    const cleaned = item.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function matchesAnyKeyword(text: string, keywords: string[]): string | null {
  if (!text || keywords.length === 0) return null;
  const lower = text.toLowerCase();
  for (const kw of keywords) {
    if (lower.includes(kw.toLowerCase())) return kw;
  }
  return null;
}

function getToolPrimaryTarget(name: string, args?: Record<string, unknown>): string {
  if (!args) return "";
  const pathVal =
    args.Path ??
    args.path ??
    args.TargetFile ??
    args.targetFile ??
    args.file_path ??
    args.filePath;
  if (typeof pathVal === "string" && pathVal.trim()) {
    const p = unwrapJsonString(pathVal).trim();
    const start = args.StartLine ?? args.startLine;
    const end = args.EndLine ?? args.endLine;
    if (start !== undefined || end !== undefined) {
      return `${p} L${String(start ?? 1)}-${String(end ?? "")}`;
    }
    return p;
  }
  const cmdVal = args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd;
  if (typeof cmdVal === "string" && cmdVal.trim()) {
    return collapseToSingleLine(unwrapJsonString(cmdVal), 120);
  }
  if (name.includes("apply_edits") && args.edits) {
    const editsStr = typeof args.edits === "string" ? args.edits : JSON.stringify(args.edits);
    return collapseToSingleLine(editsStr, 120);
  }
  if (name.includes("batch_search") && args.queries) {
    const qStr = typeof args.queries === "string" ? args.queries : JSON.stringify(args.queries);
    return collapseToSingleLine(qStr, 120);
  }
  const summaryVal = args.toolSummary ?? args.query ?? args.pattern;
  if (typeof summaryVal === "string" && summaryVal.trim()) {
    return collapseToSingleLine(unwrapJsonString(summaryVal), 100);
  }
  return "";
}

function formatToolCallAndResult(
  call: RawTranscriptToolCall,
  resultStep: ActiveTranscriptStep | undefined,
  maxToolChars: number,
): string {
  const name = (call.name ?? "tool").trim();
  const lowerName = name.toLowerCase();
  const args = parseToolCallArgs(call);
  const target = getToolPrimaryTarget(lowerName, args);
  const callHeader = target ? `${name}(${target})` : `${name}()`;

  const rawResult = resultStep ? cleanToolResultContent(getStepText(resultStep)) : "";

  // Strip verbose read_file bodies by default when maxToolChars < 1000
  if (READ_FILE_TOOL_NAMES.has(lowerName) && maxToolChars < 1000) {
    if (!rawResult) return `  > ${callHeader}`;
    const resultBytes = Buffer.byteLength(rawResult, "utf8");
    const lineCount = rawResult.split("\n").length;
    const firstRawLine = (rawResult.split("\n")[0] ?? "").trim();
    const metaNote = /^(?:Showing lines |Partial read )/i.test(firstRawLine)
      ? `; ${collapseToSingleLine(firstRawLine, 80)}`
      : "";
    return `  > ${callHeader} -> [read_file body stripped; ${formatSpillByteSize(resultBytes)}, ${lineCount} lines${metaNote}]`;
  }

  if (!rawResult) {
    return `  > ${callHeader}`;
  }

  const foldedResult =
    rawResult.length > maxToolChars
      ? truncateHeadTailWithNotice(rawResult, maxToolChars)
      : rawResult;
  const indented = foldedResult
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
  return `  > ${callHeader}\n${indented}`;
}

interface DialogueTurn {
  userText: string;
  userStepIndex: number | null;
  assistantResponses: string[];
  toolTraces: string[];
  errors: string[];
  combinedText: string;
}

function groupStepsIntoTurns(
  steps: ActiveTranscriptStep[],
  maxToolChars: number,
): DialogueTurn[] {
  const turns: DialogueTurn[] = [];
  let current: DialogueTurn | null = null;

  const ensureTurn = (): DialogueTurn => {
    if (!current) {
      current = {
        userText: "",
        userStepIndex: null,
        assistantResponses: [],
        toolTraces: [],
        errors: [],
        combinedText: "",
      };
      turns.push(current);
    }
    return current;
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const type = step.type ?? "";

    if (type === "USER_INPUT") {
      const text = cleanUserText(getStepText(step));
      if (!text) continue;
      current = {
        userText: text,
        userStepIndex: step.step_index ?? null,
        assistantResponses: [],
        toolTraces: [],
        errors: [],
        combinedText: text,
      };
      turns.push(current);
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      const turn = ensureTurn();
      const resp = (step.response ?? "").replace(/\r\n/g, "\n").trim();
      if (resp) {
        turn.assistantResponses.push(resp);
      }

      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length > 0) {
        // Pair following GENERIC/TOOL_RESULT steps until next PLANNER_RESPONSE / USER_INPUT / CHECKPOINT
        const resultSteps: ActiveTranscriptStep[] = [];
        let j = i + 1;
        while (j < steps.length) {
          const nxt = steps[j]!;
          const nt = nxt.type ?? "";
          if (
            nt === "USER_INPUT" ||
            nt === "PLANNER_RESPONSE" ||
            CHECKPOINT_STEP_TYPE_RE.test(nt)
          ) {
            break;
          }
          if (TOOL_RESULT_STEP_TYPE_RE.test(nt)) {
            resultSteps.push(nxt);
          }
          j += 1;
        }
        const byCallId = new Map<string, ActiveTranscriptStep>();
        const byStepIdx = new Map<number, ActiveTranscriptStep>();
        for (const rs of resultSteps) {
          const cid = rs.tool_call_id ?? rs.call_id ?? rs.id;
          if (cid) byCallId.set(cid, rs);
          if (typeof rs.step_index === "number") byStepIdx.set(rs.step_index, rs);
        }

        for (let cIdx = 0; cIdx < calls.length; cIdx++) {
          const call = calls[cIdx]!;
          const cid = call.tool_call_id ?? call.call_id ?? call.id;
          let matchedResult = cid ? byCallId.get(cid) : undefined;
          if (!matchedResult && typeof step.step_index === "number") {
            matchedResult = byStepIdx.get(step.step_index + 1 + cIdx);
          }
          if (!matchedResult && resultSteps.length === calls.length) {
            matchedResult = resultSteps[cIdx];
          }
          turn.toolTraces.push(formatToolCallAndResult(call, matchedResult, maxToolChars));
        }
      }
      continue;
    }

    if (type === "ERROR_MESSAGE") {
      const errText = collapseToSingleLine(
        getStepText(step) || (typeof step.error === "string" ? step.error : ""),
        220,
      );
      if (errText) {
        ensureTurn().errors.push(errText);
      }
    }
  }

  for (const t of turns) {
    t.combinedText = [t.userText, ...t.assistantResponses, ...t.toolTraces, ...t.errors]
      .filter(Boolean)
      .join("\n");
  }

  return turns.filter(
    (t) =>
      t.userText.length > 0 ||
      t.assistantResponses.length > 0 ||
      t.toolTraces.length > 0 ||
      t.errors.length > 0,
  );
}

function renderTurns(
  turns: DialogueTurn[],
  mode: HandoffDigestMode,
  preserveKeywords: string[],
  dropKeywords: string[],
): string {
  const blocks: string[] = [];
  for (const turn of turns) {
    const matchedDrop =
      dropKeywords.length > 0 && !matchesAnyKeyword(turn.combinedText, preserveKeywords)
        ? matchesAnyKeyword(turn.combinedText, dropKeywords)
        : null;
    if (matchedDrop) {
      const summary = collapseToSingleLine(
        turn.userText || turn.assistantResponses[0] || "(folded turn)",
        110,
      );
      blocks.push(`- [folded topic "${matchedDrop}"]: ${summary}`);
      continue;
    }

    const lines: string[] = [];
    if (turn.userText) {
      lines.push(`U: ${turn.userText}`);
    }
    if (mode === "compact" && turn.toolTraces.length > 0) {
      lines.push(...turn.toolTraces);
    }
    if (turn.errors.length > 0) {
      for (const err of turn.errors) {
        lines.push(`ERR: ${err}`);
      }
    }
    for (const resp of turn.assistantResponses) {
      lines.push(`A: ${resp}`);
    }
    if (lines.length > 0) {
      blocks.push(lines.join("\n"));
    }
  }
  return blocks.join("\n\n");
}

function extractPinnedInvariants(
  steps: ActiveTranscriptStep[],
  preserveKeywords: string[],
): string {
  const preservedLines: string[] = [];
  const preservedSeen = new Set<string>();
  const touchedFiles = new Set<string>();
  const constraintLines: string[] = [];
  const constraintSeen = new Set<string>();

  const addPreserved = (line: string) => {
    const norm = collapseToSingleLine(line, 180);
    if (!norm) return;
    const key = norm.toLowerCase();
    if (preservedSeen.has(key) || preservedLines.length >= 10) return;
    preservedSeen.add(key);
    preservedLines.push(norm);
  };

  const addConstraint = (line: string) => {
    const norm = collapseToSingleLine(line, 160);
    if (!norm || norm.length < 12) return;
    const key = norm.toLowerCase();
    if (constraintSeen.has(key) || preservedSeen.has(key) || constraintLines.length >= 6) return;
    constraintSeen.add(key);
    constraintLines.push(norm);
  };

  const scanFilePaths = (text: string) => {
    if (touchedFiles.size >= 16) return;
    FILE_PATH_EXTRACT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FILE_PATH_EXTRACT_RE.exec(text)) !== null) {
      const candidate = m[1]!.replace(/\\/g, "/");
      if (candidate.length > 100 || candidate.startsWith("http")) continue;
      touchedFiles.add(candidate);
      if (touchedFiles.size >= 16) break;
    }
  };

  for (const step of steps) {
    const type = step.type ?? "";
    if (type === "USER_INPUT") {
      const text = cleanUserText(getStepText(step));
      scanFilePaths(text);
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (preserveKeywords.length > 0 && matchesAnyKeyword(trimmed, preserveKeywords)) {
          addPreserved(trimmed);
        } else if (CONSTRAINT_LINE_RE.test(trimmed)) {
          addConstraint(trimmed);
        }
      }
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      const resp = (step.response ?? "").trim();
      if (resp) {
        if (preserveKeywords.length > 0) {
          for (const line of resp.split("\n")) {
            const trimmed = line.trim();
            if (trimmed && matchesAnyKeyword(trimmed, preserveKeywords)) {
              addPreserved(trimmed);
            }
          }
        }
      }
      if (Array.isArray(step.tool_calls)) {
        for (const call of step.tool_calls) {
          const lowerName = (call.name ?? "").toLowerCase();
          const args = parseToolCallArgs(call);
          if (!args) continue;
          if (EDIT_FILE_TOOL_NAMES.has(lowerName)) {
            const p =
              args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.file_path;
            if (typeof p === "string" && p.trim()) {
              touchedFiles.add(unwrapJsonString(p).trim().replace(/\\/g, "/"));
            } else if (args.edits) {
              const editsRaw =
                typeof args.edits === "string" ? args.edits : JSON.stringify(args.edits);
              scanFilePaths(editsRaw);
            }
          }
        }
      }
      continue;
    }

    if (CHECKPOINT_STEP_TYPE_RE.test(type)) {
      const text = getStepText(step);
      scanFilePaths(text);
      if (preserveKeywords.length > 0) {
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (trimmed && matchesAnyKeyword(trimmed, preserveKeywords)) {
            addPreserved(trimmed);
          }
        }
      }
    }
  }

  const out: string[] = [];
  if (preservedLines.length > 0) {
    out.push(`Pinned (${preserveKeywords.join(", ")}):`);
    for (const l of preservedLines) {
      out.push(`- ${l}`);
    }
  }
  if (touchedFiles.size > 0) {
    out.push(`Files: ${[...touchedFiles].slice(0, 14).join(", ")}`);
  }
  if (constraintLines.length > 0) {
    out.push("Constraints / decisions:");
    for (const c of constraintLines) {
      out.push(`- ${c}`);
    }
  }
  return out.join("\n");
}

function buildPreCheckpointTimeline(preSteps: ActiveTranscriptStep[]): string {
  const lines: string[] = [];
  let idx = 0;
  for (const step of preSteps) {
    if (step.type !== "USER_INPUT") continue;
    const text = cleanUserText(getStepText(step));
    if (!text) continue;
    idx += 1;
    lines.push(`${idx}. ${collapseToSingleLine(text, 120)}`);
  }
  return lines.join("\n");
}

function formatHandoffHeader(params: {
  shortId: string;
  rawBytes: number;
  outBytes: number;
  rewoundSteps: number;
}): string {
  const estTokens = Math.max(1, Math.round(params.outBytes / 4));
  const reductionPct =
    params.rawBytes > 0
      ? Math.max(0, Math.min(100, Math.round((1 - params.outBytes / params.rawBytes) * 100)))
      : 0;
  return `[agy-fast handoff] id=${params.shortId} | raw ${formatSpillByteSize(params.rawBytes)} -> ${formatSpillByteSize(params.outBytes)} (~${estTokens} tok, -${reductionPct}%) | stripped ${params.rewoundSteps} rewound`;
}

function resolveTargetSessionSync(
  appDataDir: string,
  rawTarget: string,
): { ok: true; convId: string } | { ok: false; error: string } {
  const cleaned = rawTarget
    .trim()
    .replace(/^conversation:\/\//i, "")
    .trim();
  if (!cleaned) {
    return { ok: false, error: "Target session UUID or prefix cannot be empty." };
  }
  if (!isSafeConvId(cleaned)) {
    return { ok: false, error: `Invalid session target '${rawTarget}'.` };
  }

  if (hasLocalTranscriptSync(appDataDir, cleaned)) {
    return { ok: true, convId: cleaned };
  }

  // Try case-insensitive exact or unique prefix match inside <appDataDir>/brain
  const brainDir = path.join(path.resolve(appDataDir), "brain");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return {
      ok: false,
      error: `Local session '${cleaned}' not found (brain directory unavailable: ${brainDir}).`,
    };
  }

  const lowerTarget = cleaned.toLowerCase();
  const matches: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const name = entry.name;
    if (!isSafeConvId(name)) continue;
    const lowerName = name.toLowerCase();
    if (lowerName === lowerTarget && hasLocalTranscriptSync(appDataDir, name)) {
      return { ok: true, convId: name };
    }
    if (lowerTarget.length >= 4 && lowerName.startsWith(lowerTarget)) {
      if (hasLocalTranscriptSync(appDataDir, name)) {
        matches.push(name);
      }
    }
  }

  if (matches.length === 1) {
    return { ok: true, convId: matches[0]! };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: `Ambiguous session prefix '${cleaned}'; matches ${matches.slice(0, 5).join(", ")}.`,
    };
  }
  return {
    ok: false,
    error: `Local session transcript not found for '${cleaned}' under ${brainDir}.`,
  };
}

function packDigestBodyToBudget(
  sections: Array<{ title: string; body: string; priority: number; keepTail?: boolean }>,
  bodyBudgetBytes: number,
): string {
  const nonEmpty = sections.filter((s) => s.body.trim().length > 0);
  if (nonEmpty.length === 0 || bodyBudgetBytes <= 0) return "";

  const rendered = nonEmpty.map((s) => `## ${s.title}\n${s.body.trim()}`);
  const joined = rendered.join("\n\n");
  if (Buffer.byteLength(joined, "utf8") <= bodyBudgetBytes) {
    return joined;
  }

  const sepBytes = 2 * (nonEmpty.length - 1);
  const avail = Math.max(0, bodyBudgetBytes - sepBytes);
  const totalPriority = nonEmpty.reduce((acc, s) => acc + s.priority, 0);

  // Two-pass weighted water-filling: sections smaller than their weighted share donate surplus
  const rawSizes = rendered.map((r) => Buffer.byteLength(r, "utf8"));
  const budgets = new Array<number>(nonEmpty.length).fill(0);
  const remainingIndices = new Set<number>(nonEmpty.map((_, idx) => idx));
  let remainingBudget = avail;

  while (remainingIndices.size > 0 && remainingBudget > 0) {
    let remPriority = 0;
    for (const idx of remainingIndices) remPriority += nonEmpty[idx]!.priority;
    if (remPriority <= 0) remPriority = totalPriority || 1;

    let anySatisfied = false;
    for (const idx of [...remainingIndices]) {
      const share = Math.floor((remainingBudget * nonEmpty[idx]!.priority) / remPriority);
      if (rawSizes[idx]! <= share) {
        budgets[idx] = rawSizes[idx]!;
        remainingBudget -= rawSizes[idx]!;
        remainingIndices.delete(idx);
        anySatisfied = true;
      }
    }
    if (!anySatisfied) {
      const list = [...remainingIndices];
      for (let k = 0; k < list.length; k++) {
        const idx = list[k]!;
        const remPri = list.slice(k).reduce((acc, i) => acc + nonEmpty[i]!.priority, 0);
        const alloc =
          k === list.length - 1
            ? remainingBudget
            : Math.floor((remainingBudget * nonEmpty[idx]!.priority) / Math.max(1, remPri));
        budgets[idx] = Math.max(0, alloc);
        remainingBudget -= budgets[idx]!;
      }
      break;
    }
  }

  const fittedParts: string[] = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    const sec = nonEmpty[i]!;
    const secBudget = budgets[i] ?? 0;
    if (secBudget < 32) continue;
    const header = `## ${sec.title}\n`;
    const headerBytes = Buffer.byteLength(header, "utf8");
    const contentBudget = secBudget - headerBytes;
    if (contentBudget < 16) continue;
    const rawBody = sec.body.trim();
    const fittedBody =
      Buffer.byteLength(rawBody, "utf8") <= contentBudget
        ? rawBody
        : sec.keepTail
          ? truncateHeadTailWithByteNotice(rawBody, contentBudget)
          : truncateWithByteNotice(rawBody, contentBudget);
    fittedParts.push(`${header}${fittedBody}`);
  }

  const result = fittedParts.join("\n\n");
  return Buffer.byteLength(result, "utf8") <= bodyBudgetBytes
    ? result
    : truncateWithByteNotice(result, bodyBudgetBytes);
}

export async function buildSessionDigest(
  options: BuildSessionDigestOptions,
): Promise<SessionDigestResult> {
  const mode: HandoffDigestMode = options.mode === "qa" ? "qa" : "compact";
  const maxToolChars =
    typeof options.maxToolChars === "number" &&
    Number.isFinite(options.maxToolChars) &&
    options.maxToolChars >= 40
      ? Math.trunc(options.maxToolChars)
      : DEFAULT_HANDOFF_MAX_TOOL_CHARS;
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes >= 256
      ? Math.trunc(options.maxBytes)
      : DEFAULT_HANDOFF_MAX_BYTES;
  const preTurns =
    typeof options.preTurns === "number" && Number.isFinite(options.preTurns) && options.preTurns > 0
      ? Math.trunc(options.preTurns)
      : 0;
  const full = options.full === true;
  const preserveKeywords = normalizeKeywordList(options.preserve);
  const dropKeywords = normalizeKeywordList(options.dropTopics);

  const appDataDir = resolveDefaultAppDataDir({
    appDataDir: options.appDataDir,
    env: options.env,
    platform: options.platform,
  });
  if (!appDataDir) {
    return {
      ok: false,
      digest: "",
      rawBytes: 0,
      outBytes: 0,
      estTokens: 0,
      reductionPct: 0,
      rewoundSteps: 0,
      hasCheckpoint: false,
      fellBackToQa: false,
      error: "Unable to resolve Antigravity appDataDir.",
    };
  }

  const resolved = resolveTargetSessionSync(appDataDir, options.target);
  if (!resolved.ok) {
    return {
      ok: false,
      digest: "",
      rawBytes: 0,
      outBytes: 0,
      estTokens: 0,
      reductionPct: 0,
      rewoundSteps: 0,
      hasCheckpoint: false,
      fellBackToQa: false,
      error: resolved.error,
    };
  }

  const convId = resolved.convId;
  if (
    options.currentConvId &&
    convId.toLowerCase() === options.currentConvId.trim().toLowerCase()
  ) {
    return {
      ok: false,
      convId,
      shortId: convId.slice(0, 8),
      digest: "",
      rawBytes: 0,
      outBytes: 0,
      estTokens: 0,
      reductionPct: 0,
      rewoundSteps: 0,
      hasCheckpoint: false,
      fellBackToQa: false,
      error: "Target session matches current conversationId.",
    };
  }

  const paths = getTranscriptPathsForSession(appDataDir, convId);
  if (!paths) {
    return {
      ok: false,
      digest: "",
      rawBytes: 0,
      outBytes: 0,
      estTokens: 0,
      reductionPct: 0,
      rewoundSteps: 0,
      hasCheckpoint: false,
      fellBackToQa: false,
      error: `Invalid session ID '${convId}'.`,
    };
  }

  let loaded: LoadedTranscript;
  try {
    loaded = await loadActiveTranscript(paths.compactPath, paths.fullPath);
  } catch (err) {
    return {
      ok: false,
      convId,
      shortId: convId.slice(0, 8),
      digest: "",
      rawBytes: 0,
      outBytes: 0,
      estTokens: 0,
      reductionPct: 0,
      rewoundSteps: 0,
      hasCheckpoint: false,
      fellBackToQa: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const shortId = convId.slice(0, 8);
  let lastCheckpointIdx = -1;
  for (let i = loaded.steps.length - 1; i >= 0; i--) {
    const st = loaded.steps[i]!;
    if (
      (typeof st.type === "string" && CHECKPOINT_STEP_TYPE_RE.test(st.type.trim())) ||
      st.source === "CHECKPOINT"
    ) {
      lastCheckpointIdx = i;
      break;
    }
  }
  const hasCheckpoint = lastCheckpointIdx !== -1;

  const pinnedText = extractPinnedInvariants(loaded.steps, preserveKeywords);

  // Reserve space for header line + blank line separator
  const worstCaseHeader = formatHandoffHeader({
    shortId,
    rawBytes: loaded.rawBytes,
    outBytes: maxBytes,
    rewoundSteps: loaded.rewoundSteps,
  });
  const headerReserveBytes = Buffer.byteLength(worstCaseHeader, "utf8") + 16;
  const bodyBudget = Math.max(120, maxBytes - headerReserveBytes);

  let fellBackToQa = false;
  let body = "";

  if (hasCheckpoint && !full) {
    const preSteps = loaded.steps.slice(0, lastCheckpointIdx);
    const checkpointStep = loaded.steps[lastCheckpointIdx]!;
    const postSteps = loaded.steps.slice(lastCheckpointIdx + 1);

    const preTimeline = buildPreCheckpointTimeline(preSteps);
    let preSectionBody = preTimeline;
    if (preTurns > 0) {
      const allPreTurns = groupStepsIntoTurns(preSteps, maxToolChars);
      const tailPre = allPreTurns.slice(-preTurns);
      const tailRendered = renderTurns(tailPre, mode, preserveKeywords, dropKeywords);
      if (tailRendered) {
        preSectionBody = preTimeline
          ? `${preTimeline}\n\nRecent pre-checkpoint turns:\n${tailRendered}`
          : tailRendered;
      }
    }

    const checkpointText = getStepText(checkpointStep).replace(/\r\n/g, "\n").trim();
    const postTurns = groupStepsIntoTurns(postSteps, maxToolChars);
    let postRendered = renderTurns(postTurns, mode, preserveKeywords, dropKeywords);

    const buildSections = (postBody: string) => [
      { title: "Pinned Invariants", body: pinnedText, priority: 2 },
      { title: "Pre-Checkpoint Requests", body: preSectionBody, priority: 1.5 },
      { title: "Latest Checkpoint", body: checkpointText, priority: 3.5 },
      {
        title: fellBackToQa ? "Post-Checkpoint Dialogue (qa fallback)" : "Post-Checkpoint Dialogue",
        body: postBody,
        priority: 4,
        keepTail: true,
      },
    ];

    // Graceful fallback to qa-only if compact tool traces overflow bodyBudget
    if (mode === "compact" && postTurns.some((t) => t.toolTraces.length > 0)) {
      const tentativeBytes = Buffer.byteLength(
        buildSections(postRendered)
          .filter((s) => s.body.trim())
          .map((s) => `## ${s.title}\n${s.body.trim()}`)
          .join("\n\n"),
        "utf8",
      );
      if (tentativeBytes > bodyBudget) {
        const qaRendered = renderTurns(postTurns, "qa", preserveKeywords, dropKeywords);
        if (Buffer.byteLength(qaRendered, "utf8") < Buffer.byteLength(postRendered, "utf8")) {
          fellBackToQa = true;
          postRendered = qaRendered;
        }
      }
    }

    body = packDigestBodyToBudget(buildSections(postRendered), bodyBudget);
  } else {
    const allTurns = groupStepsIntoTurns(loaded.steps, maxToolChars);
    let dialogueRendered = renderTurns(allTurns, mode, preserveKeywords, dropKeywords);
    const checkpointText =
      hasCheckpoint ? getStepText(loaded.steps[lastCheckpointIdx]!).replace(/\r\n/g, "\n").trim() : "";

    const buildSections = (dialogueBody: string) => [
      { title: "Pinned Invariants", body: pinnedText, priority: 2 },
      ...(checkpointText
        ? [{ title: "Latest Checkpoint", body: checkpointText, priority: 2.5 }]
        : []),
      {
        title: fellBackToQa ? "Session Dialogue (qa fallback)" : "Session Dialogue",
        body: dialogueBody,
        priority: 5,
        keepTail: true,
      },
    ];

    if (mode === "compact" && allTurns.some((t) => t.toolTraces.length > 0)) {
      const tentativeBytes = Buffer.byteLength(
        buildSections(dialogueRendered)
          .filter((s) => s.body.trim())
          .map((s) => `## ${s.title}\n${s.body.trim()}`)
          .join("\n\n"),
        "utf8",
      );
      if (tentativeBytes > bodyBudget) {
        const qaRendered = renderTurns(allTurns, "qa", preserveKeywords, dropKeywords);
        if (Buffer.byteLength(qaRendered, "utf8") < Buffer.byteLength(dialogueRendered, "utf8")) {
          fellBackToQa = true;
          dialogueRendered = qaRendered;
        }
      }
    }

    body = packDigestBodyToBudget(buildSections(dialogueRendered), bodyBudget);
  }

  // Finalize exact header with real outBytes while strictly guaranteeing <= maxBytes
  const assemble = (bodyStr: string): string => {
    const trimmedBody = bodyStr.trim();
    const probeHeader = formatHandoffHeader({
      shortId,
      rawBytes: loaded.rawBytes,
      outBytes: Buffer.byteLength(trimmedBody, "utf8") + 100,
      rewoundSteps: loaded.rewoundSteps,
    });
    const estTotal = trimmedBody
      ? Buffer.byteLength(`${probeHeader}\n\n${trimmedBody}`, "utf8")
      : Buffer.byteLength(probeHeader, "utf8");
    const finalHeader = formatHandoffHeader({
      shortId,
      rawBytes: loaded.rawBytes,
      outBytes: estTotal,
      rewoundSteps: loaded.rewoundSteps,
    });
    let combined = trimmedBody ? `${finalHeader}\n\n${trimmedBody}` : finalHeader;
    const actualBytes = Buffer.byteLength(combined, "utf8");
    if (actualBytes !== estTotal) {
      const exactHeader = formatHandoffHeader({
        shortId,
        rawBytes: loaded.rawBytes,
        outBytes: actualBytes,
        rewoundSteps: loaded.rewoundSteps,
      });
      combined = trimmedBody ? `${exactHeader}\n\n${trimmedBody}` : exactHeader;
    }
    return combined;
  };

  let digest = assemble(body);
  if (Buffer.byteLength(digest, "utf8") > maxBytes) {
    const excess = Buffer.byteLength(digest, "utf8") - maxBytes;
    const currentBodyBytes = Buffer.byteLength(body, "utf8");
    if (currentBodyBytes > excess + 40) {
      body = truncateWithByteNotice(body, currentBodyBytes - excess - 16);
      digest = assemble(body);
    }
    if (Buffer.byteLength(digest, "utf8") > maxBytes) {
      digest = sliceUtf8Bytes(digest, maxBytes);
    }
  }

  const outBytes = Buffer.byteLength(digest, "utf8");
  const estTokens = Math.max(1, Math.round(outBytes / 4));
  const reductionPct =
    loaded.rawBytes > 0
      ? Math.max(0, Math.min(100, Math.round((1 - outBytes / loaded.rawBytes) * 100)))
      : 0;

  return {
    ok: true,
    convId,
    shortId,
    digest,
    rawBytes: loaded.rawBytes,
    outBytes,
    estTokens,
    reductionPct,
    rewoundSteps: loaded.rewoundSteps,
    hasCheckpoint,
    fellBackToQa,
  };
}

async function scanRecentSessionCandidates(
  appDataDir: string,
): Promise<Array<{ convId: string; mtimeMs: number; rawBytes: number; transcriptPath: string }>> {
  const brainDir = path.join(path.resolve(appDataDir), "brain");
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: Array<{ convId: string; mtimeMs: number; rawBytes: number; transcriptPath: string }> =
    [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const convId = entry.name;
    if (!isSafeConvId(convId)) continue;
    const paths = getTranscriptPathsForSession(appDataDir, convId);
    if (!paths) continue;

    let chosenPath: string | null = null;
    let stat: fs.Stats | null = null;
    for (const candidate of [paths.compactPath, paths.fullPath]) {
      try {
        const st = await fsp.stat(candidate);
        if (st.isFile()) {
          chosenPath = candidate;
          stat = st;
          break;
        }
      } catch {
        // try next
      }
    }
    if (chosenPath && stat) {
      found.push({
        convId,
        mtimeMs: stat.mtimeMs,
        rawBytes: stat.size,
        transcriptPath: chosenPath,
      });
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.convId.localeCompare(b.convId));
  return found;
}

async function inspectSessionHeaderMetadata(
  transcriptPath: string,
): Promise<{ firstUserPrompt: string; hasCheckpoint: boolean }> {
  let firstUserPrompt = "";
  let hasCheckpoint = false;

  const stream = createReadStream(transcriptPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isPlainRecord(parsed) || isExplicitlyRewoundStep(parsed)) continue;
      const type = typeof parsed.type === "string" ? parsed.type : "";
      if (!firstUserPrompt && type === "USER_INPUT") {
        const raw =
          typeof parsed.content === "string"
            ? parsed.content
            : typeof parsed.text === "string"
              ? parsed.text
              : "";
        const cleaned = cleanUserText(raw);
        if (cleaned) {
          firstUserPrompt = collapseToSingleLine(cleaned, 110);
        }
      }
      if (CHECKPOINT_STEP_TYPE_RE.test(type) || parsed.source === "CHECKPOINT") {
        hasCheckpoint = true;
      }
    }
  } finally {
    stream.on("error", () => {});
    rl.close();
    stream.destroy();
  }

  return { firstUserPrompt, hasCheckpoint };
}

export async function listLocalSessions(
  options: ListLocalSessionsOptions = {},
): Promise<LocalSessionSummary[]> {
  const limit =
    typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit >= 1
      ? Math.min(100, Math.trunc(options.limit))
      : 15;
  const appDataDir = resolveDefaultAppDataDir({
    appDataDir: options.appDataDir,
    env: options.env,
    platform: options.platform,
  });
  if (!appDataDir) return [];

  const candidates = (await scanRecentSessionCandidates(appDataDir)).slice(0, limit);
  const results: LocalSessionSummary[] = [];
  for (const item of candidates) {
    try {
      const meta = await inspectSessionHeaderMetadata(item.transcriptPath);
      results.push({
        convId: item.convId,
        shortId: item.convId.slice(0, 8),
        mtimeMs: item.mtimeMs,
        mtimeIso: new Date(item.mtimeMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
        rawBytes: item.rawBytes,
        firstUserPrompt: meta.firstUserPrompt || "(no user prompt)",
        hasCheckpoint: meta.hasCheckpoint,
        transcriptPath: item.transcriptPath,
      });
    } catch {
      // Skip unreadable files
    }
  }
  return results;
}

export function formatLocalSessionList(
  sessions: LocalSessionSummary[],
  maxBytes = DEFAULT_HANDOFF_MAX_BYTES,
): string {
  if (sessions.length === 0) {
    return "No local Antigravity session transcripts found.";
  }
  const lines = [`Local Antigravity sessions (${sessions.length}):`];
  for (const s of sessions) {
    const cp = s.hasCheckpoint ? " [checkpoint]" : "";
    lines.push(
      `- ${s.shortId} (${s.convId}) | ${s.mtimeIso} | ${formatSpillByteSize(s.rawBytes)}${cp} | ${s.firstUserPrompt}`,
    );
  }
  const text = lines.join("\n");
  return Buffer.byteLength(text, "utf8") <= maxBytes
    ? text
    : truncateWithByteNotice(text, maxBytes);
}

function buildSearchMatcher(
  query: string,
  useRegex: boolean,
): (text: string) => { index: number; length: number } | null {
  if (useRegex) {
    const re = new RegExp(query, "i");
    return (text: string) => {
      const m = re.exec(text);
      return m ? { index: m.index, length: m[0]!.length } : null;
    };
  }
  const needle = query.toLowerCase();
  return (text: string) => {
    const idx = text.toLowerCase().indexOf(needle);
    return idx !== -1 ? { index: idx, length: needle.length } : null;
  };
}

function extractMatchSnippet(text: string, index: number, matchLen: number, maxChars = 170): string {
  const normalized = text.replace(/\s+/g, " ");
  if (normalized.length <= maxChars) return normalized.trim();
  // Approximate index in normalized string by slicing around raw index first
  const rawWindowStart = Math.max(0, index - 70);
  const rawWindowEnd = Math.min(text.length, index + matchLen + 110);
  let snippet = text.slice(rawWindowStart, rawWindowEnd).replace(/\s+/g, " ").trim();
  if (rawWindowStart > 0) snippet = `...${snippet}`;
  if (rawWindowEnd < text.length) snippet = `${snippet}...`;
  return collapseToSingleLine(snippet, maxChars);
}

export async function searchLocalSessions(
  options: SearchLocalSessionsOptions,
): Promise<SessionSearchMatch[]> {
  const query = options.query?.trim() ?? "";
  if (!query) {
    throw new Error("Search query cannot be empty.");
  }
  const scope: SessionSearchScope = options.scope ?? "all";
  const limit =
    typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit >= 1
      ? Math.min(100, Math.trunc(options.limit))
      : 15;
  const matcher = buildSearchMatcher(query, options.regex === true);

  const appDataDir = resolveDefaultAppDataDir({
    appDataDir: options.appDataDir,
    env: options.env,
    platform: options.platform,
  });
  if (!appDataDir) return [];

  const candidates = (await scanRecentSessionCandidates(appDataDir)).slice(0, 50);
  const matches: SessionSearchMatch[] = [];

  for (const item of candidates) {
    if (matches.length >= limit) break;
    let loaded: LoadedTranscript;
    try {
      loaded = await streamParseTranscriptFile(item.transcriptPath);
    } catch {
      continue;
    }

    const wantQa = scope === "all" || scope === "qa";
    const wantTools = scope === "all" || scope === "tools";
    const wantCommands = scope === "all" || scope === "commands";

    let lastPlannerHadCommand = false;

    for (const step of loaded.steps) {
      if (matches.length >= limit) break;
      const type = step.type ?? "";
      const stepIndex = typeof step.step_index === "number" ? step.step_index : null;

      if (type === "USER_INPUT") {
        lastPlannerHadCommand = false;
        if (!wantQa) continue;
        const text = cleanUserText(getStepText(step));
        const hit = matcher(text);
        if (hit) {
          matches.push({
            convId: item.convId,
            shortId: item.convId.slice(0, 8),
            mtimeMs: item.mtimeMs,
            stepIndex,
            kind: "user",
            snippet: extractMatchSnippet(text, hit.index, hit.length),
          });
        }
        continue;
      }

      if (CHECKPOINT_STEP_TYPE_RE.test(type) || step.source === "CHECKPOINT") {
        lastPlannerHadCommand = false;
        if (!wantQa) continue;
        const text = getStepText(step);
        const hit = matcher(text);
        if (hit) {
          matches.push({
            convId: item.convId,
            shortId: item.convId.slice(0, 8),
            mtimeMs: item.mtimeMs,
            stepIndex,
            kind: "checkpoint",
            snippet: extractMatchSnippet(text, hit.index, hit.length),
          });
        }
        continue;
      }

      if (type === "PLANNER_RESPONSE") {
        // NEVER search `thinking` — already stripped by streamParseTranscriptFile
        if (wantQa && typeof step.response === "string" && step.response) {
          const hit = matcher(step.response);
          if (hit) {
            matches.push({
              convId: item.convId,
              shortId: item.convId.slice(0, 8),
              mtimeMs: item.mtimeMs,
              stepIndex,
              kind: "assistant",
              snippet: extractMatchSnippet(step.response, hit.index, hit.length),
            });
            if (matches.length >= limit) break;
          }
        }

        const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        lastPlannerHadCommand = calls.some((c) =>
          COMMAND_TOOL_NAMES.has((c.name ?? "").toLowerCase()),
        );

        if (wantTools || wantCommands) {
          for (const call of calls) {
            if (matches.length >= limit) break;
            const callName = (call.name ?? "").trim();
            const isCmd = COMMAND_TOOL_NAMES.has(callName.toLowerCase());
            if (!wantTools && !(wantCommands && isCmd)) continue;
            const args = parseToolCallArgs(call);
            const argsText = args
              ? Object.entries(args)
                  .map(([k, v]) => `${k}=${unwrapJsonString(typeof v === "string" ? v : JSON.stringify(v))}`)
                  .join(" ")
              : "";
            const haystack = `${callName} ${argsText}`.trim();
            const hit = matcher(haystack);
            if (hit) {
              matches.push({
                convId: item.convId,
                shortId: item.convId.slice(0, 8),
                mtimeMs: item.mtimeMs,
                stepIndex,
                kind: isCmd ? "command" : "tool",
                snippet: extractMatchSnippet(haystack, hit.index, hit.length),
              });
            }
          }
        }
        continue;
      }

      if (TOOL_RESULT_STEP_TYPE_RE.test(type)) {
        if (!wantTools && !(wantCommands && lastPlannerHadCommand)) continue;
        const text = cleanToolResultContent(getStepText(step));
        const hit = matcher(text);
        if (hit) {
          matches.push({
            convId: item.convId,
            shortId: item.convId.slice(0, 8),
            mtimeMs: item.mtimeMs,
            stepIndex,
            kind: lastPlannerHadCommand ? "command" : "tool",
            snippet: extractMatchSnippet(text, hit.index, hit.length),
          });
        }
      }
    }
  }

  return matches;
}

export function formatSessionSearchResults(
  matches: SessionSearchMatch[],
  query: string,
  scope: SessionSearchScope,
  maxBytes = DEFAULT_HANDOFF_MAX_BYTES,
): string {
  if (matches.length === 0) {
    return `No session matches for "${query}" (scope: ${scope}).`;
  }
  const lines = [`Session search matches for "${query}" (scope: ${scope}, ${matches.length} hit${matches.length === 1 ? "" : "s"}):`];
  for (const m of matches) {
    const stepLabel = m.stepIndex !== null ? `#${m.stepIndex}` : "#?";
    lines.push(`- ${m.shortId} ${stepLabel} [${m.kind}] ${m.snippet}`);
  }
  const text = lines.join("\n");
  return Buffer.byteLength(text, "utf8") <= maxBytes
    ? text
    : truncateWithByteNotice(text, maxBytes);
}
