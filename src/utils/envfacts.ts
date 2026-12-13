import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeTerminalOutput, sliceUtf8Bytes } from "./output-filter.js";

const ENVFACTS_TTL_MS = 15 * 60 * 1000;
const MAX_PENDING_FAILS = 16;
const MAX_STORED_FACTS = 12;
const MAX_SNAPSHOT_HINTS = 2;
const MAX_SNAPSHOT_LINE_BYTES = 160;
const PROMOTE_CONFIRMS = 2;
const MAX_CMD_LEN = 120;
const MAX_FILE_BYTES = 32 * 1024;

const DISABLED_VALUES = new Set(["0", "off", "false", "no"]);

const FAILURE_REPAIRABLE_RE =
  /(?:command not found|is not recognized as an internal or external command|not recognized as the name of a cmdlet|no such file or directory|cannot find module|no module named|enoent|unknown option|unrecognized argument|unknown flag|unexpected argument|invalid option|missing .*env|environment variable .* not set)/i;

const SECRET_RE =
  /(?:\b(?:token|secret|password|passwd|api[_-]?key|auth[_-]?token|access[_-]?key)\s*=|\bBearer\s+\S+|gh[pousr]_[A-Za-z0-9_]{16,}|\bsk-[A-Za-z0-9]{16,}|:\/\/[^/\s:@]+:[^/\s@]+@)/i;

const TRACKED_TOOL_FAMILIES = new Set([
  "pytest",
  "vitest",
  "jest",
  "mocha",
  "tsc",
  "eslint",
  "biome",
  "ruff",
  "mypy",
  "flake8",
  "black",
  "cargo",
  "go",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "uv",
  "pip",
  "poetry",
  "python",
  "python3",
  "py",
  "node",
  "npx",
  "playwright",
  "gradle",
  "mvn",
  "dotnet",
  "make",
  "cmake",
]);

interface PendingFailure {
  family: string;
  cmdForm: string;
  atMs: number;
}

export interface StoredEnvFact {
  family: string;
  from: string;
  to: string;
  confirms: number;
  contradicts: number;
  updatedAtMs: number;
}

interface EnvFactsFile {
  version: 1;
  facts: StoredEnvFact[];
}

const pendingFailuresByRepo = new Map<string, PendingFailure[]>();

function getEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (process.platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

export function isEnvFactsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = getEnvValue(env, "AGY_FAST_ENVFACTS")?.trim().toLowerCase();
  if (raw && DISABLED_VALUES.has(raw)) return false;
  return true;
}

function resolveEnvFactsDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR")?.trim();
  if (customCache) {
    if (customCache.includes("\0") || customCache.includes("\n") || customCache.includes("\r")) {
      return null;
    }
    return path.join(path.resolve(customCache), "envfacts");
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME")?.trim();
  if (geminiHome) {
    if (geminiHome.includes("\0") || geminiHome.includes("\n") || geminiHome.includes("\r")) {
      return null;
    }
    return path.join(path.resolve(geminiHome), "cache", "agy-fast", "envfacts");
  }
  const home =
    (process.platform === "win32"
      ? getEnvValue(env, "USERPROFILE") || getEnvValue(env, "HOME")
      : env.HOME || env.USERPROFILE)?.trim() || os.homedir();
  if (!home) return null;
  return path.join(path.resolve(home), ".gemini", "cache", "agy-fast", "envfacts");
}

function repoHash(workspaceDir: string): string {
  const resolved = path.resolve(workspaceDir);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function isSafeRealFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink() && st.size <= MAX_FILE_BYTES;
  } catch {
    return false;
  }
}

function ensureSafeDir(dirPath: string): boolean {
  try {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Extracts a compact, canonical command form (up to 3 leading tokens) and its
 * recognized tool family. Rejects inline one-liners (`node -e`, `python -c`),
 * shell pipelines/subshells, and commands containing likely secrets.
 */
export function normalizeCommandForm(
  rawCommand: string,
): { family: string; form: string } | null {
  const trimmed = rawCommand.replace(/[\r\n\t]+/g, " ").trim();
  if (!trimmed || trimmed.length > MAX_CMD_LEN) return null;
  if (SECRET_RE.test(trimmed)) return null;
  // Skip compound pipes/chains/redirects or inline eval scripts
  if (/[|;&<>`$\n]/.test(trimmed)) return null;
  if (/\s-(?:e|c|eval)\b/.test(trimmed)) return null;

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  const stripExe = (tok: string): string => {
    const unquoted = tok.replace(/^["']|["']$/g, "");
    const base = path.basename(unquoted).toLowerCase();
    return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
  };

  const first = stripExe(tokens[0]!);
  const second = tokens[1] ? stripExe(tokens[1]!) : "";
  const third = tokens[2] ? stripExe(tokens[2]!) : "";

  // Recognize launcher wrappers: `python -m pytest`, `py -3 -m pytest`, `npx tsc`, `uv run pytest`, `pnpm exec vitest`
  if (
    (first === "python" || first === "python3" || first === "py") &&
    tokens[1] === "-m" &&
    third &&
    TRACKED_TOOL_FAMILIES.has(third)
  ) {
    return { family: third, form: `${first} -m ${third}` };
  }
  if (
    (first === "npx" || first === "bunx") &&
    second &&
    TRACKED_TOOL_FAMILIES.has(second)
  ) {
    return { family: second, form: `${first} ${second}` };
  }
  if (
    (first === "uv" || first === "poetry" || first === "pnpm" || first === "yarn") &&
    (second === "run" || second === "exec") &&
    third &&
    TRACKED_TOOL_FAMILIES.has(third)
  ) {
    return { family: third, form: `${first} ${second} ${third}` };
  }
  if (TRACKED_TOOL_FAMILIES.has(first)) {
    // Include 1 subcommand token for multi-command runners (`npm test`, `cargo test`, `go test`)
    const sub =
      tokens[1] && !tokens[1].startsWith("-") && /^[a-z0-9:_-]{1,24}$/i.test(tokens[1])
        ? ` ${tokens[1]}`
        : "";
    return { family: first, form: `${first}${sub}` };
  }
  return null;
}

function readFactsFile(filePath: string): EnvFactsFile {
  if (!isSafeRealFile(filePath)) return { version: 1, facts: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<EnvFactsFile>;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.facts)) {
      const valid = parsed.facts.filter(
        (f): f is StoredEnvFact =>
          Boolean(f) &&
          typeof f.family === "string" &&
          typeof f.from === "string" &&
          typeof f.to === "string" &&
          typeof f.confirms === "number" &&
          typeof f.contradicts === "number" &&
          typeof f.updatedAtMs === "number",
      );
      return { version: 1, facts: valid.slice(0, MAX_STORED_FACTS) };
    }
  } catch {
    // Fail-open on corrupt cache
  }
  return { version: 1, facts: [] };
}

function writeFactsFileAtomic(dirPath: string, filePath: string, data: EnvFactsFile): void {
  if (!ensureSafeDir(dirPath)) return;
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      // One retry on Windows transient AV lock
      try {
        fs.copyFileSync(tmpPath, filePath);
      } finally {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

/**
 * Observes a completed command from `run_checks` or `apply_edits(verify)` and
 * records deterministic `from -> to` FormRepair facts when a failing tool invocation
 * is later repaired by a working form in the same tool family.
 */
export function observeCommandForEnvFacts(
  workspaceDir: string,
  params: {
    command: string;
    passed: boolean;
    exitCode: number | null;
    outputText: string;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
  },
): void {
  const env = params.env ?? process.env;
  if (!isEnvFactsEnabled(env)) return;
  const norm = normalizeCommandForm(params.command);
  if (!norm) return;

  const dir = resolveEnvFactsDir(env);
  if (!dir) return;
  const hash = repoHash(workspaceDir);
  const filePath = path.join(dir, `${hash}.json`);
  const now = params.nowMs ?? Date.now();

  if (!params.passed) {
    const cleanOut = normalizeTerminalOutput(params.outputText);
    const isRepairable =
      params.exitCode === 127 ||
      params.exitCode === 9009 ||
      FAILURE_REPAIRABLE_RE.test(cleanOut);
    if (!isRepairable) return;

    // HARD_KILL any stored fact whose recommended `to` form just failed with a repairable env error
    if (isSafeRealFile(filePath)) {
      const store = readFactsFile(filePath);
      let mutated = false;
      for (const f of store.facts) {
        if (f.to === norm.form && f.contradicts === 0) {
          f.contradicts += 1;
          f.updatedAtMs = now;
          mutated = true;
        }
      }
      if (mutated) writeFactsFileAtomic(dir, filePath, store);
    }

    const list = (pendingFailuresByRepo.get(hash) ?? []).filter(
      (p) => now - p.atMs <= ENVFACTS_TTL_MS,
    );
    if (!list.some((p) => p.family === norm.family && p.cmdForm === norm.form)) {
      list.push({ family: norm.family, cmdForm: norm.form, atMs: now });
      if (list.length > MAX_PENDING_FAILS) list.shift();
      pendingFailuresByRepo.set(hash, list);
    }
    return;
  }

  // Passed command:
  // 1. HARD_KILL any stored fact claiming this `from` form is broken
  let store = isSafeRealFile(filePath) ? readFactsFile(filePath) : null;
  let mutated = false;
  if (store) {
    for (const f of store.facts) {
      if (f.from === norm.form && f.contradicts === 0) {
        f.contradicts += 1;
        f.updatedAtMs = now;
        mutated = true;
      }
    }
  }

  // 2. Check if this passing command repairs a recent failing form in the same tool family
  const pending = (pendingFailuresByRepo.get(hash) ?? []).filter(
    (p) => now - p.atMs <= ENVFACTS_TTL_MS,
  );
  const matchIdx = pending.findIndex(
    (p) => p.family === norm.family && p.cmdForm !== norm.form,
  );
  if (matchIdx !== -1) {
    const repaired = pending[matchIdx]!;
    pending.splice(matchIdx, 1);
    pendingFailuresByRepo.set(hash, pending);

    if (!store) store = { version: 1, facts: [] };
    const existing = store.facts.find(
      (f) => f.family === norm.family && f.from === repaired.cmdForm && f.to === norm.form,
    );
    if (existing) {
      if (existing.contradicts === 0) {
        existing.confirms += 1;
        existing.updatedAtMs = now;
        mutated = true;
      }
    } else {
      store.facts.push({
        family: norm.family,
        from: repaired.cmdForm,
        to: norm.form,
        confirms: 1,
        contradicts: 0,
        updatedAtMs: now,
      });
      if (store.facts.length > MAX_STORED_FACTS) {
        store.facts.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        store.facts = store.facts.slice(0, MAX_STORED_FACTS);
      }
      mutated = true;
    }
  }

  if (mutated && store) {
    writeFactsFileAtomic(dir, filePath, store);
  }
}

/**
 * Strictly read-only, zero-side-effect snapshot helper for `SessionStart`.
 * Returns `CmdHints: a -> b; c -> d` (<= 160 B) only when >= 1 promoted
 * (`confirms >= 2 && contradicts === 0`) fact exists for `workspaceDir`.
 */
export function formatEnvFactsSnapshotLine(
  workspaceDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!isEnvFactsEnabled(env)) return null;
  const dir = resolveEnvFactsDir(env);
  if (!dir) return null;
  const filePath = path.join(dir, `${repoHash(workspaceDir)}.json`);
  if (!isSafeRealFile(filePath)) return null;

  const store = readFactsFile(filePath);
  const active = store.facts
    .filter((f) => f.confirms >= PROMOTE_CONFIRMS && f.contradicts === 0)
    .sort((a, b) => b.confirms - a.confirms || b.updatedAtMs - a.updatedAtMs)
    .slice(0, MAX_SNAPSHOT_HINTS);
  if (active.length === 0) return null;

  const prefix = "CmdHints: ";
  const items: string[] = [];
  for (const f of active) {
    const item = `${f.from} -> ${f.to}`;
    const candidate = `${prefix}${[...items, item].join("; ")}`;
    if (Buffer.byteLength(candidate, "utf8") <= MAX_SNAPSHOT_LINE_BYTES) {
      items.push(item);
    }
  }
  if (items.length === 0) return null;
  return sliceUtf8Bytes(`${prefix}${items.join("; ")}`, MAX_SNAPSHOT_LINE_BYTES);
}

/** Test helper to clear in-memory pending failure state. */
export function resetEnvFactsMemory(): void {
  pendingFailuresByRepo.clear();
}
