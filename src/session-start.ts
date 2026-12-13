import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { truncateWithByteNotice } from "./utils/output-filter.js";
import {
  formatSessionStartCompatNotice,
  readSavedEditsFormat,
  resolveHostCompat,
} from "./utils/host-compat.js";
import {
  buildWorkspaceSnapshot,
  detectOversizedWorkspaceRuleFiles,
  formatRuleLimitNotice,
} from "./utils/snapshot.js";
import { resolveSessionWorkspaceDir } from "./utils/session-workspace.js";
import { readFreshLedgerSummary } from "./utils/state-ledger.js";
import {
  consumeSnapshotUpdateNotice,
  readInstalledVersion,
  readUpdateState,
  resolveUpdaterSettings,
  shouldTriggerBackgroundCheck,
  spawnBackgroundUpdateCheck,
  writeUpdateState,
} from "./utils/updater-core.js";

interface SessionStartPayload {
  cwd?: string;
  source?: string;
  workspacePaths?: string[];
  workspace_paths?: string[];
  workspaceRoots?: string[];
  workspace_roots?: string[];
  transcriptPath?: string;
  transcript_path?: string;
  artifactDirectoryPath?: string;
  artifact_directory_path?: string;
  modelName?: string;
  model_name?: string;
  hookEventName?: string;
  hook_event_name?: string;
  isSubagent?: unknown;
  is_subagent?: unknown;
  parentConversationId?: unknown;
  parent_conversation_id?: unknown;
  parentSessionId?: unknown;
  parent_session_id?: unknown;
  agentRole?: unknown;
  agent_role?: unknown;
  sessionType?: unknown;
  session_type?: unknown;
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function isSubagentSessionStart(
  payload: SessionStartPayload | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.AGY_SUBAGENT === "1" || env.AGY_FAST_OMIT_GIT === "1") {
    return true;
  }
  if (!payload || typeof payload !== "object") {
    return false;
  }
  if (payload.isSubagent === true || payload.is_subagent === true) {
    return true;
  }
  if (
    hasNonEmptyString(payload.parentConversationId) ||
    hasNonEmptyString(payload.parent_conversation_id) ||
    hasNonEmptyString(payload.parentSessionId) ||
    hasNonEmptyString(payload.parent_session_id)
  ) {
    return true;
  }
  const sessionType =
    typeof payload.sessionType === "string"
      ? payload.sessionType
      : typeof payload.session_type === "string"
        ? payload.session_type
        : "";
  if (sessionType.trim().toLowerCase() === "subagent") {
    return true;
  }
  const agentRole =
    typeof payload.agentRole === "string"
      ? payload.agentRole
      : typeof payload.agent_role === "string"
        ? payload.agent_role
        : "";
  if (agentRole.trim()) {
    if (agentRole.trim().toLowerCase().includes("subagent")) {
      return true;
    }
    for (const [key, val] of Object.entries(payload as Record<string, unknown>)) {
      if (/^parent(?:[A-Z_]|$)/.test(key) && hasNonEmptyString(val)) {
        return true;
      }
    }
  }
  return false;
}

const MAX_STDIN_BYTES = 256 * 1024;
const MAX_SNAPSHOT_BYTES = 1500;
const LOW_CACHE_MEDIUM_MODEL_RE = /gemini-4-(?:carbon|neon|argon)-medium/i;
const HEAVY_RESUME_TRANSCRIPT_BYTES = 600 * 1024;

function formatLowCacheModelNotice(modelName: string | undefined): string | null {
  if (typeof modelName !== "string") return null;
  const trimmed = modelName.trim().replace(/[\r\n]+/g, " ");
  if (!trimmed || !LOW_CACHE_MEDIUM_MODEL_RE.test(trimmed)) return null;
  return `[cache-warn: ${trimmed} has observed ~22-31% cache hit rate; prefer -high or hydrogen-medium for long sessions]`;
}

async function detectHeavyResumeTranscriptNotice(
  source: string | undefined,
  transcriptPath: string | undefined,
): Promise<string | null> {
  if (source !== "resume" || typeof transcriptPath !== "string") return null;
  const trimmedPath = transcriptPath.trim();
  if (!trimmedPath) return null;
  try {
    const st = await fs.stat(trimmedPath);
    if (st.isFile() && st.size >= HEAVY_RESUME_TRANSCRIPT_BYTES) {
      return `[resume-ctx: large session transcript (${Math.round(st.size / 1024)} KB) — consider /compact before heavy edits]`;
    }
  } catch {
    // Silently ignore missing or inaccessible transcript paths
  }
  return null;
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
        // Return immediately once a complete JSON object arrives instead of waiting
        // the full readStdin timeout when a host keeps stdin open without EOF.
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
      // Keep a no-op error listener so late pipe resets never crash fail-open exit
      process.stdin.on("error", ignoreLateError);
      // Release stdin handle so a parent that omits EOF never hangs the hook process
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
  // Explicitly exit after stdout flushes so any abandoned libuv fs.readdir/fs.readFile
  // threadpool call after scanTimeoutMs cannot keep the SessionStart subprocess alive.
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

    let payload: SessionStartPayload;
    try {
      payload = JSON.parse(raw) as SessionStartPayload;
    } catch {
      writeAndExit("{}\n");
      return;
    }

    const pluginDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
    );
    const workspaceDir = await resolveSessionWorkspaceDir(
      payload,
      pluginDir,
      process.env,
    );

    if (!workspaceDir) {
      writeAndExit("{}\n");
      return;
    }

    const transcriptPath =
      typeof payload.transcriptPath === "string"
        ? payload.transcriptPath
        : typeof payload.transcript_path === "string"
          ? payload.transcript_path
          : undefined;
    const artifactDirectoryPath =
      typeof payload.artifactDirectoryPath === "string"
        ? payload.artifactDirectoryPath
        : typeof payload.artifact_directory_path === "string"
          ? payload.artifact_directory_path
          : undefined;
    const modelName =
      typeof payload.modelName === "string"
        ? payload.modelName
        : typeof payload.model_name === "string"
          ? payload.model_name
          : undefined;
    const source = typeof payload.source === "string" ? payload.source : undefined;
    const sessionSource = source ? source.trim().toLowerCase() : "";

    if (sessionSource === "resume") {
      const resumeCtxNotice = await detectHeavyResumeTranscriptNotice(source, transcriptPath);
      const cacheWarnNotice = formatLowCacheModelNotice(modelName);
      let ledgerNotice: string | null = null;
      try {
        ledgerNotice = readFreshLedgerSummary(workspaceDir, { env: process.env });
      } catch {
        // Never block SessionStart on ledger inspection
      }
      const resumeParts = [
        `[agy-fast session resumed] Workspace: ${workspaceDir} (use batch_search / quick_outline / read_slices)`,
        ledgerNotice,
        cacheWarnNotice,
        resumeCtxNotice,
      ].filter((n): n is string => Boolean(n));
      const resumeText = truncateWithByteNotice(
        resumeParts.join("\n"),
        MAX_SNAPSHOT_BYTES,
      );
      const response = {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: resumeText,
            },
          },
        ],
      };
      writeAndExit(`${JSON.stringify(response)}\n`);
      return;
    }

    const omitGit = isSubagentSessionStart(payload, process.env);
    const [snapshot, oversizedRuleFiles, resumeCtxNotice] = await Promise.all([
      buildWorkspaceSnapshot(workspaceDir, {
        maxChars: MAX_SNAPSHOT_BYTES,
        maxBytes: MAX_SNAPSHOT_BYTES,
        gitTimeoutMs: 800,
        omitGit,
      }),
      detectOversizedWorkspaceRuleFiles(workspaceDir).catch(() => []),
      detectHeavyResumeTranscriptNotice(source, transcriptPath),
    ]);

    if (!snapshot) {
      writeAndExit("{}\n");
      return;
    }

    const ruleLimitNotice = formatRuleLimitNotice(oversizedRuleFiles);
    const cacheWarnNotice = formatLowCacheModelNotice(modelName);

    let updateNotice: string | null = null;
    try {
      const settings = await resolveUpdaterSettings();
      if (settings.mode !== "off") {
        const [currentVersion, state] = await Promise.all([
          readInstalledVersion(pluginDir),
          readUpdateState(process.env, pluginDir),
        ]);
        updateNotice = await consumeSnapshotUpdateNotice(
          pluginDir,
          currentVersion,
          process.env,
        );
        if (shouldTriggerBackgroundCheck(state, Date.now(), settings.checkIntervalMs)) {
          const updaterPath = path.join(pluginDir, "dist", "updater.mjs");
          const hasUpdater = await fs
            .access(updaterPath)
            .then(() => true)
            .catch(() => false);
          if (hasUpdater) {
            await writeUpdateState(
              {
                lastCheckAttemptAt: new Date().toISOString(),
              },
              process.env,
              pluginDir,
            ).catch(() => {});
            spawnBackgroundUpdateCheck(pluginDir);
          }
        }
      }
    } catch {
      // Never block or break SessionStart on updater errors
    }

    let compatNotice: string | null = null;
    try {
      const configEditsFormat = await readSavedEditsFormat(process.env);
      const hostCompat = resolveHostCompat({
        transcriptPath,
        artifactDirectoryPath,
        modelName,
        env: process.env,
        configEditsFormat,
      });
      compatNotice = formatSessionStartCompatNotice(hostCompat);
    } catch {
      // Never block SessionStart on host-compat inspection
    }

    let ledgerNotice: string | null = null;
    try {
      const source =
        typeof payload.source === "string"
          ? payload.source.trim().toLowerCase()
          : "";
      if (source === "compact" || source === "resume") {
        ledgerNotice = readFreshLedgerSummary(workspaceDir, { env: process.env });
      }
    } catch {
      // Never block SessionStart on ledger inspection
    }

    const trailingNotices = [
      ledgerNotice,
      ruleLimitNotice,
      compatNotice,
      cacheWarnNotice,
      resumeCtxNotice,
      updateNotice,
    ].filter((n): n is string => Boolean(n));
    let messageText = snapshot;
    if (trailingNotices.length > 0) {
      const suffix = trailingNotices.join("\n");
      const combined = `${snapshot}\n${suffix}`;
      if (Buffer.byteLength(combined, "utf8") <= MAX_SNAPSHOT_BYTES) {
        messageText = combined;
      } else {
        const noticeBytes = Buffer.byteLength(suffix, "utf8") + 1;
        const snapshotBudget = MAX_SNAPSHOT_BYTES - noticeBytes;
        messageText =
          snapshotBudget >= 64
            ? `${truncateWithByteNotice(snapshot, snapshotBudget)}\n${suffix}`
            : truncateWithByteNotice(combined, MAX_SNAPSHOT_BYTES);
      }
    }

    const response = {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: messageText,
          },
        },
      ],
    };
    writeAndExit(`${JSON.stringify(response)}\n`);
  } catch {
    // Always fail open so session startup is never blocked
    writeAndExit("{}\n");
  }
}

void main();
