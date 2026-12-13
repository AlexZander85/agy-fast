const ZERO_INDEXED_ENTITY_RE =
  /\b(?:worker|task|step|job|shard|rank|stage|attempt|node|process|test|check|thread|agent|container|pod|case|suite|phase|index|slot|cpu|gpu|core|port|channel|client|server|host|peer)(?:\s+#?|-)\s*$/i;

const ZERO_ERROR_SRC =
  "\\b(?:(?:0|no|zero)\\s+(?:errors?|warnings?|fail(?:ed|ures?|ing)?)(?:\\(s\\))?(?:\\s+found)?(?=$|[\\s,;.)\\]|])|errors?[- ]free(?=$|[\\s,;.)\\]|])|without\\s+(?:any\\s+)?errors?(?=$|[\\s,;.)\\]|])|exit\\s+(?:code|status)\\s*[:=]?\\s*0(?=$|[\\s,;.)\\]|])|(?:errors|error\\(s\\)|warnings|warning\\(s\\)|failures|failure\\(s\\)|failed|failing)\\s*(?:(?::|=)\\s*0(?=$|\\s*(?:$|[,;)\\]|]|\\.(?!\\d)|\\b(?:skipped|warnings?|errors?|failures?|total|ignored|pending)\\b))|\\(\\s*0\\s*\\)))";

export const ZERO_ERROR_CLAUSE_RE = new RegExp(ZERO_ERROR_SRC, "i");
const ZERO_ERROR_G = new RegExp(ZERO_ERROR_SRC, "gi");

const PASS_LINE_RE =
  /^\s*(?:[✓✔]\s+(?!built\b|done\b|\d+\s+modules?\s+transformed\b)\S|PASS\s+\S|---\s+PASS:\s+\S|ok\t\S|ok\s+\d+\s+-\s+\S|test\s+\S+\s+\.\.\.\s+ok\s*$)/;
const HIGH_ANCHOR_RE =
  /(?:\b(?:TypeError|SyntaxError|ReferenceError|RangeError|AssertionError|UnhandledPromiseRejection)\b|(?:^|[\s([:])(?:[A-Za-z_]*Error|Exception)\s*:|\bTraceback\b|\bpanic\s*:|\bFATAL\b|\berror\[E\d+\]|\berror\s+TS\d{4}\b|\bCaused by:|^E\s{2,}(?:assert\b|\w+Error\b))/;
const STD_ANCHOR_RE =
  /(?:(?:^|\s)FAIL\s+\S|\bFAILED\b|\b[1-9]\d*\s+failed\b|\bexit\s+(?:code|status)\s*[:=]?\s*[1-9]\d*\b|\bexited\s+with\s+(?:code|status)\s+[1-9]\d*\b|\bnon-zero\b|\bERR!|^\s*not ok\b|^={3,}\s*(?:FAILURES|ERRORS)\s*={3,}\s*$)/i;

export interface FailureAnchorResult {
  text: string;
  anchored: boolean;
  anchorCount: number;
}

export function stripZeroErrorClauses(line: string): string {
  return line.replace(ZERO_ERROR_G, (m, off: number, full: string) =>
    ZERO_INDEXED_ENTITY_RE.test(full.slice(Math.max(0, off - 24), off)) ? m : " ",
  );
}

function classifyAnchor(line: string): 0 | 1 | 2 {
  if (!line || PASS_LINE_RE.test(line)) return 0;
  const cleaned = stripZeroErrorClauses(line);
  return HIGH_ANCHOR_RE.test(cleaned) ? 2 : STD_ANCHOR_RE.test(cleaned) ? 1 : 0;
}

export function isErrorAnchorLine(line: string): boolean {
  return classifyAnchor(line) > 0;
}

function sliceUtf8(text: string, maxBytes: number, tail = false): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  if (tail) {
    let s = buf.length - maxBytes;
    while (s < buf.length && (buf[s]! & 0xc0) === 0x80) s++;
    return buf.subarray(s).toString("utf8");
  }
  let i = maxBytes - 1;
  while (i >= 0 && (buf[i]! & 0xc0) === 0x80) i--;
  if (i < 0) return "";
  const b = buf[i]!;
  const need = (b & 0x80) === 0 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : 4;
  return buf.subarray(0, maxBytes - i < need ? i : maxBytes).toString("utf8");
}

function foldMiddleBytes(text: string, maxBytes: number): string {
  const total = Buffer.byteLength(text, "utf8");
  if (total <= maxBytes) return text;
  if (maxBytes < 64) {
    return maxBytes <= 3 ? sliceUtf8(text, maxBytes) : `${sliceUtf8(text, maxBytes - 3)}...`;
  }
  const avail = maxBytes - Buffer.byteLength(`\n... [truncated: folded ${total} middle bytes] ...\n`, "utf8");
  if (avail < 20) return sliceUtf8(text, maxBytes);
  const head = sliceUtf8(text, Math.max(8, Math.floor(avail * 0.4)));
  const tail = sliceUtf8(text, Math.max(12, avail - Buffer.byteLength(head, "utf8")), true);
  const omitted = Math.max(1, total - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"));
  const out = `${head}\n... [truncated: folded ${omitted} middle bytes] ...\n${tail}`;
  return Buffer.byteLength(out, "utf8") <= maxBytes ? out : sliceUtf8(out, maxBytes);
}

function renderLines(lines: string[], indices: number[]): string {
  const out: string[] = [];
  if (indices[0]! > 0) out.push(`... [truncated: ${indices[0]!} lines omitted] ...`);
  let prev = -1;
  for (const idx of indices) {
    if (prev !== -1 && idx > prev + 1) out.push(`... [truncated: ${idx - prev - 1} lines omitted] ...`);
    out.push(lines[idx]!);
    prev = idx;
  }
  const last = indices[indices.length - 1]!;
  if (last < lines.length - 1) out.push(`... [truncated: ${lines.length - 1 - last} lines omitted] ...`);
  return out.join("\n");
}

export function compactFailureWithErrorAnchors(text: string, maxBytes: number): FailureAnchorResult {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return { text: "", anchored: false, anchorCount: 0 };
  const limit = Math.trunc(maxBytes);
  if (Buffer.byteLength(text, "utf8") <= limit) return { text, anchored: false, anchorCount: 0 };

  const lines = text.split("\n");
  const anchors: Array<{ idx: number; high: boolean }> = [];
  for (let i = 0; i < lines.length; i++) {
    const lv = classifyAnchor(lines[i]!);
    if (lv > 0) anchors.push({ idx: i, high: lv === 2 });
  }
  if (anchors.length === 0) return { text: foldMiddleBytes(text, limit), anchored: false, anchorCount: 0 };
  if (lines.length === 1 || limit < 120) {
    return { text: foldMiddleBytes(lines[anchors[0]!.idx]!, limit), anchored: true, anchorCount: anchors.length };
  }

  const prio = new Map<number, number>();
  const mark = (idx: number, s: number): void => {
    if (idx >= 0 && idx < lines.length && (prio.get(idx) ?? -1) < s) prio.set(idx, s);
  };
  const markWin = (c: number, core: number, near: number, after: number, before: number): void => {
    mark(c, core);
    for (let d = 1; d <= 3; d++) {
      mark(c + d, d === 1 ? near : after - (d - 2));
      mark(c - d, d === 1 ? near - 1 : before - (d - 2));
    }
  };

  for (let i = 0; i < Math.min(3, lines.length); i++) mark(i, 35 - i);
  for (let i = Math.max(0, lines.length - 5); i < lines.length; i++) mark(i, i >= lines.length - 2 ? 82 : 56);

  const first = anchors[0]!.idx;
  const last = anchors[anchors.length - 1]!.idx;
  markWin(first, 100, 91, 78, 72);
  markWin(last, 98, 89, 76, 70);

  let midPicked = 0;
  let prevMid = first;
  for (let k = 1; k < anchors.length - 1 && midPicked < 2; k++) {
    const a = anchors[k]!;
    if (!a.high || a.idx - prevMid <= 6 || last - a.idx <= 6) continue;
    markWin(a.idx, 68, 52, 46, 42);
    prevMid = a.idx;
    midPicked++;
  }

  const keep = new Set<number>(prio.keys());
  const renderNow = (): string => renderLines(lines, [...keep].sort((a, b) => a - b));
  let rendered = renderNow();
  while (Buffer.byteLength(rendered, "utf8") > limit && keep.size > 1) {
    let drop = -1;
    let minP = Infinity;
    for (const idx of keep) {
      const p = prio.get(idx) ?? 0;
      if (p < minP || (p === minP && idx < drop)) {
        minP = p;
        drop = idx;
      }
    }
    if (drop === -1) break;
    keep.delete(drop);
    rendered = renderNow();
  }
  if (Buffer.byteLength(rendered, "utf8") > limit) {
    rendered = foldMiddleBytes(lines[[...keep][0] ?? first]!, limit);
  }
  return { text: rendered, anchored: true, anchorCount: anchors.length };
}
