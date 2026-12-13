/**
 * Zero-dependency structural compression for oversized command outputs:
 *  1. JSON array outlier/extreme digest (dominant-key schema + rare rows / min-max)
 *  2. Drain-style log template clustering (collapses repeated noisy templates,
 *     surfaces rare/anomalous lines in reading order with line numbers).
 *
 * Strictly O(N) linear work with hard input caps so it never stalls the event loop
 * or triggers regex backtracking. Returns `null` whenever compression does not
 * meaningfully beat standard head/tail truncation.
 */

const MAX_JSON_INPUT_CHARS = 512 * 1024;
const MAX_JSON_ITEMS = 5_000;
const MIN_JSON_ITEMS = 20;
const MAX_JSON_KEYS = 40;
const MAX_JSON_OUTLIERS = 6;

const MIN_LOG_LINES = 30;
const MIN_REPEATED_LOG_LINES = 20;
const MAX_LOG_LINES_ANALYZED = 4_000;
const MAX_DRAIN_CLUSTERS = 64;
const MAX_SAMPLE_TEMPLATES = 4;
const MAX_SINGLE_LINE_CHARS = 220;

// Linear token normalizers (no nested quantifiers / catastrophic backtracking)
const ISO_TS_RE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const TIME_ONLY_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?\b/g;
const UUID_RE = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const HEX_RE = /\b0x[0-9a-fA-F]{2,}\b/g;
const IPV4_RE = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d{1,5})?\b/g;
const NUM_UNIT_RE = /\b\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h|B|KB|KiB|MB|MiB|GB|GiB|%)?\b/g;

const DIFF_HEADER_RE = /^(?:diff --git |@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m;
const ANOMALY_LINE_RE =
  /\b(?:error|err|fatal|panic|exception|traceback|fail|failed|failure|warn|warning|timeout|timed out|refused|denied|oom|killed|crash|segfault|unhandled)\b/i;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function truncateLineInline(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  if (maxChars <= 3) return line.slice(0, Math.max(0, maxChars));
  let end = maxChars - 3;
  const code = line.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${line.slice(0, Math.max(0, end))}...`;
}

function fitsLimits(text: string, maxChars: number, maxBytes: number): boolean {
  return text.length <= maxChars && Buffer.byteLength(text, "utf8") <= maxBytes;
}

function formatScalarKey(val: unknown): string | null {
  if (val === null) return "null";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "string") {
    if (val.length > 64) return null;
    return JSON.stringify(val);
  }
  return null;
}

function tryJsonArrayDigest(
  rawText: string,
  maxChars: number,
  maxBytes: number,
): string | null {
  const trimmed = rawText.trim();
  if (
    trimmed.length > MAX_JSON_INPUT_CHARS ||
    !trimmed.startsWith("[") ||
    !trimmed.endsWith("]")
  ) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!Array.isArray(parsed) || parsed.length < MIN_JSON_ITEMS || parsed.length > MAX_JSON_ITEMS) {
    return null;
  }

  const total = parsed.length;
  const objects: Array<{ idx: number; obj: Record<string, unknown> }> = [];
  const keySet = new Set<string>();
  for (let i = 0; i < total; i++) {
    const item = parsed[i];
    if (!isPlainRecord(item)) continue;
    objects.push({ idx: i, obj: item });
    if (keySet.size < MAX_JSON_KEYS) {
      for (const k of Object.keys(item)) {
        keySet.add(k);
        if (keySet.size >= MAX_JSON_KEYS) break;
      }
    }
  }

  if (objects.length < Math.ceil(total * 0.9) || keySet.size === 0) {
    return null;
  }

  const keys = [...keySet];
  const dominantDescriptions: string[] = [];
  const outlierIndices = new Set<number>();

  // 1. Skewed categorical keys (>= 90% single dominant value, 1..3 rare rows)
  for (const key of keys) {
    const counts = new Map<string, number[]>();
    let scalarCount = 0;
    for (const { idx, obj } of objects) {
      const sk = formatScalarKey(obj[key]);
      if (sk === null) continue;
      scalarCount++;
      let arr = counts.get(sk);
      if (!arr) {
        arr = [];
        counts.set(sk, arr);
      }
      arr.push(idx);
    }
    if (scalarCount < Math.ceil(objects.length * 0.9) || counts.size < 2) continue;

    let topVal = "";
    let topList: number[] = [];
    for (const [val, idxs] of counts) {
      if (idxs.length > topList.length) {
        topVal = val;
        topList = idxs;
      }
    }
    const nonTopCount = scalarCount - topList.length;
    if (topList.length / scalarCount >= 0.9 && nonTopCount >= 1 && nonTopCount <= 3) {
      dominantDescriptions.push(`${key}=${topVal} (${topList.length}/${scalarCount})`);
      for (const [val, idxs] of counts) {
        if (val === topVal) continue;
        for (const i of idxs) outlierIndices.add(i);
      }
    }
  }

  // 2. Numeric extremes (if no categorical outliers found, surface top 2 numeric min/max keys)
  const extremeDescriptions: string[] = [];
  if (outlierIndices.size === 0) {
    for (const key of keys) {
      let minVal = Infinity;
      let maxVal = -Infinity;
      let minIdx = -1;
      let maxIdx = -1;
      let numCount = 0;
      for (const { idx, obj } of objects) {
        const v = obj[key];
        if (typeof v !== "number" || !Number.isFinite(v)) continue;
        numCount++;
        if (v < minVal) {
          minVal = v;
          minIdx = idx;
        }
        if (v > maxVal) {
          maxVal = v;
          maxIdx = idx;
        }
      }
      if (numCount < Math.ceil(objects.length * 0.9) || minVal === maxVal) continue;
      // Skip monotonic index-like counters (0..N-1 or 1..N)
      if (minIdx === 0 && maxIdx === objects.length - 1 && maxVal - minVal === numCount - 1) {
        continue;
      }
      extremeDescriptions.push(`${key}=[${minVal}..${maxVal}]`);
      if (minIdx >= 0) outlierIndices.add(minIdx);
      if (maxIdx >= 0) outlierIndices.add(maxIdx);
      if (extremeDescriptions.length >= 2) break;
    }
  }

  if (outlierIndices.size === 0) {
    return null;
  }

  const sortedOutliers = [...outlierIndices].sort((a, b) => a - b);
  const keysPreview =
    keys.length <= 10 ? keys.join(", ") : `${keys.slice(0, 10).join(", ")}, +${keys.length - 10}`;
  const notes = [
    dominantDescriptions.length > 0 ? `dominant: ${dominantDescriptions.slice(0, 3).join("; ")}` : "",
    extremeDescriptions.length > 0 ? `ranges: ${extremeDescriptions.join("; ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");

  const header = `[json-digest: ${total} items; keys: ${keysPreview}${notes ? `; ${notes}` : ""}; ${sortedOutliers.length} notable:]`;
  if (!fitsLimits(header, maxChars, maxBytes)) return null;

  const outLines: string[] = [header];
  let emitted = 0;
  for (const idx of sortedOutliers) {
    if (emitted >= MAX_JSON_OUTLIERS) break;
    const rawRow = JSON.stringify(parsed[idx]);
    const rowLine = `#${idx}: ${truncateLineInline(rawRow, MAX_SINGLE_LINE_CHARS)}`;
    const candidate = `${outLines.join("\n")}\n${rowLine}`;
    if (!fitsLimits(candidate, maxChars, maxBytes)) break;
    outLines.push(rowLine);
    emitted++;
  }

  if (emitted === 0) return null;
  const remaining = sortedOutliers.length - emitted;
  if (remaining > 0) {
    const more = `... (+${remaining} more notable items)`;
    const withMore = `${outLines.join("\n")}\n${more}`;
    if (fitsLimits(withMore, maxChars, maxBytes)) {
      outLines.push(more);
    }
  }

  const result = outLines.join("\n");
  return result.length < rawText.length ? result : null;
}

function maskLogLine(line: string): string {
  return line
    .trim()
    .replace(ISO_TS_RE, "<TS>")
    .replace(TIME_ONLY_RE, "<TIME>")
    .replace(UUID_RE, "<UUID>")
    .replace(HEX_RE, "<HEX>")
    .replace(IPV4_RE, "<IP>")
    .replace(NUM_UNIT_RE, "<*>")
    .replace(/\s+/g, " ");
}

interface LogCluster {
  template: string;
  count: number;
  firstLineNum: number;
  firstRaw: string;
}

function tryLogDrainDigest(
  rawText: string,
  maxChars: number,
  maxBytes: number,
): string | null {
  if (DIFF_HEADER_RE.test(rawText)) return null;

  const allLines = rawText.split("\n");
  if (allLines.length < MIN_LOG_LINES) return null;

  // Bounded O(N) sample when logs are huge: first 2000 + last 2000 lines
  let sampled: Array<{ lineNum: number; text: string }>;
  let skippedMiddle = 0;
  if (allLines.length <= MAX_LOG_LINES_ANALYZED) {
    sampled = allLines.map((text, idx) => ({ lineNum: idx + 1, text }));
  } else {
    const half = Math.floor(MAX_LOG_LINES_ANALYZED / 2);
    skippedMiddle = allLines.length - half * 2;
    sampled = [
      ...allLines.slice(0, half).map((text, idx) => ({ lineNum: idx + 1, text })),
      ...allLines
        .slice(allLines.length - half)
        .map((text, idx) => ({ lineNum: allLines.length - half + idx + 1, text })),
    ];
  }

  const clusters = new Map<string, LogCluster>();
  const lineTemplates: Array<{ lineNum: number; text: string; template: string }> = [];
  let nonEmptyCount = 0;
  let overflowedClusters = false;

  for (const item of sampled) {
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    nonEmptyCount++;
    const tmpl = maskLogLine(trimmed);
    lineTemplates.push({ lineNum: item.lineNum, text: item.text, template: tmpl });
    const existing = clusters.get(tmpl);
    if (existing) {
      existing.count++;
    } else if (clusters.size < MAX_DRAIN_CLUSTERS) {
      clusters.set(tmpl, {
        template: tmpl,
        count: 1,
        firstLineNum: item.lineNum,
        firstRaw: trimmed,
      });
    } else {
      overflowedClusters = true;
    }
  }

  if (nonEmptyCount < MIN_LOG_LINES) return null;

  const repeated: LogCluster[] = [];
  let repeatedLineTotal = 0;
  for (const c of clusters.values()) {
    if (c.count >= 4) {
      repeated.push(c);
      repeatedLineTotal += c.count;
    }
  }

  // Require real repetition: at least 20 repeated lines absorbing >= 50% of non-empty lines
  if (
    repeated.length === 0 ||
    repeatedLineTotal < MIN_REPEATED_LOG_LINES ||
    repeatedLineTotal < Math.ceil(nonEmptyCount * 0.5)
  ) {
    return null;
  }

  repeated.sort((a, b) => b.count - a.count || a.firstLineNum - b.firstLineNum);

  // Collect rare lines (cluster count <= 2, or unclustered outliers when cluster map hit cap)
  const rareLines: Array<{ lineNum: number; text: string; priority: number }> = [];
  for (const entry of lineTemplates) {
    const cluster = clusters.get(entry.template);
    if (!cluster || cluster.count <= 2) {
      const priority = ANOMALY_LINE_RE.test(entry.text) ? 2 : 1;
      rareLines.push({ lineNum: entry.lineNum, text: entry.text.trim(), priority });
    }
  }

  // If high-cardinality noise overflowed clusters and left tons of rare lines, skip digest
  if (overflowedClusters && rareLines.length > nonEmptyCount * 0.4) {
    return null;
  }

  const header = `[log-digest: ${allLines.length} lines${skippedMiddle > 0 ? ` (sampled ${sampled.length})` : ""} -> ${repeated.length} repeated template${repeated.length === 1 ? "" : "s"} (${repeatedLineTotal} lines), ${rareLines.length} rare]`;
  if (!fitsLimits(header, maxChars, maxBytes)) return null;

  const out: string[] = [header];
  const topTemplates = repeated.slice(0, MAX_SAMPLE_TEMPLATES);
  for (const c of topTemplates) {
    const line = `  (x${c.count}) ${truncateLineInline(c.template, MAX_SINGLE_LINE_CHARS)}`;
    if (!fitsLimits(`${out.join("\n")}\n${line}`, maxChars, maxBytes)) break;
    out.push(line);
  }
  if (repeated.length > topTemplates.length) {
    const moreTmpl = `  ... (+${repeated.length - topTemplates.length} more repeated templates)`;
    if (fitsLimits(`${out.join("\n")}\n${moreTmpl}`, maxChars, maxBytes)) {
      out.push(moreTmpl);
    }
  }

  if (rareLines.length > 0) {
    const rareHeader = "Rare / anomalous lines:";
    if (fitsLimits(`${out.join("\n")}\n${rareHeader}`, maxChars, maxBytes)) {
      out.push(rareHeader);
      // Prioritize anomaly lines if many rare lines exist, then emit selected in original line order
      const sortedByPriority = [...rareLines].sort(
        (a, b) => b.priority - a.priority || a.lineNum - b.lineNum,
      );
      const selected: Array<{ lineNum: number; text: string }> = [];
      let usedText = out.join("\n");
      const reserveMore = "\n... (+999 more rare lines)";
      for (const r of sortedByPriority) {
        const formatted = `  L${r.lineNum}: ${truncateLineInline(r.text, MAX_SINGLE_LINE_CHARS)}`;
        const candidate = `${usedText}\n${formatted}`;
        const needReserve = selected.length + 1 < rareLines.length;
        if (
          !fitsLimits(
            needReserve ? `${candidate}${reserveMore}` : candidate,
            maxChars,
            maxBytes,
          )
        ) {
          continue;
        }
        selected.push({ lineNum: r.lineNum, text: formatted });
        usedText = candidate;
      }
      selected.sort((a, b) => a.lineNum - b.lineNum);
      for (const s of selected) {
        out.push(s.text);
      }
      const omittedRare = rareLines.length - selected.length;
      if (omittedRare > 0) {
        const moreRare = `... (+${omittedRare} more rare lines)`;
        if (fitsLimits(`${out.join("\n")}\n${moreRare}`, maxChars, maxBytes)) {
          out.push(moreRare);
        }
      }
    }
  }

  const lastNonEmpty = lineTemplates[lineTemplates.length - 1];
  const lastInRare =
    lastNonEmpty !== undefined &&
    rareLines.some((r) => r.lineNum === lastNonEmpty.lineNum);
  if (lastNonEmpty && !lastInRare) {
    const tailLine = `Last line (L${lastNonEmpty.lineNum}): ${truncateLineInline(lastNonEmpty.text.trim(), MAX_SINGLE_LINE_CHARS)}`;
    if (fitsLimits(`${out.join("\n")}\n${tailLine}`, maxChars, maxBytes)) {
      out.push(tailLine);
    }
  }

  const result = out.join("\n");
  // Require meaningful compression so short/unique outputs keep original formatting
  if (result.length >= Math.floor(rawText.length * 0.75)) {
    return null;
  }
  return result;
}

/**
 * Attempts a zero-dependency structural digest (JSON outlier summary or Drain-style
 * log clustering) when `rawText` exceeds the inline char/byte budget.
 * Returns `null` if the input fits already or has no dominant structure to compress.
 */
export function tryBuildShapeDigest(
  rawText: string,
  maxChars: number,
  maxBytes = maxChars * 4,
): string | null {
  if (!rawText || !Number.isFinite(maxChars) || maxChars < 240) return null;
  const charCap = Math.trunc(maxChars);
  const byteCap =
    Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : charCap * 4;
  if (fitsLimits(rawText, charCap, byteCap)) return null;

  const jsonDigest = tryJsonArrayDigest(rawText, charCap, byteCap);
  if (jsonDigest !== null) return jsonDigest;

  return tryLogDrainDigest(rawText, charCap, byteCap);
}
