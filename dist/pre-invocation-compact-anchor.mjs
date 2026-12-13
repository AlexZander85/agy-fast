// agy-fast PreInvocation Post-Compact Anchor Hook (bundled zero-dependency ESM)


// src/pre-invocation-compact-anchor.ts
import crypto2 from "node:crypto";
import { spawnSync } from "node:child_process";
import fs3 from "node:fs";
import path3 from "node:path";
import { fileURLToPath } from "node:url";

// src/utils/post-compact-anchor.ts
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

// src/utils/output-filter.ts
function sliceUtf8Bytes(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let bytes = 0;
  let endIndex = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const unitLen = cp > 65535 ? 2 : 1;
    const chBytes = cp <= 127 ? 1 : cp <= 2047 ? 2 : cp <= 65535 ? 3 : 4;
    if (bytes + chBytes > limit) break;
    bytes += chBytes;
    i += unitLen;
    endIndex = i;
  }
  return text.slice(0, endIndex);
}
function truncateWithByteNotice(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= limit) return text;
  if (limit < 56) {
    if (limit <= 3) return sliceUtf8Bytes(text, limit);
    return `${sliceUtf8Bytes(text, limit - 3)}...`;
  }
  const maxNoticeBytes = Buffer.byteLength(
    `
... [truncated: showed ${totalBytes} of ${totalBytes} bytes]`,
    "utf8"
  );
  const cutoffBytes = Math.max(0, limit - maxNoticeBytes);
  if (cutoffBytes < 8) {
    return `${sliceUtf8Bytes(text, limit - 3)}...`;
  }
  let slice = sliceUtf8Bytes(text, cutoffBytes);
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > 0 && Buffer.byteLength(slice.slice(0, lastNewline), "utf8") > cutoffBytes * 0.6) {
    slice = slice.slice(0, lastNewline);
  }
  const shownBytes = Buffer.byteLength(slice, "utf8");
  const result = `${slice}
... [truncated: showed ${shownBytes} of ${totalBytes} bytes]`;
  return Buffer.byteLength(result, "utf8") <= limit ? result : sliceUtf8Bytes(result, limit);
}

// src/utils/post-compact-anchor.ts
var MAX_TRANSCRIPT_SCAN_BYTES = 16 * 1024 * 1024;
var MAX_UNRESOLVED_CHECK_FAILURES = 12;
var DEFAULT_REDLINES_MAX_BYTES = 520;
var DEFAULT_REDLINES_MAX_ITEMS = 8;
var DEFAULT_REDLINE_MAX_CHARS = 140;
var DEFAULT_ANCHOR_MAX_BYTES = 1400;
function clearUnresolvedOnCleanCommit(prev, gitHeadSha, isDirty) {
  if (prev.length === 0) return [];
  if (isDirty) return [...prev];
  const sha = typeof gitHeadSha === "string" ? gitHeadSha.trim() : "";
  if (!sha) return [...prev];
  return prev.filter((item) => Boolean(item.gitHeadSha && item.gitHeadSha.trim() === sha));
}
function readTranscriptLinesBounded(transcriptPath, maxFileBytes, mode, onLine) {
  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return;
    const totalSize = stat.size;
    const cap = Math.max(1024, Math.trunc(maxFileBytes));
    const scanRange = (startOffset, byteBudget, skipPartialFirstLine, baseIndex) => {
      const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, byteBudget));
      const decoder = new StringDecoder("utf8");
      let pos = startOffset;
      let remaining = byteBudget;
      let carry = "";
      let lineIdx = baseIndex;
      let dropFirst = skipPartialFirstLine;
      while (remaining > 0) {
        const toRead = Math.min(chunkBuf.length, remaining);
        const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        remaining -= bytesRead;
        const decoded = decoder.write(chunkBuf.subarray(0, bytesRead));
        const combined = carry + decoded;
        let lineStart = 0;
        for (let i = 0; i < combined.length; i++) {
          if (combined.charCodeAt(i) === 10) {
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
              byteLength: Buffer.byteLength(line, "utf8")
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
          byteLength: Buffer.byteLength(line, "utf8")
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
      scanRange(startOffset, cap, true, startOffset);
      return;
    }
    const half = Math.floor(cap / 2);
    const nextIdx = scanRange(0, half, false, 0);
    const tailStart = totalSize - (cap - half);
    scanRange(tailStart, cap - half, true, nextIdx + 1);
  } catch {
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
  }
}
var EN_CONSTRAINT_CUE_RE = /\b(?:never|do\s+not|don['’]t|must\s+not|mustn['’]t|forbidden|prohibited|read[- ]only|only\s+(?:edit|modify|touch|write|change|work\s+in|use)|always\s+(?:keep|use|preserve|prepend|pass|stay|follow)|no\s+(?:edits?|writes?|deletions?|push(?:ing)?|force[- ]push|commits?)|stop\s+(?:editing|touching|modifying|deleting|using))\b/i;
var RU_CONSTRAINT_CUE_RE = /(?:^|[^\p{L}\p{N}_])(?:не\s+трогай(?:те)?|не\s+удаляй(?:те)?|не\s+меняй(?:те)?|не\s+редактируй(?:те)?|не\s+пуш(?:ь|те)?|не\s+коммить(?:те)?|запрещено|никогда|только\s+в|только\s+для\s+чтения|всегда\s+(?:держи|сохраняй|используй|передавай|пиши)|нельзя|без\s+(?:моего\s+)?(?:разрешения|подтверждения|согласия))(?=$|[^\p{L}\p{N}_])/iu;
var ONE_SHOT_EN_RE = /\b(?:this\s+turn\s+only|for\s+this\s+turn(?:\s+only)?|just\s+once|only\s+once|this\s+time\s+only|one[- ]time\s+only|for\s+now\s+only)\b/i;
var ONE_SHOT_RU_RE = /(?:^|[^\p{L}\p{N}_])(?:в\s+этот\s+раз|только\s+в\s+этот\s+раз|только\s+сейчас|один\s+раз|только\s+на\s+этот\s+ход|разово)(?=$|[^\p{L}\p{N}_])/iu;
var SYSTEM_BOILERPLATE_RE = /^(?:\[agy-fast\s+(?:startup snapshot|post-compact anchor)\]|The following is a <SYSTEM_MESSAGE>|The following system message was injected)/i;
var STRIP_XML_BLOCK_RE = /<(SYSTEM_MESSAGE|user_information|artifacts|skills|user_rules|mcp_servers|subagents|guidelines|communication_style|slash_commands|messaging|featured_plugins|conversation_transcript|identity)\b[^>]*>[\s\S]*?<\/\1>/gi;
var USER_REQUEST_BLOCK_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi;
var CODE_FENCE_RE = /```[\s\S]*?```/g;
function extractTextFromContentField(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const rec = item;
        if (typeof rec.text === "string") parts.push(rec.text);
        else if (typeof rec.content === "string") parts.push(rec.content);
      }
    }
    return parts.join("\n");
  }
  return "";
}
function extractValidatedUserText(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed;
  const stepType = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
  const role = typeof obj.role === "string" ? obj.role.toLowerCase() : obj.message && typeof obj.message === "object" && !Array.isArray(obj.message) ? typeof obj.message.role === "string" ? obj.message.role.toLowerCase() : "" : "";
  if (role === "assistant" || role === "system" || role === "tool" || role === "model" || stepType && stepType !== "USER_INPUT" && stepType !== "USER" && stepType !== "USER_MESSAGE") {
    return null;
  }
  const isUserRecord = stepType === "USER_INPUT" || stepType === "USER" || stepType === "USER_MESSAGE" || role === "user";
  if (!isUserRecord) return null;
  let raw = "";
  if (obj.content !== void 0) {
    raw = extractTextFromContentField(obj.content);
  } else if (typeof obj.text === "string") {
    raw = obj.text;
  } else if (obj.message && typeof obj.message === "object" && !Array.isArray(obj.message)) {
    const msg = obj.message;
    raw = extractTextFromContentField(msg.content ?? msg.text);
  } else if (obj.userInput && typeof obj.userInput === "object" && !Array.isArray(obj.userInput)) {
    const ui = obj.userInput;
    raw = extractTextFromContentField(ui.items ?? ui.content ?? ui.text);
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const userBlocks = [];
  USER_REQUEST_BLOCK_RE.lastIndex = 0;
  let match;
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
function splitCandidateClauses(rawText) {
  const withoutFences = rawText.replace(CODE_FENCE_RE, "\n");
  const lines = withoutFences.replace(/\r\n/g, "\n").split("\n");
  const clauses = [];
  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/^[-*•]\s+/, "").replace(/^\d+[.)]\s+/, "").replace(/\s+/g, " ").trim();
    if (!line) continue;
    const parts = line.split(/(?<=[.!?])\s+(?=[A-ZА-ЯЁ0-9"'«`])/);
    for (const part of parts) {
      const cleaned = part.trim();
      if (cleaned) clauses.push(cleaned);
    }
  }
  return clauses;
}
function formatTokenSafePreviewChars(text, maxChars) {
  if (text.length <= maxChars) return text;
  const budget = maxChars - 3;
  if (budget <= 0) return "";
  if (/\s/.test(text[budget])) {
    return `${text.slice(0, budget).trimEnd()}...`;
  }
  const lastSpace = text.lastIndexOf(" ", budget - 1);
  if (lastSpace > 0) {
    const trimmed = text.slice(0, lastSpace).trimEnd().replace(/[,;:-]+$/, "").trimEnd();
    if (trimmed.length > 0) {
      return `${trimmed}...`;
    }
  }
  return "";
}
function formatTokenSafePreviewBytes(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const budget = maxBytes - 3;
  if (budget <= 0) return "";
  const prefix = sliceUtf8Bytes(text, budget);
  if (prefix.length < text.length && /\s/.test(text[prefix.length])) {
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
function normalizeDedupKey(text) {
  return text.toLowerCase().replace(/\s+/g, " ").replace(/[.!?;:,]+$/, "").trim();
}
function extractUserRedlines(transcriptPath, opts = {}) {
  if (!transcriptPath || typeof transcriptPath !== "string") return [];
  const maxBytes = typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? Math.trunc(opts.maxBytes) : DEFAULT_REDLINES_MAX_BYTES;
  const maxItems = typeof opts.maxItems === "number" && Number.isFinite(opts.maxItems) && opts.maxItems > 0 ? Math.trunc(opts.maxItems) : DEFAULT_REDLINES_MAX_ITEMS;
  const maxPreviewChars = typeof opts.maxPreviewChars === "number" && Number.isFinite(opts.maxPreviewChars) && opts.maxPreviewChars > 10 ? Math.trunc(opts.maxPreviewChars) : DEFAULT_REDLINE_MAX_CHARS;
  const maxFileBytes = typeof opts.maxFileBytes === "number" && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0 ? Math.min(Math.trunc(opts.maxFileBytes), MAX_TRANSCRIPT_SCAN_BYTES) : MAX_TRANSCRIPT_SCAN_BYTES;
  const candidates = [];
  const seen = /* @__PURE__ */ new Set();
  readTranscriptLinesBounded(transcriptPath, maxFileBytes, "head-tail", ({ text }) => {
    if (!text) return;
    if (!text.includes("USER_INPUT") && !text.includes("USER_MESSAGE") && !text.includes('"user"')) {
      return;
    }
    let parsed;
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
  const packed = [];
  let usedBytes = 0;
  for (const item of candidates) {
    if (packed.length >= maxItems) break;
    const sepBytes = packed.length > 0 ? 1 : 0;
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
    if (maxBytes - usedBytes < 20) break;
  }
  return packed;
}
var CHECKPOINT_TYPE_RE = /^(?:CHECKPOINT|COMPACTION|CONTEXT_CHECKPOINT|SUMMARY_CHECKPOINT)$/i;
function extractCheckpointTimestamp(obj) {
  const candidates = [
    obj.timestamp,
    obj.ts,
    obj.createdAt,
    obj.created_at
  ];
  if (obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)) {
    const meta = obj.metadata;
    candidates.push(meta.createdAt, meta.timestamp, meta.ts);
  }
  if (obj.checkpoint && typeof obj.checkpoint === "object" && !Array.isArray(obj.checkpoint)) {
    const cp = obj.checkpoint;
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
function findLatestCheckpointMarker(transcriptPath, maxFileBytes = MAX_TRANSCRIPT_SCAN_BYTES) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  let latest = null;
  readTranscriptLinesBounded(transcriptPath, maxFileBytes, "tail", ({ lineIndex, text, byteLength }) => {
    if (!text) return;
    if (!text.includes("CHECKPOINT") && !text.includes("checkpoint") && !text.includes("COMPACTION") && !text.includes("compaction")) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const obj = parsed;
    const typeStr = typeof obj.type === "string" ? obj.type.trim() : "";
    const eventStr = typeof obj.event === "string" ? obj.event.trim() : "";
    const kindStr = typeof obj.kind === "string" ? obj.kind.trim() : "";
    const hasCheckpointObj = obj.checkpoint !== void 0 && obj.checkpoint !== null && typeof obj.checkpoint === "object";
    const isCheckpoint = CHECKPOINT_TYPE_RE.test(typeStr) || CHECKPOINT_TYPE_RE.test(eventStr) || CHECKPOINT_TYPE_RE.test(kindStr) || hasCheckpointObj;
    if (!isCheckpoint) return;
    const ts = extractCheckpointTimestamp(obj);
    const suffix = ts || String(byteLength);
    latest = {
      index: lineIndex,
      key: `cp:${lineIndex}:${suffix}`,
      ...ts ? { timestamp: ts } : {}
    };
  });
  return latest;
}
function formatFailureLine(failure) {
  const exitPart = typeof failure.exitCode === "number" ? ` (exit ${failure.exitCode})` : "";
  const cmdPart = failure.command ? ` \`${failure.command}\`` : "";
  const rawSummary = failure.summary?.replace(/\s+/g, " ").trim() ?? "";
  const summaryPart = rawSummary ? ` - ${formatTokenSafePreviewChars(rawSummary, 90) || rawSummary.slice(0, 87) + "..."}` : "";
  return `- ${failure.identity}:${cmdPart}${exitPart}${summaryPart}`;
}
function formatModifiedFilesSection(files, maxFiles) {
  if (files.length === 0) return "";
  const shown = files.slice(0, maxFiles);
  const extra = files.length - shown.length;
  const suffix = extra > 0 ? ` (+${extra} more)` : "";
  return `Modified files: ${shown.join(", ")}${suffix}`;
}
function buildPostCompactAnchor(input) {
  const maxBytes = typeof input.maxBytes === "number" && Number.isFinite(input.maxBytes) && input.maxBytes > 0 ? Math.trunc(input.maxBytes) : DEFAULT_ANCHOR_MAX_BYTES;
  const redlinesBudget = Math.min(
    input.redlinesMaxBytes ?? DEFAULT_REDLINES_MAX_BYTES,
    Math.max(120, Math.floor(maxBytes * 0.45))
  );
  const redlines = input.transcriptPath ? extractUserRedlines(input.transcriptPath, {
    maxBytes: redlinesBudget,
    maxItems: input.redlinesMaxItems ?? DEFAULT_REDLINES_MAX_ITEMS
  }) : [];
  const failures = (input.unresolvedFailures ?? []).filter((f) => Boolean(f && f.identity && f.command)).slice(-MAX_UNRESOLVED_CHECK_FAILURES);
  const modifiedFiles = [];
  const seenFiles = /* @__PURE__ */ new Set();
  for (const f of input.modifiedFiles ?? []) {
    const clean = typeof f === "string" ? f.trim() : "";
    if (!clean || seenFiles.has(clean)) continue;
    seenFiles.add(clean);
    modifiedFiles.push(clean);
  }
  if (redlines.length === 0 && failures.length === 0 && modifiedFiles.length === 0) {
    return "";
  }
  const headerLines = ["[agy-fast post-compact anchor]"];
  const cwdClean = typeof input.cwd === "string" ? input.cwd.trim() : "";
  if (cwdClean) {
    headerLines.push(`Workspace: ${path.normalize(cwdClean)}`);
  }
  const assemble = (rItems, fItems, mLimit2) => {
    const sections = [headerLines.join("\n")];
    if (rItems.length > 0) {
      sections.push(`User redlines:
${rItems.map((r) => `- ${r}`).join("\n")}`);
    }
    if (fItems.length > 0) {
      sections.push(`Unresolved failures:
${fItems.map(formatFailureLine).join("\n")}`);
    }
    if (modifiedFiles.length > 0 && mLimit2 > 0) {
      sections.push(formatModifiedFilesSection(modifiedFiles, mLimit2));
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

// src/utils/updater-core.ts
import crypto from "node:crypto";
import { promises as fs2, realpathSync } from "node:fs";
import os from "node:os";
import path2 from "node:path";

// src/utils/exec-utils.ts
var DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
var strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

// src/utils/updater-core.ts
var LOCK_STALE_MS = 10 * 60 * 1e3;
function getHomeDir(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const userProfile = env.USERPROFILE?.trim();
    if (userProfile) return userProfile;
    const driveHome = env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}`.trim() : "";
    if (driveHome) return driveHome;
    const home = env.HOME?.trim();
    if (home) return home;
    return os.homedir();
  }
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}
function canonicalizePathForStateKey(targetPath, platform = process.platform) {
  const resolved = path2.resolve(targetPath);
  const tail = [];
  let cur = resolved;
  let canonical = resolved;
  while (true) {
    try {
      const real = typeof realpathSync.native === "function" ? realpathSync.native(cur) : realpathSync(cur);
      canonical = tail.length > 0 ? path2.join(real, ...tail.reverse()) : real;
      break;
    } catch (err) {
      const code = err?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        canonical = resolved;
        break;
      }
      const parent = path2.dirname(cur);
      if (parent === cur) {
        canonical = resolved;
        break;
      }
      tail.push(path2.basename(cur));
      cur = parent;
    }
  }
  const normalized = path2.resolve(canonical);
  return platform === "win32" || platform === "darwin" ? normalized.toLowerCase() : normalized;
}
function getUpdaterPaths(env = process.env, pluginDir) {
  const custom = env.AGY_FAST_CACHE_DIR?.trim();
  const cacheDir = custom ? path2.resolve(custom) : path2.join(getHomeDir(env), ".gemini", "cache", "agy-fast");
  let stateDir = cacheDir;
  if (!custom && pluginDir && pluginDir.trim()) {
    const defaultGlobalPluginDir = path2.join(
      getHomeDir(env),
      ".gemini",
      "config",
      "plugins",
      "agy-fast"
    );
    const canonPlugin = canonicalizePathForStateKey(pluginDir);
    const canonDefault = canonicalizePathForStateKey(defaultGlobalPluginDir);
    if (canonPlugin !== canonDefault) {
      const installKey = crypto.createHash("sha256").update(canonPlugin).digest("hex").slice(0, 16);
      stateDir = path2.join(cacheDir, "installs", installKey);
    }
  }
  return {
    cacheDir,
    stateFile: path2.join(stateDir, "update-state.json"),
    configFile: path2.join(cacheDir, "config.json"),
    lockFile: path2.join(stateDir, "update.lock")
  };
}
var MAX_CHECKSUMS_BYTES = 64 * 1024;

// src/pre-invocation-compact-anchor.ts
var STATE_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var MAX_STDIN_BYTES = 256 * 1024;
var MAX_PRUNE_SCAN = 200;
var COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;
var SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
var tmpWriteSeq = 0;
function readJsonFileSync(filePath) {
  try {
    const raw = fs3.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function writeJsonAtomicallySync(filePath, data) {
  fs3.mkdirSync(path3.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${++tmpWriteSeq}`;
  fs3.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}
`, "utf8");
  try {
    fs3.renameSync(tmpPath, filePath);
  } catch {
    try {
      fs3.copyFileSync(tmpPath, filePath);
    } finally {
      try {
        fs3.unlinkSync(tmpPath);
      } catch {
      }
    }
  }
}
function isCompactAnchorEnabled(env, configPath) {
  const rawEnv = env.AGY_FAST_COMPACT_ANCHOR?.trim().toLowerCase();
  if (rawEnv === "0" || rawEnv === "false" || rawEnv === "off") {
    return false;
  }
  if (rawEnv === "1" || rawEnv === "true" || rawEnv === "on") {
    return true;
  }
  const cfg = readJsonFileSync(configPath);
  if (cfg && cfg.compactAnchor === false) {
    return false;
  }
  return true;
}
function isCompactInvocation(payload) {
  const candidates = [
    payload.prompt,
    payload.userPrompt,
    payload.user_prompt,
    payload.userInput,
    payload.user_input,
    payload.command,
    payload.slashCommand,
    payload.slash_command
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && COMPACT_CMD_RE.test(cand.trim())) {
      return true;
    }
  }
  return false;
}
function resolveTranscriptPath(payload) {
  const raw = typeof payload.transcriptPath === "string" ? payload.transcriptPath.trim() : typeof payload.transcript_path === "string" ? payload.transcript_path.trim() : "";
  return raw;
}
function resolveConversationId(payload, transcriptPath) {
  for (const cand of [
    payload.conversationId,
    payload.conversation_id,
    payload.sessionId,
    payload.session_id
  ]) {
    if (typeof cand === "string" && cand.trim()) {
      return cand.trim();
    }
  }
  return crypto2.createHash("sha256").update(path3.resolve(transcriptPath)).digest("hex").slice(0, 24);
}
function toSafeStateFilename(convId) {
  if (SAFE_CONV_ID_RE.test(convId) && convId !== "." && convId !== ".." && !convId.includes("..")) {
    return `${convId}.json`;
  }
  const hash = crypto2.createHash("sha256").update(convId).digest("hex").slice(0, 24);
  return `${hash}.json`;
}
function resolveWorkspaceCwd(payload) {
  const lists = [
    payload.workspacePaths,
    payload.workspace_paths,
    payload.workspaceRoots,
    payload.workspace_roots
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        const dir = path3.resolve(item.trim());
        try {
          if (fs3.statSync(dir).isDirectory()) return dir;
        } catch {
        }
      }
    }
  }
  if (typeof payload.cwd === "string" && payload.cwd.trim()) {
    const dir = path3.resolve(payload.cwd.trim());
    try {
      if (fs3.statSync(dir).isDirectory()) return dir;
    } catch {
    }
  }
  return "";
}
function inspectGitStateFast(cwd) {
  if (!cwd) return { modifiedFiles: [], isDirty: false, headSha: null };
  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C"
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
        env: gitEnv
      }
    );
    if (res.error || res.status !== 0) {
      return { modifiedFiles: [], isDirty: false, headSha: null };
    }
    const files = [];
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
    let headSha = null;
    if (!isDirty) {
      const shaRes = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd,
        encoding: "utf8",
        timeout: 300,
        windowsHide: true,
        env: gitEnv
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
function pruneStaleStateFiles(stateDir, nowMs, excludeFile) {
  try {
    const entries = fs3.readdirSync(stateDir, { withFileTypes: true });
    const cutoff = nowMs - STATE_TTL_MS;
    let scanned = 0;
    for (const entry of entries) {
      if (scanned >= MAX_PRUNE_SCAN) break;
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      scanned++;
      const fullPath = path3.join(stateDir, entry.name);
      if (fullPath === excludeFile) continue;
      try {
        const st = fs3.statSync(fullPath);
        if (st.mtimeMs < cutoff) {
          fs3.unlinkSync(fullPath);
        }
      } catch {
      }
    }
  } catch {
  }
}
function evaluateCompactAnchorHook(payload, opts = {}) {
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
      if (!fs3.statSync(transcriptPath).isFile()) {
        return {};
      }
    } catch {
      return {};
    }
    const marker = findLatestCheckpointMarker(transcriptPath);
    if (!marker) {
      return {};
    }
    const convId = resolveConversationId(payload, transcriptPath);
    const stateDir = opts.stateDir ?? path3.join(updaterPaths.cacheDir, "compact-anchor-state");
    const stateFile = path3.join(stateDir, toSafeStateFilename(convId));
    const existing = readJsonFileSync(stateFile);
    if (existing?.lastInjectedEpisodeKey === marker.key) {
      return {};
    }
    const cwd = resolveWorkspaceCwd(payload);
    let unresolvedFailures = Array.isArray(
      payload.unresolvedFailures
    ) ? payload.unresolvedFailures : Array.isArray(existing?.unresolvedFailures) ? existing.unresolvedFailures : [];
    let modifiedFiles = Array.isArray(payload.modifiedFiles) ? payload.modifiedFiles : [];
    if (!opts.skipGit && cwd && (!Array.isArray(payload.modifiedFiles) || unresolvedFailures.length > 0)) {
      const gitState = inspectGitStateFast(cwd);
      if (!Array.isArray(payload.modifiedFiles)) {
        modifiedFiles = gitState.modifiedFiles;
      }
      if (unresolvedFailures.length > 0 && !gitState.isDirty && gitState.headSha) {
        unresolvedFailures = clearUnresolvedOnCleanCommit(
          unresolvedFailures,
          gitState.headSha,
          false
        );
      }
    }
    const anchorText = buildPostCompactAnchor({
      transcriptPath,
      cwd: cwd || void 0,
      unresolvedFailures,
      modifiedFiles,
      maxBytes: opts.maxBytes ?? DEFAULT_ANCHOR_MAX_BYTES
    });
    if (!anchorText) {
      return {};
    }
    const nowMs = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const nextState = {
      conversationId: convId,
      lastInjectedEpisodeKey: marker.key,
      updatedAt: new Date(nowMs).toISOString(),
      ...unresolvedFailures.length > 0 ? { unresolvedFailures } : {}
    };
    try {
      writeJsonAtomicallySync(stateFile, nextState);
      pruneStaleStateFiles(stateDir, nowMs, stateFile);
    } catch {
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: anchorText
          }
        }
      ]
    };
  } catch {
    return {};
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
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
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
      writeAndExit("{}\n");
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      writeAndExit("{}\n");
      return;
    }
    const response = evaluateCompactAnchorHook(payload, { env: process.env });
    writeAndExit(`${JSON.stringify(response)}
`);
  } catch {
    writeAndExit("{}\n");
  }
}
function shouldAutoRunMain() {
  let selfPath;
  try {
    selfPath = path3.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
  const base = path3.basename(selfPath);
  if (base !== "pre-invocation-compact-anchor.mjs" && base !== "pre-invocation-compact-anchor.ts") {
    return false;
  }
  const entry = process.argv[1];
  if (!entry) return true;
  return path3.resolve(entry) === selfPath;
}
if (shouldAutoRunMain()) {
  void main();
}
export {
  STATE_TTL_MS,
  evaluateCompactAnchorHook
};
