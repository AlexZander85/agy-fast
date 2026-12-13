import crypto from "node:crypto";
import path from "node:path";
import { toPosixPath } from "./fs-utils.js";
import { normalizeTerminalOutput } from "./output-filter.js";

const MAX_TRACKED_WORKSPACES = 16;
const MAX_CHURN_FILES = 64;
const LOOP_TRIGGER_THRESHOLD = 3;
const LOOP_REPEAT_CADENCE = 2;

const ISO_TS_RE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const UUID_RE = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const HEX_RE = /\b0x[0-9a-fA-F]{2,}\b/g;
const LINE_COL_RE = /:\d+(?::\d+)?\b/g;
const NUM_RE = /\b\d+(?:\.\d+)?(?:ms|s|us|ns|KB|MB|B)?\b/g;
const ERROR_SIGNAL_RE =
  /\b(?:error|err|fail|failed|failure|exception|panic|traceback|assertion|cannot find|not found|unexpected|undefined|syntaxerror|typeerror|referenceerror|ts\d{4})\b/i;

interface WorkspaceLoopState {
  lastErrorSig: string;
  consecutiveSameError: number;
  editedSinceLastFailure: boolean;
  lastEditedRel: string;
  editChurn: Map<string, number>;
}

const loopStates = new Map<string, WorkspaceLoopState>();

function canonicalWorkspaceKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function getOrCreateState(cwd: string): WorkspaceLoopState {
  const key = canonicalWorkspaceKey(cwd);
  const existing = loopStates.get(key);
  if (existing) {
    // Refresh LRU position
    loopStates.delete(key);
    loopStates.set(key, existing);
    return existing;
  }
  if (loopStates.size >= MAX_TRACKED_WORKSPACES) {
    const oldest = loopStates.keys().next().value;
    if (oldest !== undefined) loopStates.delete(oldest);
  }
  const fresh: WorkspaceLoopState = {
    lastErrorSig: "",
    consecutiveSameError: 0,
    editedSinceLastFailure: false,
    lastEditedRel: "",
    editChurn: new Map(),
  };
  loopStates.set(key, fresh);
  return fresh;
}

/**
 * Produces a stable, linear-time normalized fingerprint for a command failure
 * (stripping timestamps, UUIDs, line/column numbers, and numeric noise).
 */
export function normalizeErrorSignature(errorText: string): string {
  const clean = normalizeTerminalOutput(errorText).trim();
  if (!clean) return "";
  const lines = clean
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";

  const prioritized = lines.filter((l) => ERROR_SIGNAL_RE.test(l));
  const picked = (prioritized.length > 0 ? prioritized : lines).slice(0, 8);
  const normalized = picked
    .join("\n")
    .slice(0, 600)
    .replace(ISO_TS_RE, "<TS>")
    .replace(UUID_RE, "<UUID>")
    .replace(HEX_RE, "<HEX>")
    .replace(LINE_COL_RE, ":<N>")
    .replace(NUM_RE, "<N>")
    .replace(/\s+/g, " ")
    .toLowerCase();

  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

/**
 * Records files actually modified by `apply_edits` in the current workspace.
 */
export function recordEditedFilesForLoopHint(
  cwd: string,
  writtenAbsPaths: readonly string[],
): void {
  if (!cwd || writtenAbsPaths.length === 0) return;
  const state = getOrCreateState(cwd);
  state.editedSinceLastFailure = true;
  const resolvedCwd = path.resolve(cwd);
  for (const absPath of writtenAbsPaths) {
    const rel = toPosixPath(path.relative(resolvedCwd, absPath) || path.basename(absPath));
    state.lastEditedRel = rel;
    const prev = state.editChurn.get(rel) ?? 0;
    if (!state.editChurn.has(rel) && state.editChurn.size >= MAX_CHURN_FILES) {
      const oldest = state.editChurn.keys().next().value;
      if (oldest !== undefined) state.editChurn.delete(oldest);
    }
    state.editChurn.set(rel, prev + 1);
  }
}

/**
 * Records a check or verify outcome and returns a 1-line `[loop-hint: ...]`
 * when the exact same normalized error signature repeats >= 3 times in a row.
 * Zero LLM calls, zero disk I/O, O(1) memory per workspace.
 */
export function recordCheckOutcomeForLoopHint(
  cwd: string,
  params: { passed: boolean; errorText: string },
): string | null {
  if (!cwd) return null;
  const state = getOrCreateState(cwd);
  if (params.passed) {
    state.lastErrorSig = "";
    state.consecutiveSameError = 0;
    state.editedSinceLastFailure = false;
    state.editChurn.clear();
    return null;
  }

  const sig = normalizeErrorSignature(params.errorText);
  if (!sig) return null;

  if (sig === state.lastErrorSig) {
    state.consecutiveSameError += 1;
  } else {
    state.lastErrorSig = sig;
    state.consecutiveSameError = 1;
  }

  const count = state.consecutiveSameError;
  const shouldEmit =
    count === LOOP_TRIGGER_THRESHOLD ||
    (count > LOOP_TRIGGER_THRESHOLD &&
      (count - LOOP_TRIGGER_THRESHOLD) % LOOP_REPEAT_CADENCE === 0);

  if (!shouldEmit) {
    state.editedSinceLastFailure = false;
    return null;
  }

  // Pick the most churned edited file if edits occurred during this failure streak
  let churnFile = state.lastEditedRel;
  let maxChurn = 0;
  for (const [rel, c] of state.editChurn) {
    if (c > maxChurn) {
      maxChurn = c;
      churnFile = rel;
    }
  }
  const afterEdit =
    churnFile && (maxChurn > 0 || state.editedSinceLastFailure)
      ? ` after editing ${churnFile}`
      : "";
  state.editedSinceLastFailure = false;
  return `[loop-hint: same error signature repeated ${count}x${afterEdit} — pause, re-read root cause or inspect callers via batch_search(type="related")]`;
}

/** Test helper to isolate in-memory state between unit tests. */
export function resetLoopHintState(): void {
  loopStates.clear();
}
