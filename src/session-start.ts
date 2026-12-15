import fsSync, { promises as fs } from "node:fs";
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
  conversationId?: unknown;
  conversation_id?: unknown;
  sessionId?: unknown;
  session_id?: unknown;
  rootConversationId?: unknown;
  root_conversation_id?: unknown;
  subagent?: unknown;
  isSubagent?: unknown;
  is_subagent?: unknown;
  swarmWorker?: unknown;
  isSwarmWorker?: unknown;
  is_swarm_worker?: unknown;
  subagentId?: unknown;
  subagent_id?: unknown;
  subagentSpec?: unknown;
  subagent_spec?: unknown;
  workerName?: unknown;
  worker_name?: unknown;
  rosterName?: unknown;
  roster_name?: unknown;
  nestingDepth?: unknown;
  nesting_depth?: unknown;
  parentConversationId?: unknown;
  parent_conversation_id?: unknown;
  parentSessionId?: unknown;
  parent_session_id?: unknown;
  role?: unknown;
  agentRole?: unknown;
  agent_role?: unknown;
  agentType?: unknown;
  agent_type?: unknown;
  agentName?: unknown;
  agent_name?: unknown;
  swarmRole?: unknown;
  swarm_role?: unknown;
  sessionType?: unknown;
  session_type?: unknown;
  sessionKind?: unknown;
  session_kind?: unknown;
  swarm?: unknown;
  common?: unknown;
  metadata?: unknown;
}

const SUBAGENT_ROLE_RE =
  /(?:^|[-_\s/])(?:sub[-_]?agent|worker|monitor|swarm|research(?:er)?|verifier|review(?:er)?|explor(?:er|e)|audit(?:or)?|investigat(?:or)?|browser|image[-_]?generator|producer|screenwriter|critic|detector|strategist)(?:$|[-_\s/])|^(?:DeepCoder|DeepInvestigator)[A-Za-z0-9_-]*$/i;
const PRIMARY_HOST_AGENT_NAME_RE =
  /^(?:antigravity|main|default|primary|chat|user|assistant|cascade|coordinator)$/i;

function nonEmptyString(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "";
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function getEnvString(env: NodeJS.ProcessEnv, key: string): string {
  const direct = env[key];
  if (typeof direct === "string") return direct.trim();
  if (process.platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower && typeof v === "string") {
        return v.trim();
      }
    }
  }
  return "";
}

function isTruthyEnvFlag(val: string): boolean {
  const norm = val.toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes" || norm === "on";
}

export function isSubagentSessionStart(
  payload: SessionStartPayload | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (
    getEnvString(env, "AGY_SUBAGENT") === "1" ||
    getEnvString(env, "AGY_FAST_OMIT_GIT") === "1" ||
    Boolean(getEnvString(env, "ANTIGRAVITY_PARENT_CONVERSATION_ID")) ||
    isTruthyEnvFlag(getEnvString(env, "ANTIGRAVITY_SUBAGENT")) ||
    isTruthyEnvFlag(getEnvString(env, "ANTIGRAVITY_SWARM_WORKER"))
  ) {
    return true;
  }

  const p = asPlainObject(payload);
  if (!p) {
    return false;
  }
  const common = asPlainObject(p.common);
  const meta = asPlainObject(p.metadata);
  const bags = [p, common, meta].filter((b): b is Record<string, unknown> => b !== null);

  for (const bag of bags) {
    if (
      bag.subagent === true ||
      bag.isSubagent === true ||
      bag.is_subagent === true ||
      bag.swarmWorker === true ||
      bag.isSwarmWorker === true ||
      bag.is_swarm_worker === true
    ) {
      return true;
    }
    if (
      nonEmptyString(bag.subagentId) ||
      nonEmptyString(bag.subagent_id) ||
      nonEmptyString(bag.parentConversationId) ||
      nonEmptyString(bag.parent_conversation_id) ||
      nonEmptyString(bag.parentSessionId) ||
      nonEmptyString(bag.parent_session_id)
    ) {
      return true;
    }
    const workerName =
      nonEmptyString(bag.workerName) ||
      nonEmptyString(bag.worker_name) ||
      nonEmptyString(bag.rosterName) ||
      nonEmptyString(bag.roster_name);
    if (workerName && !PRIMARY_HOST_AGENT_NAME_RE.test(workerName)) {
      return true;
    }
    const swarmObj = asPlainObject(bag.swarm);
    if (swarmObj) {
      if (swarmObj.isWorker === true || swarmObj.is_worker === true) {
        return true;
      }
      const swRole = nonEmptyString(swarmObj.role);
      if (swRole && !PRIMARY_HOST_AGENT_NAME_RE.test(swRole) && SUBAGENT_ROLE_RE.test(swRole)) {
        return true;
      }
      const swName =
        nonEmptyString(swarmObj.workerName) ||
        nonEmptyString(swarmObj.worker_name) ||
        nonEmptyString(swarmObj.name);
      if (
        swName &&
        !PRIMARY_HOST_AGENT_NAME_RE.test(swName) &&
        swRole.toLowerCase() !== "coordinator"
      ) {
        return true;
      }
    }
    const spec = asPlainObject(bag.subagentSpec ?? bag.subagent_spec);
    if (spec && Object.keys(spec).length > 0) {
      return true;
    }
    const depth = Number(bag.nestingDepth ?? bag.nesting_depth);
    if (Number.isFinite(depth) && depth > 0) {
      return true;
    }
  }

  // Detect child sessions whose rootConversationId differs from conversationId
  const rootId =
    nonEmptyString(p.rootConversationId) ||
    nonEmptyString(p.root_conversation_id) ||
    nonEmptyString(common?.rootConversationId) ||
    nonEmptyString(common?.root_conversation_id) ||
    nonEmptyString(meta?.rootConversationId) ||
    nonEmptyString(meta?.root_conversation_id) ||
    getEnvString(env, "ANTIGRAVITY_ROOT_CONVERSATION_ID");
  const convId =
    nonEmptyString(p.conversationId) ||
    nonEmptyString(p.conversation_id) ||
    nonEmptyString(common?.conversationId) ||
    nonEmptyString(common?.conversation_id) ||
    nonEmptyString(p.sessionId) ||
    nonEmptyString(p.session_id) ||
    getEnvString(env, "ANTIGRAVITY_CONVERSATION_ID");
  if (rootId && convId && rootId.toLowerCase() !== convId.toLowerCase()) {
    return true;
  }

  for (const bag of bags) {
    const roleCandidates = [
      bag.role,
      bag.agentRole,
      bag.agent_role,
      bag.agentType,
      bag.agent_type,
      bag.agentName,
      bag.agent_name,
      bag.swarmRole,
      bag.swarm_role,
      bag.sessionType,
      bag.session_type,
      bag.sessionKind,
      bag.session_kind,
    ];
    for (const candidate of roleCandidates) {
      const text = nonEmptyString(candidate);
      if (!text || PRIMARY_HOST_AGENT_NAME_RE.test(text)) continue;
      if (text.toLowerCase() === "self" || SUBAGENT_ROLE_RE.test(text)) {
        return true;
      }
    }
  }

  const agentRole = nonEmptyString(p.agentRole) || nonEmptyString(p.agent_role);
  if (agentRole) {
    for (const [key, val] of Object.entries(p)) {
      if (/^parent(?:[A-Z_]|$)/.test(key) && nonEmptyString(val)) {
        return true;
      }
    }
  }
  return false;
}

const MAX_STDIN_BYTES = 256 * 1024;
const MAX_SNAPSHOT_BYTES = 1500;
const STARTUP_LEDGER_MAX_AGE_MS = 4 * 60 * 60 * 1000; // 4 hours for fresh primary startups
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
    if (!omitGit) {
      try {
        if (sessionSource === "compact" || sessionSource === "resume") {
          ledgerNotice = readFreshLedgerSummary(workspaceDir, { env: process.env });
        } else if (sessionSource === "" || sessionSource === "startup") {
          ledgerNotice = readFreshLedgerSummary(workspaceDir, {
            env: process.env,
            maxAgeMs: STARTUP_LEDGER_MAX_AGE_MS,
          });
        }
      } catch {
        // Never block SessionStart on ledger inspection
      }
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

function shouldAutoRunMain(): boolean {
  let selfPath: string;
  try {
    selfPath = path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
  const base = path.basename(selfPath).toLowerCase();
  if (base !== "session-start.mjs" && base !== "session-start.ts") {
    return false;
  }
  const entry = process.argv[1];
  if (!entry) return true; // Loaded via hooks.json `node -e "... import(pathToFileURL(s).href) ..."`
  try {
    if (path.resolve(entry) === selfPath) return true;
    return fsSync.realpathSync(entry) === fsSync.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (shouldAutoRunMain()) {
  void main();
}
