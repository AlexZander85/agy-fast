import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export interface GitLayout {
  repoRoot: string;
  gitDir: string;
  commonDir: string;
  isWorktree: boolean;
  isBare: boolean;
  headRef: string | null;
  headDetached: boolean;
}

const MAX_WALK_DEPTH = 25;
const MAX_POINTER_BYTES = 16_384;

function statKind(targetPath: string): "dir" | "file" | "none" {
  try {
    const st = statSync(targetPath);
    if (st.isDirectory()) return "dir";
    if (st.isFile()) return "file";
    return "none";
  } catch {
    return "none";
  }
}

function readSmallText(filePath: string): string | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_POINTER_BYTES) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function safeCanonicalCompareKey(p: string): string {
  const resolved = path.resolve(p);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    // Fall back to resolved path when realpath fails
  }
  const root = path.parse(canonical).root;
  const trimmed =
    canonical.length > root.length ? canonical.replace(/[\\/]+$/, "") : canonical;
  return process.platform === "win32" || process.platform === "darwin"
    ? trimmed.toLowerCase()
    : trimmed;
}

function parseGitDirPointer(text: string, holderDir: string): string | null {
  const match = /^\s*gitdir:\s*(.+?)\s*$/im.exec(text);
  const raw = match?.[1]?.trim();
  if (!raw) return null;
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(holderDir, raw);
}

function resolveCommonDir(gitDir: string): string {
  const commonFile = path.join(gitDir, "commondir");
  const raw = readSmallText(commonFile)?.trim();
  if (!raw) return gitDir;
  const firstLine = raw.split(/\r?\n/)[0]?.trim();
  if (!firstLine) return gitDir;
  const candidate = path.isAbsolute(firstLine)
    ? path.resolve(firstLine)
    : path.resolve(gitDir, firstLine);
  return statKind(candidate) === "dir" ? candidate : gitDir;
}

function readBareConfigSetting(commonDir: string): boolean | null {
  const config = readSmallText(path.join(commonDir, "config"));
  if (config === null) return null;
  const match = /^\s*bare\s*=\s*(true|false)\s*$/im.exec(config);
  if (!match?.[1]) return null;
  return match[1].toLowerCase() === "true";
}

function looksLikeBareRepo(dirPath: string): boolean {
  return (
    statKind(path.join(dirPath, "HEAD")) === "file" &&
    statKind(path.join(dirPath, "objects")) === "dir" &&
    statKind(path.join(dirPath, "refs")) === "dir"
  );
}

function parseHeadFile(gitDir: string): { headRef: string | null; headDetached: boolean } {
  const raw = readSmallText(path.join(gitDir, "HEAD"))?.trim();
  if (!raw) return { headRef: null, headDetached: false };
  const branchMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(raw);
  if (branchMatch?.[1]) {
    const branch = branchMatch[1].trim();
    return { headRef: branch || null, headDetached: false };
  }
  const otherRefMatch = /^ref:\s*(.+)$/.exec(raw);
  if (otherRefMatch?.[1]) {
    const ref = otherRefMatch[1].trim();
    return { headRef: ref || null, headDetached: false };
  }
  if (/^[0-9a-f]{7,64}$/i.test(raw)) {
    return { headRef: raw.slice(0, 7).toLowerCase(), headDetached: true };
  }
  return { headRef: null, headDetached: false };
}

/**
 * Pure-fs, zero-subprocess detector for normal `.git` directories, linked
 * worktrees (`.git` file + `commondir`), detached HEADs, and bare repositories.
 * Walks up at most 25 levels and never throws.
 */
export function detectGitLayout(startDir: string): GitLayout | null {
  if (typeof startDir !== "string" || !startDir.trim()) return null;
  try {
    const resolvedStart = path.resolve(startDir);
    const startKind = statKind(resolvedStart);
    if (startKind === "none") return null;
    let current = startKind === "file" ? path.dirname(resolvedStart) : resolvedStart;

    for (let depth = 0; depth < MAX_WALK_DEPTH; depth++) {
      const dotGit = path.join(current, ".git");
      const dotGitKind = statKind(dotGit);

      if (dotGitKind === "dir" || dotGitKind === "file") {
        let gitDir: string | null = null;
        if (dotGitKind === "dir") {
          gitDir = path.resolve(dotGit);
        } else {
          const ptrText = readSmallText(dotGit);
          if (ptrText !== null) {
            const candidate = parseGitDirPointer(ptrText, current);
            if (candidate && statKind(candidate) === "dir") {
              gitDir = candidate;
            }
          }
        }

        if (gitDir) {
          const commonDir = resolveCommonDir(gitDir);
          const isWorktree =
            safeCanonicalCompareKey(commonDir) !== safeCanonicalCompareKey(gitDir);
          const bareSetting = readBareConfigSetting(commonDir);
          const isBare = !isWorktree && bareSetting === true;
          const { headRef, headDetached } = parseHeadFile(gitDir);
          return {
            repoRoot: current,
            gitDir,
            commonDir,
            isWorktree,
            isBare,
            headRef,
            headDetached,
          };
        }
      }

      if (looksLikeBareRepo(current)) {
        const bareSetting = readBareConfigSetting(current);
        if (bareSetting !== false) {
          const { headRef, headDetached } = parseHeadFile(current);
          return {
            repoRoot: current,
            gitDir: current,
            commonDir: current,
            isWorktree: false,
            isBare: true,
            headRef,
            headDetached,
          };
        }
      }

      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return null;
  } catch {
    return null;
  }
}
