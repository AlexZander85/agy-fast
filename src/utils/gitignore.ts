import { promises as fs } from "node:fs";
import path from "node:path";

export interface GitignoreRule {
  /** Directory prefix (POSIX relative to walk root, "" for root, or "../" handled via rebase) */
  baseDir: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
  /** Original raw pattern for debugging/testing */
  raw: string;
}

const IGNORE_FILENAMES = [".gitignore", ".ignore", ".rgignore"] as const;
const MAX_IGNORE_FILE_BYTES = 256 * 1024;

function compileGitignorePattern(pattern: string, anchored: boolean): RegExp | null {
  // Convert gitignore pattern to a RegExp matching POSIX relative path from baseDir
  let re = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1]!;
      re += next.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 2;
      continue;
    }
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "[") {
      let j = i + 1;
      if (j < pattern.length && (pattern[j] === "!" || pattern[j] === "^")) j++;
      if (j < pattern.length && pattern[j] === "]") j++;
      while (j < pattern.length && pattern[j] !== "]") j++;
      if (j < pattern.length && pattern[j] === "]") {
        let inner = pattern.slice(i + 1, j);
        const neg = inner.startsWith("!") || inner.startsWith("^");
        if (neg) inner = inner.slice(1);
        inner = inner.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
        re += neg ? `(?!/)[${"^"}${inner}]` : `[${inner}]`;
        i = j + 1;
      } else {
        re += "\\[";
        i += 1;
      }
    } else if (".+^$()|\\{}".includes(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  const full = anchored ? `^${re}$` : `(?:^|/)${re}$`;
  try {
    return new RegExp(full);
  } catch {
    return null;
  }
}

function stripUnescapedTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
    // Count preceding backslashes
    let bs = 0;
    for (let k = end - 2; k >= 0 && line[k] === "\\"; k--) bs++;
    if (bs % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

/**
 * Parse `.gitignore` / `.ignore` / `.rgignore` contents into matcher rules.
 * `baseDir` is the POSIX path of the directory containing the ignore file,
 * relative to the walk root (`""` for the walk root itself, or an ancestor prefix
 * when loaded above `searchRoot`).
 */
export function parseGitignoreRules(content: string, baseDir: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  const normBase = baseDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = stripUnescapedTrailingSpaces(rawLine);
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;

    let pat = trimmed;
    let negated = false;
    if (pat.startsWith("!")) {
      negated = true;
      pat = pat.slice(1);
    } else if (pat.startsWith("\\#") || pat.startsWith("\\!")) {
      pat = pat.slice(1);
    }
    if (!pat) continue;

    let dirOnly = false;
    if (pat.endsWith("/")) {
      dirOnly = true;
      pat = pat.replace(/\/+$/, "");
      if (!pat) continue;
    }

    let anchored = false;
    if (pat.startsWith("/")) {
      anchored = true;
      pat = pat.slice(1);
      if (!pat) continue;
    } else if (pat.includes("/")) {
      // Gitignore semantics: any slash (other than stripped trailing slash) anchors to baseDir
      anchored = true;
    }

    // Handle leading `**/` — unanchored match below baseDir
    if (pat.startsWith("**/")) {
      anchored = false;
      pat = pat.slice(3);
      if (!pat) continue;
    }

    const regex = compileGitignorePattern(pat, anchored);
    if (!regex) continue;

    rules.push({
      baseDir: normBase,
      negated,
      dirOnly,
      anchored,
      regex,
      raw: trimmed,
    });
  }

  return rules;
}

function testRule(rule: GitignoreRule, targetPath: string, isDir: boolean): boolean {
  if (rule.dirOnly && !isDir) return false;
  let rel = targetPath;
  if (rule.baseDir) {
    const prefix = `${rule.baseDir}/`;
    if (!rel.startsWith(prefix)) return false;
    rel = rel.slice(prefix.length);
  }
  return rule.regex.test(rel);
}

/**
 * Evaluate gitignore rules against `relPosix` (relative to `rootPrefix` when ancestor rules exist).
 * `rootPrefix` is the POSIX path of `searchRoot` relative to the git repo root (`""` when equal).
 */
export function isGitignored(
  relPosix: string,
  isDir: boolean,
  rules: readonly GitignoreRule[],
  rootPrefix = "",
): boolean {
  if (rules.length === 0) return false;
  const fullRel = rootPrefix ? `${rootPrefix}/${relPosix}` : relPosix;
  let ignored = false;
  for (const rule of rules) {
    if (testRule(rule, fullRel, isDir)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

async function readIgnoreFileSafe(filePath: string): Promise<string | null> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size > MAX_IGNORE_FILE_BYTES) return null;
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Locate the enclosing git repository root (directory containing `.git`) walking upward
 * from `startDir` using only `fs.stat` (zero `fs.readdir` calls).
 */
export async function findGitRoot(startDir: string): Promise<string | null> {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 64; depth++) {
    try {
      await fs.stat(path.join(cur, ".git"));
      return cur;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  return null;
}

export interface AncestorIgnoreContext {
  /** POSIX path of searchRoot relative to repoRoot ("" if searchRoot is repoRoot or no git root). */
  rootPrefix: string;
  /** Rules from `.git/info/exclude` and ancestor `.gitignore`/`.ignore`/`.rgignore` strictly above searchRoot. */
  rules: GitignoreRule[];
}

/**
 * Load ignore rules strictly above `searchRoot` up to the enclosing git repo root.
 * Rules inside `searchRoot` itself are loaded lazily during `walkFiles` traversal using
 * already-read directory entries (zero extra `fs.readdir` syscalls).
 */
export async function loadAncestorIgnoreContext(
  searchRoot: string,
  ignoreCache?: Map<string, Promise<GitignoreRule[]>>,
): Promise<AncestorIgnoreContext> {
  const resolved = path.resolve(searchRoot);
  const gitRoot = await findGitRoot(resolved);
  if (!gitRoot || gitRoot === resolved) {
    // Still load .git/info/exclude if resolved IS the git root
    if (gitRoot === resolved) {
      const excludeRules = await loadSingleIgnoreFile(
        path.join(gitRoot, ".git", "info", "exclude"),
        "",
        ignoreCache,
      );
      return { rootPrefix: "", rules: excludeRules };
    }
    return { rootPrefix: "", rules: [] };
  }

  const relToRoot = path.relative(gitRoot, resolved).split(path.sep).join("/");
  if (!relToRoot || relToRoot === "." || relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
    return { rootPrefix: "", rules: [] };
  }

  const rules: GitignoreRule[] = [];
  // 1. .git/info/exclude at repo root
  rules.push(
    ...(await loadSingleIgnoreFile(path.join(gitRoot, ".git", "info", "exclude"), "", ignoreCache)),
  );

  // 2. Walk from gitRoot down to parent of searchRoot (exclusive of searchRoot itself)
  const segments = relToRoot.split("/");
  let curDir = gitRoot;
  let curRel = "";
  for (let i = 0; i < segments.length; i++) {
    for (const fileName of IGNORE_FILENAMES) {
      const loaded = await loadSingleIgnoreFile(path.join(curDir, fileName), curRel, ignoreCache);
      rules.push(...loaded);
    }
    curDir = path.join(curDir, segments[i]!);
    curRel = curRel ? `${curRel}/${segments[i]!}` : segments[i]!;
  }

  return { rootPrefix: relToRoot, rules };
}

export async function loadSingleIgnoreFile(
  filePath: string,
  baseDir: string,
  ignoreCache?: Map<string, Promise<GitignoreRule[]>>,
): Promise<GitignoreRule[]> {
  const cacheKey = `${filePath}\0${baseDir}`;
  const cached = ignoreCache?.get(cacheKey);
  if (cached) return cached;

  const p = readIgnoreFileSafe(filePath).then((text) =>
    text ? parseGitignoreRules(text, baseDir) : [],
  );
  ignoreCache?.set(cacheKey, p);
  return p;
}

/**
 * Load `.gitignore`, `.ignore`, `.rgignore` files present in `dir` based on already-read
 * entry names (zero extra `fs.readdir` syscalls).
 */
export async function loadDirIgnoreRules(
  dir: string,
  baseDir: string,
  presentNames: ReadonlySet<string>,
  ignoreCache?: Map<string, Promise<GitignoreRule[]>>,
): Promise<GitignoreRule[]> {
  const found: string[] = [];
  for (const name of IGNORE_FILENAMES) {
    if (presentNames.has(name)) found.push(name);
  }
  if (found.length === 0) return [];
  const chunks = await Promise.all(
    found.map((name) => loadSingleIgnoreFile(path.join(dir, name), baseDir, ignoreCache)),
  );
  return chunks.flat();
}
