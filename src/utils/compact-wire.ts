const LINE_NUMBER_PREFIX_RE = /^\s*\d+:(?: |$)/;

const LEADING_MODIFIER_RE =
  /^(?:(?:export|default|declare|async|abstract|public|private|protected|static|readonly|override|unsafe|extern|final|virtual|pub(?:\([^)\s]{1,32}\))?)\s+)/;

const DECLARATION_START_RE =
  /^(?:export(?:\s|\{)|function(?:\s|\*|\()|class\s|interface\s|type\s|def\s|fn\s|func(?:\s|\()|struct\s|impl(?:\s|<)|enum\s)/;

const CONTROL_FLOW_RE =
  /\b(?:if(?:\s|\()|else\b|elif(?:\s|\()|switch\b|case\s|for(?:\s|\()|while(?:\s|\()|try\b|catch\b|except\b|finally\b|return\b|throw\b|raise\b|await\s|assert\b|expect\s*\()/;

const ANNOTATION_RE = /\b(?:TODO|FIXME|INVARIANT)\b/;

const STRUCTURAL_BRACE_RE = /^[{}()[\];,]+$/;

const WORD_TOKEN_RE = /[A-Za-z0-9_]+/g;

// Single-pass linear lexer (no nested quantifiers / zero ReDoS):
// - Branches 1-4 consume and skip URLs, already-interned `@N/...` tokens,
//   Windows drive paths (`C:/...` or `C:\...`), and POSIX absolute paths (`/...`).
// - Branch 5 captures candidate multi-segment relative paths (`a/b/c...`).
const PATH_TOKEN_RE =
  /(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>()[\]{},;]+)|(?:@[0-9]+\/[^\s"'`<>()[\]{},;]+)|(?:[A-Za-z]:[\\/][^\s"'`<>()[\]{},;]+)|(?:\/[^\s"'`<>()[\]{},;]+)|([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.@-]+){2,}\/?)/g;

const MIN_PRUNE_LINES = 16;
const MIN_ELIDE_RUN = 3;
const MIN_PREFIX_LEN = 14;
const MIN_PREFIX_SLASHES = 2;
const MIN_PREFIX_OCCURRENCES = 3;
const MAX_PATH_ALIASES = 6;

function formatElidedMarker(count: number): string {
  return `  … ${count} low-signal lines elided …`;
}

function stripLeadingModifiers(trimmed: string): string {
  let cur = trimmed;
  for (let steps = 0; steps < 8; steps++) {
    const match = LEADING_MODIFIER_RE.exec(cur);
    if (!match) break;
    // Keep bare `export ` if it is not followed by another declaration keyword
    const rest = cur.slice(match[0].length);
    if (match[0].startsWith("export") && !DECLARATION_START_RE.test(rest) && !LEADING_MODIFIER_RE.test(rest)) {
      return cur;
    }
    cur = rest;
  }
  return cur;
}

function isPrimaryKeystone(codeLine: string): boolean {
  const trimmed = codeLine.trim();
  if (!trimmed) return false;
  if (ANNOTATION_RE.test(trimmed)) return true;
  if (CONTROL_FLOW_RE.test(trimmed)) return true;
  if (DECLARATION_START_RE.test(trimmed)) return true;
  const afterModifiers = stripLeadingModifiers(trimmed);
  if (afterModifiers !== trimmed && DECLARATION_START_RE.test(afterModifiers)) {
    return true;
  }
  return false;
}

function isBlankOrStructuralBrace(codeLine: string): boolean {
  const trimmed = codeLine.trim();
  return trimmed.length === 0 || STRUCTURAL_BRACE_RE.test(trimmed);
}

function scoreLineEntropy(codeLine: string): number {
  const len = codeLine.length;
  if (len === 0) return 0;
  const tokens = codeLine.match(WORD_TOKEN_RE);
  if (!tokens || tokens.length <= 1) return 0;
  const counts = new Map<string, number>();
  for (const tok of tokens) {
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
  }
  const total = tokens.length;
  let entropy = 0;
  for (const c of counts.values()) {
    const p = c / total;
    entropy -= p * Math.log2(p);
  }
  return entropy * Math.log2(len + 1);
}

function computeJoinedLengths(lines: string[]): { chars: number; bytes: number } {
  if (lines.length === 0) return { chars: 0, bytes: 0 };
  let chars = lines.length - 1;
  let bytes = lines.length - 1;
  for (const line of lines) {
    chars += line.length;
    bytes += Buffer.byteLength(line, "utf8");
  }
  return { chars, bytes };
}

/**
 * Keystone-protected Shannon-entropy line pruner.
 *
 * Only activates when `lines.length >= 16` and `lines.join("\n").length > targetMaxChars`.
 * Guarantees:
 * - First 3 lines, last 2 lines, declarations/signatures, control-flow/exits,
 *   TODO/FIXME/INVARIANT markers, and adjacent blank/structural-brace lines are never dropped.
 * - Only contiguous runs of >= 3 elided lines are collapsed into `  … N low-signal lines elided …`.
 * - Strictly shorter than original in both UTF-16 chars and UTF-8 bytes; otherwise no-op.
 */
export function pruneLowSignalLines(
  lines: string[],
  targetMaxChars: number,
): { lines: string[]; pruned: boolean } {
  const n = lines.length;
  if (n < MIN_PRUNE_LINES || !Number.isFinite(targetMaxChars) || targetMaxChars <= 0) {
    return { lines, pruned: false };
  }

  const original = computeJoinedLengths(lines);
  if (original.chars <= targetMaxChars) {
    return { lines, pruned: false };
  }

  const lineBytes = lines.map((l) => Buffer.byteLength(l, "utf8"));

  // Detect formatted `read_slices` numbered lines so keystone/entropy scoring
  // inspects the actual source content while emitted lines stay verbatim.
  let numberedCount = 0;
  let nonEmptyCount = 0;
  for (const l of lines) {
    if (l.trim().length > 0) {
      nonEmptyCount++;
      if (LINE_NUMBER_PREFIX_RE.test(l)) numberedCount++;
    }
  }
  const hasLineNumbers = nonEmptyCount > 0 && numberedCount * 5 >= nonEmptyCount * 4;
  const codeLines = hasLineNumbers
    ? lines.map((l) => l.replace(LINE_NUMBER_PREFIX_RE, ""))
    : lines;

  // Pass 1: primary keystones (first 3, last 2, signatures, control flow, annotations)
  const primary = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (i < 3 || i >= n - 2 || isPrimaryKeystone(codeLines[i]!)) {
      primary[i] = 1;
    }
  }

  // Pass 2: protect blank/structural brace lines immediately adjacent to primary keystones
  const keep = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (primary[i] === 1) {
      keep[i] = 1;
    } else if (
      isBlankOrStructuralBrace(codeLines[i]!) &&
      ((i > 0 && primary[i - 1] === 1) || (i + 1 < n && primary[i + 1] === 1))
    ) {
      keep[i] = 1;
    }
  }

  // Pass 3: restore any unkept run < 3 lines or shorter than its own elision marker
  // so every remaining unkept run is a valid >= 3 collapsible run.
  let idx = 0;
  while (idx < n) {
    if (keep[idx] === 1) {
      idx++;
      continue;
    }
    const start = idx;
    while (idx < n && keep[idx] === 0) idx++;
    const runLen = idx - start;
    if (runLen < MIN_ELIDE_RUN) {
      for (let k = start; k < idx; k++) keep[k] = 1;
      continue;
    }
    let runChars = runLen - 1;
    let runBytes = runLen - 1;
    for (let k = start; k < idx; k++) {
      runChars += lines[k]!.length;
      runBytes += lineBytes[k]!;
    }
    const marker = formatElidedMarker(runLen);
    if (marker.length >= runChars || Buffer.byteLength(marker, "utf8") >= runBytes) {
      for (let k = start; k < idx; k++) keep[k] = 1;
    }
  }

  // Compute exact starting char length of the keystone-only view
  let usedChars = 0;
  let hasAnyOutputLine = false;
  const addRenderedLine = (len: number): void => {
    if (hasAnyOutputLine) usedChars += 1;
    usedChars += len;
    hasAnyOutputLine = true;
  };
  const candidates: Array<{ index: number; score: number }> = [];
  let scan = 0;
  while (scan < n) {
    if (keep[scan] === 1) {
      addRenderedLine(lines[scan]!.length);
      scan++;
    } else {
      const start = scan;
      while (scan < n && keep[scan] === 0) {
        candidates.push({
          index: scan,
          score: scoreLineEntropy(codeLines[scan]!),
        });
        scan++;
      }
      addRenderedLine(formatElidedMarker(scan - start).length);
    }
  }

  if (candidates.length === 0) {
    return { lines, pruned: false };
  }

  // Sort non-keystone candidates by highest Shannon entropy score first, ties by line order
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);

  const maxMarkerLineChars = formatElidedMarker(n).length + 1;

  // Greedily admit highest-scoring optional lines while maintaining the invariant
  // that every remaining unkept run has length >= 3 (O(1) 6-neighbor check).
  for (const cand of candidates) {
    const i = cand.index;
    if (keep[i] === 1) continue;

    let leftDist = 0;
    while (leftDist < MIN_ELIDE_RUN && i - 1 - leftDist >= 0 && keep[i - 1 - leftDist] === 0) {
      leftDist++;
    }
    let rightDist = 0;
    while (rightDist < MIN_ELIDE_RUN && i + 1 + rightDist < n && keep[i + 1 + rightDist] === 0) {
      rightDist++;
    }

    const leftStaysRun = leftDist >= MIN_ELIDE_RUN;
    const rightStaysRun = rightDist >= MIN_ELIDE_RUN;
    const fromIdx = leftStaysRun ? i : i - leftDist;
    const toIdx = rightStaysRun ? i : i + rightDist;

    let addedLinesChars = 0;
    for (let k = fromIdx; k <= toIdx; k++) {
      addedLinesChars += lines[k]!.length + 1;
    }

    let delta: number;
    if (leftStaysRun && rightStaysRun) {
      delta = addedLinesChars + maxMarkerLineChars;
    } else if (!leftStaysRun && !rightStaysRun) {
      const oldRunLen = leftDist + 1 + rightDist;
      delta = addedLinesChars - (formatElidedMarker(oldRunLen).length + 1);
    } else {
      delta = addedLinesChars;
    }

    if (usedChars + delta <= targetMaxChars) {
      for (let k = fromIdx; k <= toIdx; k++) {
        keep[k] = 1;
      }
      usedChars += delta;
    }
  }

  // Reconstruct emitted lines, verifying each collapsed run strictly shrinks chars & bytes
  const out: string[] = [];
  let didElide = false;
  let pos = 0;
  while (pos < n) {
    if (keep[pos] === 1) {
      out.push(lines[pos]!);
      pos++;
      continue;
    }
    const start = pos;
    while (pos < n && keep[pos] === 0) pos++;
    const runLen = pos - start;
    if (runLen >= MIN_ELIDE_RUN) {
      const marker = formatElidedMarker(runLen);
      const markerBytes = Buffer.byteLength(marker, "utf8");
      let runChars = runLen - 1;
      let runBytes = runLen - 1;
      for (let k = start; k < pos; k++) {
        runChars += lines[k]!.length;
        runBytes += lineBytes[k]!;
      }
      if (marker.length < runChars && markerBytes < runBytes) {
        out.push(marker);
        didElide = true;
        continue;
      }
    }
    for (let k = start; k < pos; k++) {
      out.push(lines[k]!);
    }
  }

  if (!didElide) {
    return { lines, pruned: false };
  }

  const emitted = computeJoinedLengths(out);
  if (emitted.chars < original.chars && emitted.bytes < original.bytes) {
    return { lines: out, pruned: true };
  }

  return { lines, pruned: false };
}

interface PathOccurrence {
  sectionIdx: number;
  start: number;
  token: string;
  prefixes: string[];
  assignedAlias: number; // 0 = unassigned, 1..6 = alias index
}

function isDisallowedPrevChar(ch: string): boolean {
  return (
    ch === "/" ||
    ch === "\\" ||
    ch === "@" ||
    ch === ":" ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_"
  );
}

function extractDirPrefixes(token: string): string[] {
  const prefixes: string[] = [];
  let slashCount = 0;
  for (let i = 0; i < token.length; i++) {
    if (token.charCodeAt(i) === 47) {
      // '/'
      slashCount++;
      const end = i + 1;
      if (slashCount >= MIN_PREFIX_SLASHES && end >= MIN_PREFIX_LEN) {
        prefixes.push(token.slice(0, end));
      }
    }
  }
  return prefixes;
}

/**
 * Multi-section path prefix interning: detects repeating multi-segment relative
 * directory prefixes across sections, builds `[paths: @1=dir/a/b/ ...]\n`, and
 * rewrites occurrences to `@N/...` ONLY if net UTF-8 byte savings >= minSavingsRatio
 * and strictly smaller than input bytes.
 */
export function internRepeatedPathsSections(
  sections: string[],
  separator: string,
  minSavingsRatio = 0.15,
): { header: string; sections: string[]; interned: boolean } {
  if (sections.length === 0) {
    return { header: "", sections, interned: false };
  }
  if (sections[0]!.startsWith("[paths: ")) {
    return { header: "", sections, interned: false };
  }

  const threshold = Number.isFinite(minSavingsRatio)
    ? Math.max(0, minSavingsRatio)
    : 0.15;

  const occurrences: PathOccurrence[] = [];
  for (let sIdx = 0; sIdx < sections.length; sIdx++) {
    const text = sections[sIdx]!;
    if (!text.includes("/")) continue;
    PATH_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PATH_TOKEN_RE.exec(text)) !== null) {
      const token = match[1];
      if (!token) continue; // skipped URL, @N/ token, drive path, or absolute path
      const start = match.index;
      if (start > 0 && isDisallowedPrevChar(text[start - 1]!)) {
        continue;
      }
      const prefixes = extractDirPrefixes(token);
      if (prefixes.length > 0) {
        occurrences.push({
          sectionIdx: sIdx,
          start,
          token,
          prefixes,
          assignedAlias: 0,
        });
      }
    }
  }

  if (occurrences.length < MIN_PREFIX_OCCURRENCES) {
    return { header: "", sections, interned: false };
  }

  const selectedPrefixes: string[] = [];

  for (let aliasNum = 1; aliasNum <= MAX_PATH_ALIASES; aliasNum++) {
    const counts = new Map<string, number>();
    for (const occ of occurrences) {
      if (occ.assignedAlias !== 0) continue;
      for (const prefix of occ.prefixes) {
        counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
      }
    }

    let bestPrefix = "";
    let bestNetSavings = 0;
    let bestBytes = 0;

    // Legend delta for adding this alias:
    // alias 1: "[paths: @1=" + prefix + "]\n" -> 13 + pBytes
    // alias k>=2: " @k=" + prefix -> 4 + pBytes
    const legendOverhead = aliasNum === 1 ? 13 : 4;
    const replacementBytes = 3; // "@1/" .. "@6/"

    for (const [prefix, count] of counts) {
      if (count < MIN_PREFIX_OCCURRENCES) continue;
      let overlaps = false;
      for (const existing of selectedPrefixes) {
        if (existing.startsWith(prefix) || prefix.startsWith(existing)) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;

      const pBytes = Buffer.byteLength(prefix, "utf8");
      const netSavings = count * (pBytes - replacementBytes) - (legendOverhead + pBytes);
      if (netSavings <= 0) continue;

      if (
        netSavings > bestNetSavings ||
        (netSavings === bestNetSavings && pBytes > bestBytes) ||
        (netSavings === bestNetSavings && pBytes === bestBytes && prefix < bestPrefix)
      ) {
        bestPrefix = prefix;
        bestNetSavings = netSavings;
        bestBytes = pBytes;
      }
    }

    if (!bestPrefix) break;
    selectedPrefixes.push(bestPrefix);
    for (const occ of occurrences) {
      if (occ.assignedAlias === 0 && occ.token.startsWith(bestPrefix)) {
        occ.assignedAlias = aliasNum;
      }
    }
  }

  if (selectedPrefixes.length === 0) {
    return { header: "", sections, interned: false };
  }

  const legendEntries = selectedPrefixes.map((p, i) => `@${i + 1}=${p}`).join(" ");
  const header = `[paths: ${legendEntries}]\n`;

  // Group assigned occurrences by section and rewrite in a single linear pass per section
  const bySection = new Map<number, PathOccurrence[]>();
  for (const occ of occurrences) {
    if (occ.assignedAlias === 0) continue;
    let list = bySection.get(occ.sectionIdx);
    if (!list) {
      list = [];
      bySection.set(occ.sectionIdx, list);
    }
    list.push(occ);
  }

  const outSections = sections.map((orig, sIdx) => {
    const list = bySection.get(sIdx);
    if (!list || list.length === 0) return orig;
    let rebuilt = "";
    let cursor = 0;
    for (const occ of list) {
      const prefix = selectedPrefixes[occ.assignedAlias - 1]!;
      rebuilt += orig.slice(cursor, occ.start);
      rebuilt += `@${occ.assignedAlias}/`;
      cursor = occ.start + prefix.length;
    }
    rebuilt += orig.slice(cursor);
    return rebuilt;
  });

  const sepBytes =
    sections.length > 1 ? Buffer.byteLength(separator, "utf8") * (sections.length - 1) : 0;
  let inputBytes = sepBytes;
  for (const s of sections) inputBytes += Buffer.byteLength(s, "utf8");
  let outputBytes = Buffer.byteLength(header, "utf8") + sepBytes;
  for (const s of outSections) outputBytes += Buffer.byteLength(s, "utf8");

  if (outputBytes >= inputBytes) {
    return { header: "", sections, interned: false };
  }

  const savingsRatio = inputBytes > 0 ? (inputBytes - outputBytes) / inputBytes : 0;
  if (savingsRatio < threshold) {
    return { header: "", sections, interned: false };
  }

  return { header, sections: outSections, interned: true };
}

/**
 * Budget-gated path prefix interner for single-string outputs.
 *
 * Replaces repeating relative directory prefixes (len >= 14, >= 2 `/` segments,
 * >= 3 occurrences, excluding URLs and already-interned `@N/` tokens) with
 * `@1/`..`@6/` and prepends `[paths: @1=dir/a/b/ ...]\n` ONLY if net UTF-8 byte
 * savings >= minSavingsRatio (default 15%) AND outputBytes < inputBytes.
 */
export function internRepeatedPaths(
  text: string,
  minSavingsRatio = 0.15,
): { text: string; interned: boolean } {
  const res = internRepeatedPathsSections([text], "", minSavingsRatio);
  if (!res.interned) {
    return { text, interned: false };
  }
  return { text: `${res.header}${res.sections[0]!}`, interned: true };
}
