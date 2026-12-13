import { stripZeroErrorClauses } from "./failure-anchors.js";

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const PROFILES: ReadonlyArray<readonly [number, number, number, number, number, boolean]> = [
  [3, 2, 8, 160, 16, true],
  [2, 2, 6, 100, 12, true],
  [2, 1, 5, 72, 10, true],
  [1, 1, 4, 56, 8, true],
  [1, 1, 3, 40, 6, true],
  [1, 1, 2, 32, 5, false],
  [1, 1, 1, 24, 4, false],
  [0, 0, 1, 20, 3, false],
  [0, 0, 0, 16, 2, false],
];

const STATUS_RE = /^(?:status|status_?code|http_?status)$/i;
const HEALTH_RE = /^(?:ok|success|passed|healthy)$/i;
const LEVEL_RE = /^(?:level|severity|log_?level)$/i;
const ERR_RE = /^(?:error|err|exception)$/i;
const HOT_RE = /^(?:status|status_?code|http_?status|ok|success|passed|healthy|level|severity|log_?level|error|err|exception|message|msg|code|id)$/i;
const BAD_LV_RE = /^(?:error|err|fatal|panic|critical)$/i;
const BENIGN_RE = /^(?:none|null|ok|0|false|-|n\/a)$/i;

export type JsonCrushResult =
  | { crushed: true; text: string; kind: "json" | "jsonl"; totalItems: number; anomalyCount: number }
  | { crushed: false };

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isBenignErr(val: string): boolean {
  const t = val.trim();
  return !t || BENIGN_RE.test(t) || stripZeroErrorClauses(t).replace(/[\s.,;:!?-]+/g, "").length === 0;
}

function inferSchema(items: unknown[]): { schema: Record<string, string>; mostlyNonNull: Set<string> } {
  const stats = new Map<string, { types: Set<string>; nonNull: number; nulls: number }>();
  let objCount = 0;
  for (const item of items) {
    if (!isObj(item)) continue;
    objCount++;
    for (const [k, v] of Object.entries(item)) {
      let s = stats.get(k);
      if (!s) {
        s = { types: new Set(), nonNull: 0, nulls: 0 };
        stats.set(k, s);
      }
      if (v === null) s.nulls++;
      else {
        s.nonNull++;
        s.types.add(Array.isArray(v) ? "array" : typeof v);
      }
    }
  }
  const schema: Record<string, string> = {};
  const mostlyNonNull = new Set<string>();
  let n = 0;
  for (const [k, s] of stats) {
    if (objCount >= 5 && s.nulls > 0 && s.nonNull / objCount >= 0.8 && s.nulls / objCount <= 0.15) {
      mostlyNonNull.add(k);
    }
    if (n < 24) {
      const parts = [...s.types].sort();
      if (s.nulls > 0) parts.push(`null(${s.nulls})`);
      schema[k] = parts.join("|") || "unknown";
      n++;
    }
  }
  return { schema, mostlyNonNull };
}

function scoreAnomaly(item: unknown, mostlyNonNull: Set<string>): { score: number; reason: string } {
  let score = 0;
  const reasons: string[] = [];
  const add = (pts: number, tag: string): void => {
    score += pts;
    if (reasons.length < 4 && !reasons.includes(tag)) reasons.push(tag);
  };
  const visit = (node: unknown, prefix: string, depth: number): void => {
    if (depth > 3 || !isObj(node)) return;
    for (const [k, v] of Object.entries(node)) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (depth === 0 && v === null && mostlyNonNull.has(k)) {
        add(5, `null:${k}`);
        continue;
      }
      if (STATUS_RE.test(k) && typeof v === "number" && v >= 400) add(10, `${p}=${v}`);
      else if (HEALTH_RE.test(k) && v === false) add(10, `${p}=false`);
      else if (LEVEL_RE.test(k) && typeof v === "string" && BAD_LV_RE.test(v.trim())) {
        add(9, `${p}=${v.trim().toLowerCase()}`);
      } else if (ERR_RE.test(k) && v !== null && v !== undefined && v !== false && v !== 0) {
        if (typeof v === "string") {
          if (!isBenignErr(v)) add(10, p);
        } else if (Array.isArray(v)) {
          if (v.length > 0) add(10, `${p}[${v.length}]`);
        } else if (!isObj(v) || Object.keys(v).length > 0) {
          add(10, isObj(v) ? p : `${p}=${String(v)}`);
        }
      }
      if (depth < 3 && isObj(v)) visit(v, p, depth + 1);
    }
  };
  visit(item, "", 0);
  return { score, reason: reasons.join(", ") };
}

function compactVal(v: unknown, strLen: number, maxKeys: number, depth: number): unknown {
  if (typeof v === "string") {
    if (v.length <= strLen) return v;
    if (strLen <= 3) return v.slice(0, strLen);
    let end = strLen - 3;
    if (v.charCodeAt(end - 1) >= 0xd800 && v.charCodeAt(end - 1) <= 0xdbff) end--;
    return `${v.slice(0, end)}...`;
  }
  if (v === null || typeof v !== "object") return v;
  if (depth >= 3) return Array.isArray(v) ? `[Array(${v.length})]` : "{...}";
  if (Array.isArray(v)) {
    const out = v.slice(0, 3).map((x) => compactVal(x, strLen, maxKeys, depth + 1));
    if (v.length > 3) out.push(`...(+${v.length - 3})`);
    return out;
  }
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > maxKeys) {
    entries.sort(([a], [b]) => (HOT_RE.test(a) ? 0 : 1) - (HOT_RE.test(b) ? 0 : 1));
  }
  const out: Record<string, unknown> = {};
  for (let i = 0; i < Math.min(entries.length, maxKeys); i++) {
    out[entries[i]![0]] = compactVal(entries[i]![1], strLen, maxKeys, depth + 1);
  }
  return out;
}

function crushItems(
  items: unknown[],
  kind: "json" | "jsonl",
  maxBytes: number,
  field?: string,
  idxMap?: number[],
): JsonCrushResult {
  if (items.length === 0) return { crushed: false };
  const { schema, mostlyNonNull } = inferSchema(items);
  const scored: Array<{ index: number; score: number; reason: string; item: unknown }> = [];
  for (let i = 0; i < items.length; i++) {
    const r = scoreAnomaly(items[i], mostlyNonNull);
    if (r.score > 0) scored.push({ index: idxMap ? idxMap[i]! : i, score: r.score, reason: r.reason, item: items[i] });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);

  for (const [hN, tN, aN, strLen, maxKeys, useSchema] of PROFILES) {
    const hc = Math.min(hN, items.length);
    const tc = Math.min(tN, Math.max(0, items.length - hc));
    const shown = new Set<number>();
    const head = [];
    for (let i = 0; i < hc; i++) {
      shown.add(idxMap ? idxMap[i]! : i);
      head.push(compactVal(items[i], strLen, maxKeys, 0));
    }
    const tail = [];
    for (let i = items.length - tc; i < items.length; i++) {
      shown.add(idxMap ? idxMap[i]! : i);
      tail.push(compactVal(items[i], strLen, maxKeys, 0));
    }
    const anomalies = scored.slice(0, aN).map((a) => {
      shown.add(a.index);
      return { index: a.index, reason: a.reason, item: compactVal(a.item, strLen, maxKeys, 0) };
    });
    const text = JSON.stringify({
      _crushed: true,
      kind,
      ...(field ? { field } : {}),
      totalItems: items.length,
      ...(useSchema && Object.keys(schema).length > 0 ? { schema } : {}),
      head,
      anomalies,
      tail,
      omittedItems: Math.max(0, items.length - shown.size),
    });
    if (Buffer.byteLength(text, "utf8") <= maxBytes) {
      return { crushed: true, text, kind, totalItems: items.length, anomalyCount: scored.length };
    }
  }
  return { crushed: false };
}

export function tryCrushStructuredJson(rawText: string, maxBytes: number): JsonCrushResult {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return { crushed: false };
  const limit = Math.trunc(maxBytes);
  const rawBytes = Buffer.byteLength(rawText, "utf8");
  if (rawBytes <= limit || rawBytes > MAX_JSON_BYTES) return { crushed: false };

  const trimmed = rawText.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return { crushed: false };

  const last = trimmed[trimmed.length - 1];
  if ((trimmed[0] === "[" && last === "]") || (trimmed[0] === "{" && last === "}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return crushItems(parsed, "json", limit);
      if (isObj(parsed)) {
        let bestKey = "";
        let bestArr: unknown[] | null = null;
        for (const [k, v] of Object.entries(parsed)) {
          if (Array.isArray(v) && v.length >= 2 && (!bestArr || v.length > bestArr.length)) {
            bestKey = k;
            bestArr = v;
          }
        }
        if (bestArr) return crushItems(bestArr, "json", limit, bestKey);
        const entries = Object.entries(parsed).map(([key, value]) => ({ key, value }));
        if (entries.length >= 2) return crushItems(entries, "json", limit);
      }
      return { crushed: false };
    } catch {
      // Fall through to JSONL
    }
  }

  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 5) return { crushed: false };
  const records: unknown[] = [];
  const idxMap: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l[0] !== "{" || l[l.length - 1] !== "}") continue;
    try {
      const v: unknown = JSON.parse(l);
      if (isObj(v)) {
        records.push(v);
        idxMap.push(i);
      }
    } catch {
      // Non-JSON line counted against ratio
    }
  }
  return records.length / lines.length >= 0.9
    ? crushItems(records, "jsonl", limit, undefined, idxMap)
    : { crushed: false };
}
