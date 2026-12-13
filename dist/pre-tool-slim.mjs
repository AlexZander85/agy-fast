// agy-fast PreToolUse run_command Output Slimming Hook (bundled zero-dependency ESM)


// src/pre-tool-slim.ts
import crypto from "node:crypto";
import fs2 from "node:fs";
import path3 from "node:path";
import { fileURLToPath } from "node:url";

// src/utils/command-slim.ts
import path2 from "node:path";

// src/utils/spill.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var SPILL_MAX_FILE_BYTES = 2 * 1024 * 1024;
var SPILL_TTL_MS = 24 * 60 * 60 * 1e3;
var SPILL_CONFIG_MAX_BYTES = 64 * 1024;
var DISABLED_VALUES = /* @__PURE__ */ new Set(["0", "off", "false", "no"]);
var ENABLED_VALUES = /* @__PURE__ */ new Set(["1", "on", "true", "yes"]);
function parseSpillConfigValue(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (!normalized) return null;
    if (DISABLED_VALUES.has(normalized)) return false;
    if (ENABLED_VALUES.has(normalized)) return true;
  }
  return null;
}
function getEnvValue(env, key, platform = process.platform) {
  const direct = env[key];
  if (direct !== void 0) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return void 0;
}
function getPrivateHomeDir(env = process.env, platform = process.platform) {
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
function hasUnsafeControlChars(p) {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}
function resolveDefaultCacheSubdirPaths(subDirName, env = process.env, platform = process.platform) {
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, "agy-fast");
  const subDir = path.join(cacheDir, subDirName);
  return { cacheDir, subDir, subDirName, strictDirs: [cacheParent, cacheDir, subDir] };
}
function resolveCacheSubdirPaths(subDirName, env = process.env, platform = process.platform) {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir = path.resolve(customCache);
    const subDir = path.join(cacheDir, subDirName);
    return { cacheDir, subDir, subDirName, strictDirs: [cacheDir, subDir] };
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base = path.resolve(geminiHome);
    const cacheParent = path.join(base, "cache");
    const cacheDir = path.join(cacheParent, "agy-fast");
    const subDir = path.join(cacheDir, subDirName);
    return { cacheDir, subDir, subDirName, strictDirs: [base, cacheParent, cacheDir, subDir] };
  }
  return resolveDefaultCacheSubdirPaths(subDirName, env, platform);
}
function isOwnedByCurrentUser(st, platform) {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}
function verifyRealDir(dirPath, platform, checkOwner) {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (checkOwner && !isOwnedByCurrentUser(st, platform)) return false;
    return true;
  } catch {
    return false;
  }
}
function readSafeConfigFlagFromCacheDir(cacheDir, strictDirs, configKey, platform) {
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform, true)) return null;
  }
  let realCacheDir;
  try {
    realCacheDir = fs.realpathSync(cacheDir);
  } catch {
    return null;
  }
  if (!verifyRealDir(realCacheDir, platform, true)) return null;
  const configPath = path.join(realCacheDir, "config.json");
  let st;
  try {
    st = fs.lstatSync(configPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st, platform)) {
    return null;
  }
  if (st.size > SPILL_CONFIG_MAX_BYTES) return null;
  let fd;
  try {
    const noFollow = platform !== "win32" && typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(configPath, fs.constants.O_RDONLY | noFollow);
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile() || !isOwnedByCurrentUser(fdStat, platform) || fdStat.size > SPILL_CONFIG_MAX_BYTES) {
      return null;
    }
    const chunks = [];
    const scratch = Buffer.allocUnsafe(4096);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > SPILL_CONFIG_MAX_BYTES) return null;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    const raw = Buffer.concat(chunks, total).toString("utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parseSpillConfigValue(parsed[configKey]);
  } catch {
    return null;
  } finally {
    if (fd !== void 0) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
  }
}
function readCacheConfigFlag(configKey, env = process.env, platform = process.platform) {
  const paths = resolveCacheSubdirPaths("spills", env, platform);
  if (!paths) return null;
  const primaryFlag = readSafeConfigFlagFromCacheDir(
    paths.cacheDir,
    paths.strictDirs.slice(0, -1),
    configKey,
    platform
  );
  if (primaryFlag !== null) return primaryFlag;
  const hasCustomCache = Boolean(getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim());
  const hasGeminiHome = Boolean(getEnvValue(env, "GEMINI_HOME", platform)?.trim());
  if (!hasCustomCache && hasGeminiHome) {
    const canonicalPaths = resolveDefaultCacheSubdirPaths("spills", env, platform);
    if (canonicalPaths) {
      const caseInsensitive = platform === "win32" || platform === "darwin";
      const canonicalKey = caseInsensitive ? canonicalPaths.cacheDir.toLowerCase() : canonicalPaths.cacheDir;
      const primaryKey = caseInsensitive ? paths.cacheDir.toLowerCase() : paths.cacheDir;
      if (canonicalKey !== primaryKey) {
        const fallbackFlag = readSafeConfigFlagFromCacheDir(
          canonicalPaths.cacheDir,
          canonicalPaths.strictDirs.slice(0, -1),
          configKey,
          platform
        );
        if (fallbackFlag !== null) return fallbackFlag;
      }
    }
  }
  return null;
}
function ensureSafeCacheSubdirPaths(paths, platform) {
  const { cacheDir, subDir, subDirName, strictDirs } = paths;
  const strictSet = new Set(strictDirs);
  for (const dir of strictDirs) {
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      if (!isOwnedByCurrentUser(st, platform)) return null;
    } catch (err) {
      const code = err?.code;
      if (code !== "ENOENT") return null;
    }
  }
  const missing = [];
  let cur = subDir;
  while (true) {
    try {
      const st = fs.lstatSync(cur);
      if (strictSet.has(cur)) {
        if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st, platform)) {
          return null;
        }
      } else {
        const resolvedStat = fs.statSync(cur);
        if (!resolvedStat.isDirectory()) return null;
      }
      break;
    } catch (err) {
      const code = err?.code;
      if (code !== "ENOENT") return null;
      missing.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    const dir = missing[i];
    try {
      fs.mkdirSync(dir, { mode: 448 });
    } catch (err) {
      const code = err?.code;
      if (code !== "EEXIST") return null;
    }
    if (!verifyRealDir(dir, platform, true)) return null;
    if (platform !== "win32") {
      try {
        fs.chmodSync(dir, 448);
      } catch {
        return null;
      }
    }
  }
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform, true)) return null;
  }
  if (platform !== "win32") {
    try {
      fs.chmodSync(subDir, 448);
    } catch {
      return null;
    }
  }
  try {
    const realCache = fs.realpathSync(cacheDir);
    const realSubDir = fs.realpathSync(subDir);
    if (path.dirname(realSubDir) !== realCache || path.basename(realSubDir) !== subDirName) {
      return null;
    }
    if (!verifyRealDir(realSubDir, platform, true)) return null;
    return realSubDir;
  } catch {
    return null;
  }
}
function ensureSafeCacheSubdir(subDirName, env = process.env, platform = process.platform) {
  const paths = resolveCacheSubdirPaths(subDirName, env, platform);
  if (!paths) return null;
  return ensureSafeCacheSubdirPaths(paths, platform);
}

// src/utils/command-slim.ts
var DEFAULT_MAX_LOG_BYTES = 16 * 1024 * 1024;
var DEFAULT_HEAD_CAP_BYTES = 1024 * 1024;
var DEFAULT_TAIL_CAP_BYTES = 1024 * 1024;
var DISABLED_VALUES2 = /* @__PURE__ */ new Set(["0", "off", "false", "no"]);
function getEnvValue2(env, key, platform = process.platform) {
  const direct = env[key];
  if (direct !== void 0) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return void 0;
}
function isCommandSlimEnabled(env = process.env, platform = process.platform) {
  const raw = getEnvValue2(env, "AGY_FAST_SLIM_RUN_COMMAND", platform)?.trim().toLowerCase();
  if (raw) {
    return !DISABLED_VALUES2.has(raw);
  }
  const configFlag = readCacheConfigFlag("slimRunCommand", env, platform);
  return configFlag !== null ? configFlag : true;
}
var ALREADY_WRAPPED_RE = /\b(?:slim-runner|pre-tool-slim)\.mjs\b/i;
var INTERACTIVE_OR_TTY_BINS = /* @__PURE__ */ new Set([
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
  "screen"
]);
var DESTRUCTIVE_BINS = /* @__PURE__ */ new Set(["format", "shutdown", "reboot"]);
var WRAPPER_PREFIX_BINS = /* @__PURE__ */ new Set(["env", "command", "nohup", "time", "nice"]);
var NOISY_PACKAGE_SUBCOMMANDS = /* @__PURE__ */ new Set([
  "test",
  "t",
  "install",
  "i",
  "ci",
  "audit",
  "ls",
  "list",
  "outdated"
]);
var NOISY_SCRIPT_NAME_RE = /(?:^|[:_-])(?:test|build|lint|check|typecheck|e2e|bench|compile|verify|coverage)(?:$|[:_-])/i;
var NOISY_NPX_BINS = /* @__PURE__ */ new Set([
  "tsc",
  "eslint",
  "vitest",
  "jest",
  "playwright",
  "vite",
  "webpack",
  "next",
  "turbo"
]);
var NOISY_DIRECT_BINS = /* @__PURE__ */ new Set([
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
  "invoke-webrequest"
]);
function splitShellStatements(commandLine) {
  const segments = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    const next = commandLine[i + 1];
    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if ((ch === "\\" || ch === "`") && next !== void 0) {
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
    if (ch === "\\" && next !== void 0) {
      i++;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      const seg = commandLine.slice(start, i).trim();
      if (seg) segments.push(seg);
      start = i + 1;
      continue;
    }
    if (ch === "&" && next === "&" || ch === "|" && next === "|") {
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
function splitPipelineStages(statement) {
  const stages = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < statement.length; i++) {
    const ch = statement[i];
    const next = statement[i + 1];
    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if ((ch === "\\" || ch === "`") && next !== void 0) {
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
    if (ch === "\\" && next !== void 0) {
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
function tokenizeStage(stage) {
  const tokens = [];
  let cur = "";
  let inToken = false;
  let quote = null;
  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i];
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
function normalizeBinName(token) {
  const stripped = token.replace(/^["']|["']$/g, "");
  const base = path2.win32.basename(stripped.replace(/\//g, "\\"));
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1|sh)$/, "");
}
function parseLeadingCommand(stage) {
  const rawTokens = tokenizeStage(stage);
  let idx = 0;
  while (idx < rawTokens.length) {
    let tok = rawTokens[idx];
    if (tok === "&" || tok === "." || tok === "(") {
      idx++;
      continue;
    }
    if (tok.startsWith("(") && tok.length > 1) {
      tok = tok.slice(1);
      rawTokens[idx] = tok;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    const lower = normalizeBinName(tok);
    if (WRAPPER_PREFIX_BINS.has(lower)) {
      idx++;
      while (idx < rawTokens.length && rawTokens[idx].startsWith("-")) {
        idx++;
      }
      continue;
    }
    break;
  }
  if (idx >= rawTokens.length) return null;
  const bin = normalizeBinName(rawTokens[idx]);
  if (!bin) return null;
  return { bin, rest: rawTokens.slice(idx + 1) };
}
function extractGitSubcommand(rest) {
  let i = 0;
  while (i < rest.length) {
    const tok = rest[i];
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
function isStageInteractiveOrDestructive(stage) {
  const parsed = parseLeadingCommand(stage);
  if (!parsed) return false;
  const { bin, rest } = parsed;
  if (INTERACTIVE_OR_TTY_BINS.has(bin) || DESTRUCTIVE_BINS.has(bin)) {
    return true;
  }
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
  if (bin === "remove-item" || bin === "ri") {
    if (rest.some((a) => /^-(?:recurse|r)$/i.test(a))) return true;
  }
  if (bin === "del" || bin === "erase") {
    if (rest.some((a) => /^\/[sqf]$/i.test(a))) return true;
  }
  if (bin === "git") {
    const gitCmd = extractGitSubcommand(rest);
    if (gitCmd) {
      const { sub, subArgs } = gitCmd;
      if (sub === "push" && subArgs.some((a) => a === "--force" || a === "--force-with-lease" || a === "-f")) {
        return true;
      }
      if (sub === "reset" && subArgs.some((a) => a === "--hard")) {
        return true;
      }
      if (sub === "clean" && subArgs.some(
        (a) => a === "--force" || a.startsWith("-") && !a.startsWith("--") && /f/.test(a)
      )) {
        return true;
      }
    }
  }
  return false;
}
function isByteBoundedOrCountOnlyPipeStage(stage) {
  const parsed = parseLeadingCommand(stage);
  if (!parsed) return false;
  const { bin, rest } = parsed;
  if (bin === "wc" || bin === "measure-object") {
    return true;
  }
  if (bin === "head" || bin === "tail") {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "-c" || arg === "--bytes") {
        const next = rest[i + 1];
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
function isShortBoundedGitOrHttpStage(stage) {
  const parsed = parseLeadingCommand(stage);
  if (!parsed) return false;
  const { bin, rest } = parsed;
  if (bin === "git") {
    const gitCmd = extractGitSubcommand(rest);
    if (!gitCmd || gitCmd.sub !== "log" && gitCmd.sub !== "diff") return false;
    const { subArgs } = gitCmd;
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i];
      if (a === "--stat" || a === "--shortstat" || a === "--name-only" || a === "--name-status") {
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
function isNoisyStage(stage) {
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
    while (i < rest.length && rest[i].startsWith("-")) {
      if (rest[i] === "-p" || rest[i] === "--package") i += 2;
      else i++;
    }
    const target = rest[i] ? normalizeBinName(rest[i]) : "";
    return NOISY_NPX_BINS.has(target);
  }
  if (/^python(?:3(?:\.\d+)?)?$|^py$/.test(bin)) {
    if (rest.length === 0) return false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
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
      gitCmd && (gitCmd.sub === "log" || gitCmd.sub === "diff" || gitCmd.sub === "show" || gitCmd.sub === "grep")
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
function shouldSlimCommand(commandLine, args) {
  if (args?.IsDaemon === true || args?.isDaemon === true) return false;
  if (typeof commandLine !== "string") return false;
  const trimmed = commandLine.trim();
  if (trimmed.length < 4 || trimmed.length > 8e3) return false;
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
    if (stages.length > 1 && isByteBoundedOrCountOnlyPipeStage(stages[stages.length - 1])) {
      continue;
    }
    if (stages.length === 1 && isShortBoundedGitOrHttpStage(stages[0])) {
      continue;
    }
    if (stages.some((stage) => isNoisyStage(stage))) {
      anyNoisyUnbounded = true;
    }
  }
  return anyNoisyUnbounded;
}

// src/pre-tool-slim.ts
var MAX_STDIN_BYTES = 256 * 1024;
var SPEC_TTL_MS = 24 * 60 * 60 * 1e3;
var SPEC_CLEANUP_SCAN_CAP = 200;
var SPEC_FILENAME_RE = /^spec-\d+-[0-9a-f]+\.json$/;
var UNSAFE_CONTROL_CHAR_RE = /[\0\r\n]/;
var ALLOW_ONLY = { decision: "allow" };
function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}
function extractToolInvocation(payload) {
  const toolCall = isPlainObject(payload.toolCall) ? payload.toolCall : isPlainObject(payload.tool_call) ? payload.tool_call : null;
  if (toolCall) {
    const toolName = typeof toolCall.name === "string" ? toolCall.name : typeof toolCall.toolName === "string" ? toolCall.toolName : typeof toolCall.tool_name === "string" ? toolCall.tool_name : "";
    const args = isPlainObject(toolCall.args) ? toolCall.args : isPlainObject(toolCall.arguments) ? toolCall.arguments : null;
    if (toolName && args) {
      return { toolName, args };
    }
  }
  const topToolName = typeof payload.toolName === "string" ? payload.toolName : typeof payload.tool_name === "string" ? payload.tool_name : "";
  const topArgs = isPlainObject(payload.args) ? payload.args : isPlainObject(payload.toolInput) ? payload.toolInput : isPlainObject(payload.tool_input) ? payload.tool_input : null;
  if (topToolName && topArgs) {
    return { toolName: topToolName, args: topArgs };
  }
  return null;
}
function extractCommandField(args) {
  for (const key of ["CommandLine", "commandLine", "command"]) {
    const val = args[key];
    if (typeof val === "string") {
      return { cmdKey: key, commandLine: val };
    }
  }
  return null;
}
function cleanupStaleSpecFiles(specDir, nowMs) {
  try {
    const names = fs2.readdirSync(specDir);
    const cutoffMs = nowMs - SPEC_TTL_MS;
    const limit = Math.min(names.length, SPEC_CLEANUP_SCAN_CAP);
    for (let i = 0; i < limit; i++) {
      const name = names[i];
      if (!SPEC_FILENAME_RE.test(name)) continue;
      const fullPath = path3.join(specDir, name);
      try {
        const st = fs2.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.mtimeMs < cutoffMs) {
          fs2.unlinkSync(fullPath);
        }
      } catch {
      }
    }
  } catch {
  }
}
function writeExclusiveSpecFile(specDir, commandLine, nowMs, platform) {
  const payload = JSON.stringify({
    version: 1,
    commandLine,
    createdAt: nowMs
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    const randHex = crypto.randomBytes(6).toString("hex");
    const fileName = `spec-${nowMs}-${randHex}.json`;
    const filePath = path3.join(specDir, fileName);
    let fd;
    try {
      fd = fs2.openSync(filePath, "wx", 384);
      fs2.writeFileSync(fd, payload, "utf8");
      if (platform !== "win32") {
        fs2.fchmodSync(fd, 384);
      }
      fs2.closeSync(fd);
      fd = void 0;
      return filePath;
    } catch (err) {
      const code = err?.code;
      if (fd !== void 0) {
        try {
          fs2.closeSync(fd);
        } catch {
        }
        fd = void 0;
        try {
          fs2.unlinkSync(filePath);
        } catch {
        }
      }
      if (code === "EEXIST") continue;
      return null;
    }
  }
  return null;
}
function quoteShellArg(arg, platform) {
  if (platform === "win32") {
    if (/[`"$]/.test(arg)) {
      return `'${arg.replace(/'/g, "''")}'`;
    }
    return `"${arg}"`;
  }
  if (/["$`\\]/.test(arg)) {
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }
  return `"${arg}"`;
}
function formatWrappedCommand(nodeExec, slimRunnerPath, specPath, platform) {
  if (UNSAFE_CONTROL_CHAR_RE.test(nodeExec) || UNSAFE_CONTROL_CHAR_RE.test(slimRunnerPath) || UNSAFE_CONTROL_CHAR_RE.test(specPath)) {
    return null;
  }
  const qNode = quoteShellArg(nodeExec, platform);
  const qRunner = quoteShellArg(slimRunnerPath, platform);
  const qSpec = quoteShellArg(specPath, platform);
  if (platform === "win32") {
    return `& ${qNode} ${qRunner} --spec ${qSpec}`;
  }
  return `${qNode} ${qRunner} --spec ${qSpec}`;
}
function processPreToolSlim(payload, opts = {}) {
  try {
    if (!isPlainObject(payload)) return ALLOW_ONLY;
    const hookEvent = typeof payload.hookEventName === "string" ? payload.hookEventName : typeof payload.hook_event_name === "string" ? payload.hook_event_name : "";
    if (hookEvent && hookEvent !== "PreToolUse" && hookEvent !== "pre_tool_use") {
      return ALLOW_ONLY;
    }
    const invocation = extractToolInvocation(payload);
    if (!invocation || invocation.toolName !== "run_command") {
      return ALLOW_ONLY;
    }
    const env = opts.env ?? process.env;
    const platform = opts.platform ?? process.platform;
    if (!isCommandSlimEnabled(env, platform)) {
      return ALLOW_ONLY;
    }
    const cmdField = extractCommandField(invocation.args);
    if (!cmdField) return ALLOW_ONLY;
    if (!shouldSlimCommand(cmdField.commandLine, invocation.args)) {
      return ALLOW_ONLY;
    }
    const nodeExec = opts.nodeExecPath ?? process.execPath;
    const slimRunnerPath = opts.slimRunnerPath ?? path3.resolve(path3.dirname(fileURLToPath(import.meta.url)), "slim-runner.mjs");
    const shouldVerifyRunner = opts.verifyRunnerExists ?? !opts.slimRunnerPath;
    if (shouldVerifyRunner && !fs2.existsSync(slimRunnerPath)) {
      return ALLOW_ONLY;
    }
    const nowMs = opts.nowMs !== void 0 && Number.isFinite(opts.nowMs) ? Math.max(0, Math.trunc(opts.nowMs)) : Date.now();
    let specDir = null;
    if (opts.specDir) {
      fs2.mkdirSync(opts.specDir, { recursive: true, mode: 448 });
      specDir = opts.specDir;
    } else {
      specDir = ensureSafeCacheSubdir("slim-specs", env, platform);
    }
    if (!specDir) return ALLOW_ONLY;
    const specPath = writeExclusiveSpecFile(specDir, cmdField.commandLine, nowMs, platform);
    if (!specPath) return ALLOW_ONLY;
    cleanupStaleSpecFiles(specDir, nowMs);
    const wrapped = formatWrappedCommand(nodeExec, slimRunnerPath, specPath, platform);
    if (!wrapped) {
      try {
        fs2.unlinkSync(specPath);
      } catch {
      }
      return ALLOW_ONLY;
    }
    return {
      decision: "allow",
      overwrite: {
        [cmdField.cmdKey]: wrapped
      }
    };
  } catch {
    return ALLOW_ONLY;
  }
}
async function readStdin(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const endsWithCloseBrace = (buf) => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i];
        if (b === 32 || b === 9 || b === 10 || b === 13) continue;
        return b === 125;
      }
      return false;
    };
    const hasCompleteJsonObject = () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text);
        return isPlainObject(parsed);
      } catch {
        return false;
      }
    };
    const onData = (chunk) => {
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
    const ignoreLateError = () => {
    };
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
      if (typeof process.stdin.unref === "function") {
        process.stdin.unref();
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
function writeAndExit(payload) {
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
async function main() {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit('{"decision":"allow"}\n');
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      writeAndExit('{"decision":"allow"}\n');
      return;
    }
    const decision = processPreToolSlim(parsed);
    writeAndExit(`${JSON.stringify(decision)}
`);
  } catch {
    writeAndExit('{"decision":"allow"}\n');
  }
}
function isBuiltHookEntrypoint() {
  try {
    return path3.basename(fileURLToPath(import.meta.url)) === "pre-tool-slim.mjs";
  } catch {
    return false;
  }
}
if (isBuiltHookEntrypoint()) {
  void main();
}
export {
  processPreToolSlim
};
