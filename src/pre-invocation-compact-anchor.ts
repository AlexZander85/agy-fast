import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPostCompactAnchor,
  clearUnresolvedOnCleanCommit,
  DEFAULT_ANCHOR_MAX_BYTES,
  findLatestCheckpointMarker,
  type UnresolvedCheckFailure,
} from "./utils/post-compact-anchor.js";
import { getUpdaterPaths } from "./utils/updater-core.js";

export const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_STDIN_BYTES = 256 * 1024;
const MAX_PRUNE_SCAN = 200;
const COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;
const SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

let tmpWriteSeq = 0;

export interface PreInvocationPayload {
  hookEventName?: string;
  hook_event_name?: string;
  conversationId?: string;
  conversation_id?: string;
  sessionId?: string;
  session_id?: string;
  transcriptPath?: string;
  transcript_path?: string;
  cwd?: string;
  workspacePaths?: string[];
  workspace_paths?: string[];
  workspaceRoots?: string[];
  workspace_roots?: string[];
  lastUserInput?: string;
  last_user_input?: string;
  prompt?: string;
  userPrompt?: string;
  user_prompt?: string;
  userInput?: string;
  user_input?: string;
  command?: string;
  slashCommand?: string;
  slash_command?: string;
  unresolvedFailures?: UnresolvedCheckFailure[];
  modifiedFiles?: string[];
}

export interface InjectedSystemMessageStep {
  systemMessage: {
    systemMessage: string;
  };
}

export interface CompactAnchorHookResponse {
  injectSteps?: InjectedSystemMessageStep[];
}

export interface EvaluateCompactAnchorOptions {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  configPath?: string;
  nowMs?: number;
  maxBytes?: number;
  skipGit?: boolean;
}

interface PersistedCompactAnchorState {
  conversationId: string;
  lastInjectedEpisodeKey: string;
  updatedAt: string;
  unresolvedFailures?: UnresolvedCheckFailure[];
}

function readJsonFileSync<T>(filePath: string): T | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomicallySync(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${++tmpWriteSeq}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      fs.copyFileSync(tmpPath, filePath);
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

function isCompactAnchorEnabled(
  env: NodeJS.ProcessEnv,
  configPath: string,
): boolean {
  const rawEnv = env.AGY_FAST_COMPACT_ANCHOR?.trim().toLowerCase();
  if (rawEnv === "0" || rawEnv === "false" || rawEnv === "off") {
    return false;
  }
  if (rawEnv === "1" || rawEnv === "true" || rawEnv === "on") {
    return true;
  }
  const cfg = readJsonFileSync<{ compactAnchor?: unknown }>(configPath);
  if (cfg && cfg.compactAnchor === false) {
    return false;
  }
  return true;
}

function isCompactInvocation(payload: PreInvocationPayload): boolean {
  const candidates = [
    payload.lastUserInput,
    payload.last_user_input,
    payload.prompt,
    payload.userPrompt,
    payload.user_prompt,
    payload.userInput,
    payload.user_input,
    payload.command,
    payload.slashCommand,
    payload.slash_command,
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && COMPACT_CMD_RE.test(cand.trim())) {
      return true;
    }
  }
  return false;
}

function resolveTranscriptPath(payload: PreInvocationPayload): string {
  const raw =
    typeof payload.transcriptPath === "string"
      ? payload.transcriptPath.trim()
      : typeof payload.transcript_path === "string"
        ? payload.transcript_path.trim()
        : "";
  return raw;
}

function resolveConversationId(
  payload: PreInvocationPayload,
  transcriptPath: string,
): string {
  for (const cand of [
    payload.conversationId,
    payload.conversation_id,
    payload.sessionId,
    payload.session_id,
  ]) {
    if (typeof cand === "string" && cand.trim()) {
      return cand.trim();
    }
  }
  return crypto
    .createHash("sha256")
    .update(path.resolve(transcriptPath))
    .digest("hex")
    .slice(0, 24);
}

function toSafeStateFilename(convId: string): string {
  if (
    SAFE_CONV_ID_RE.test(convId) &&
    convId !== "." &&
    convId !== ".." &&
    !convId.includes("..")
  ) {
    return `${convId}.json`;
  }
  const hash = crypto.createHash("sha256").update(convId).digest("hex").slice(0, 24);
  return `${hash}.json`;
}

function resolveWorkspaceCwd(payload: PreInvocationPayload): string {
  const lists = [
    payload.workspacePaths,
    payload.workspace_paths,
    payload.workspaceRoots,
    payload.workspace_roots,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        const dir = path.resolve(item.trim());
        try {
          if (fs.statSync(dir).isDirectory()) return dir;
        } catch {
          // Ignore non-existent entries
        }
      }
    }
  }
  if (typeof payload.cwd === "string" && payload.cwd.trim()) {
    const dir = path.resolve(payload.cwd.trim());
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // Ignore non-existent cwd
    }
  }
  return "";
}

function inspectGitStateFast(cwd: string): {
  modifiedFiles: string[];
  isDirty: boolean;
  headSha: string | null;
} {
  if (!cwd) return { modifiedFiles: [], isDirty: false, headSha: null };
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
  };
  try {
    const res = spawnSync(
      "git",
      ["-c", "core.quotepath=false", "status", "--porcelain"],
      {
        cwd,
        encoding: "utf8",
        timeout: 400,
        windowsHide: true,
        env: gitEnv,
      },
    );
    if (res.error || res.status !== 0) {
      return { modifiedFiles: [], isDirty: false, headSha: null };
    }
    const files: string[] = [];
    for (const line of (res.stdout || "").split(/\r?\n/)) {
      if (line.length < 4) continue;
      let filePart = line.slice(3).trim();
      if (!filePart) continue;
      const arrowIdx = filePart.indexOf(" -> ");
      if (arrowIdx !== -1) {
        filePart = filePart.slice(arrowIdx + 4).trim();
      }
      files.push(filePart);
      if (files.length >= 25) break;
    }
    const isDirty = files.length > 0;
    let headSha: string | null = null;
    if (!isDirty) {
      const shaRes = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd,
        encoding: "utf8",
        timeout: 300,
        windowsHide: true,
        env: gitEnv,
      });
      if (!shaRes.error && shaRes.status === 0) {
        headSha = (shaRes.stdout || "").trim() || null;
      }
    }
    return { modifiedFiles: files, isDirty, headSha };
  } catch {
    return { modifiedFiles: [], isDirty: false, headSha: null };
  }
}

function pruneStaleStateFiles(
  stateDir: string,
  nowMs: number,
  excludeFile: string,
): void {
  try {
    const entries = fs.readdirSync(stateDir, { withFileTypes: true });
    const cutoff = nowMs - STATE_TTL_MS;
    let scanned = 0;
    for (const entry of entries) {
      if (scanned >= MAX_PRUNE_SCAN) break;
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      scanned++;
      const fullPath = path.join(stateDir, entry.name);
      if (fullPath === excludeFile) continue;
      try {
        const st = fs.statSync(fullPath);
        if (st.mtimeMs < cutoff) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // Ignore per-file stat/unlink failures
      }
    }
  } catch {
    // Fail open on prune errors
  }
}

/**
 * Pure, testable evaluation of the Antigravity `PreInvocation` post-compact anchor hook:
 * - Zero injection before the first `CHECKPOINT` in `transcript.jsonl` (0% KV-cache impact).
 * - Fires strictly ONCE per compaction episode (`compactionEpisodeKey`) per conversation.
 * - Skips `/compact` invocations and respects `AGY_FAST_COMPACT_ANCHOR=0` / `config.json` `compactAnchor: false`.
 * - Strictly omits `metadata` on the injected step to avoid Antigravity host panics.
 */
export function evaluateCompactAnchorHook(
  payload: PreInvocationPayload | null | undefined,
  opts: EvaluateCompactAnchorOptions = {},
): CompactAnchorHookResponse {
  try {
    if (!payload || typeof payload !== "object") return {};

    const env = opts.env ?? process.env;
    const updaterPaths = getUpdaterPaths(env);
    const configPath = opts.configPath ?? updaterPaths.configFile;

    if (!isCompactAnchorEnabled(env, configPath)) {
      return {};
    }

    if (isCompactInvocation(payload)) {
      return {};
    }

    const transcriptPath = resolveTranscriptPath(payload);
    if (!transcriptPath) {
      return {};
    }

    try {
      if (!fs.statSync(transcriptPath).isFile()) {
        return {};
      }
    } catch {
      return {};
    }

    // Fast-path: no CHECKPOINT in transcript -> 0% cache impact during normal sessions
    const marker = findLatestCheckpointMarker(transcriptPath);
    if (!marker) {
      return {};
    }

    // Freshness gate: only inject right after a fresh compaction boundary.
    // Stale checkpoints from earlier turns/days must never disturb warm KV-cache sessions.
    if ((marker.userTurnsAfter ?? 0) > 1 || (marker.assistantTurnsAfter ?? 0) > 2) {
      return {};
    }

    const convId = resolveConversationId(payload, transcriptPath);
    const stateDir =
      opts.stateDir ?? path.join(updaterPaths.cacheDir, "compact-anchor-state");
    const stateFile = path.join(stateDir, toSafeStateFilename(convId));

    const existing = readJsonFileSync<PersistedCompactAnchorState>(stateFile);
    if (
      existing?.lastInjectedEpisodeKey === marker.key ||
      (marker.timestamp &&
        typeof existing?.lastInjectedEpisodeKey === "string" &&
        existing.lastInjectedEpisodeKey.endsWith(`:${marker.timestamp}`))
    ) {
      return {};
    }

    const cwd = resolveWorkspaceCwd(payload);
    let unresolvedFailures: UnresolvedCheckFailure[] = Array.isArray(
      payload.unresolvedFailures,
    )
      ? payload.unresolvedFailures
      : Array.isArray(existing?.unresolvedFailures)
        ? existing.unresolvedFailures
        : [];

    let modifiedFiles: string[] = Array.isArray(payload.modifiedFiles)
      ? payload.modifiedFiles
      : [];

    if (!opts.skipGit && cwd && (!Array.isArray(payload.modifiedFiles) || unresolvedFailures.length > 0)) {
      const gitState = inspectGitStateFast(cwd);
      if (!Array.isArray(payload.modifiedFiles)) {
        modifiedFiles = gitState.modifiedFiles;
      }
      if (unresolvedFailures.length > 0 && !gitState.isDirty && gitState.headSha) {
        unresolvedFailures = clearUnresolvedOnCleanCommit(
          unresolvedFailures,
          gitState.headSha,
          false,
        );
      }
    }

    const anchorText = buildPostCompactAnchor({
      transcriptPath,
      cwd: cwd || undefined,
      unresolvedFailures,
      modifiedFiles,
      maxBytes: opts.maxBytes ?? DEFAULT_ANCHOR_MAX_BYTES,
    });

    if (!anchorText) {
      return {};
    }

    const nowMs = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs)
      ? opts.nowMs
      : Date.now();

    const nextState: PersistedCompactAnchorState = {
      conversationId: convId,
      lastInjectedEpisodeKey: marker.key,
      updatedAt: new Date(nowMs).toISOString(),
      ...(unresolvedFailures.length > 0 ? { unresolvedFailures } : {}),
    };

    try {
      writeJsonAtomicallySync(stateFile, nextState);
      pruneStaleStateFiles(stateDir, nowMs, stateFile);
    } catch {
      // Fail open: still return the anchor even if cache directory is read-only
    }

    // Strictly omit `metadata` from the injected step to avoid Antigravity host panics
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: anchorText,
          },
        },
      ],
    };
  } catch {
    return {};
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
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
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
      writeAndExit("{}\n");
      return;
    }

    let payload: PreInvocationPayload;
    try {
      payload = JSON.parse(raw) as PreInvocationPayload;
    } catch {
      writeAndExit("{}\n");
      return;
    }

    const response = evaluateCompactAnchorHook(payload, { env: process.env });
    writeAndExit(`${JSON.stringify(response)}\n`);
  } catch {
    writeAndExit("{}\n");
  }
}

function shouldAutoRunMain(): boolean {
  let selfPath: string;
  try {
    selfPath = path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
  const base = path.basename(selfPath);
  if (
    base !== "pre-invocation-compact-anchor.mjs" &&
    base !== "pre-invocation-compact-anchor.ts"
  ) {
    return false;
  }
  const entry = process.argv[1];
  if (!entry) return true; // Loaded via hooks.json `node -e "... import(pathToFileURL(s).href) ..."`
  try {
    if (path.resolve(entry) === selfPath) return true;
    return fs.realpathSync(entry) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (shouldAutoRunMain()) {
  void main();
}
