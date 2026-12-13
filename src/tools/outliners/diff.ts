import type { SymbolEntry } from "./types.js";

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s+(.*))?$/;
const BIN_RE = /^Binary files (.+) and (.+) differ$/;
const META_RE = /^(?:index |(?:old|new|new file|deleted file) mode |(?:dis)?similarity index |(?:copy|rename) (?:from|to) )/;

function cleanPath(raw: string): string {
  let s = raw.split("\t")[0]!.trim();
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') s = s.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return s === "/dev/null" ? s : s.replace(/^[ab]\//, "");
}

export function looksLikeUnifiedDiff(lines: string[]): boolean {
  for (let i = 0, lim = Math.min(lines.length, 60); i < lim; i++) {
    if (lines[i]!.startsWith("diff --git ")) return true;
    if (lines[i]!.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      for (let j = i + 2; j < Math.min(lines.length, i + 7); j++) if (HUNK_RE.test(lines[j]!)) return true;
    }
  }
  return false;
}

export function extractDiffSymbols(lines: string[]): SymbolEntry[] {
  const out: SymbolEntry[] = [];
  const len = lines.length > 1 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  type H = { name: string; ctx: string; s: number; e: number; a: number; d: number; ro: number; rn: number };
  type F = { a: string; b: string; s: number; e: number; add: number; del: number; bin: boolean; git: boolean; pm: boolean; h: H[] };
  let f: F | null = null;
  let h: H | null = null;

  const mkF = (a: string, b: string, s: number, e: number, git: boolean, pm: boolean, bin = false): F =>
    ({ a, b, s, e, add: 0, del: 0, bin, git, pm, h: [] });
  const upd = (t: F, a: string, b: string) => {
    if (a && a !== "/dev/null") t.a = a;
    if (b && b !== "/dev/null") t.b = b;
  };
  const pushH = (k: H, depth: number) => out.push({
    kind: "hunk", name: k.name, startLine: k.s, endLine: Math.max(k.s, k.e), depth,
    detail: `${k.ctx ? `${k.ctx} ` : ""}(+${k.a}/-${k.d})`,
  });
  const endH = () => {
    if (!h) return;
    if (f) { f.h.push(h); f.e = Math.max(f.e, h.e); } else pushH(h, 0);
    h = null;
  };
  const endF = () => {
    endH();
    if (!f) return;
    out.push({
      kind: "file", name: f.b && f.b !== "/dev/null" ? f.b : f.a || "(unknown)",
      startLine: f.s, endLine: Math.max(f.s, f.e), depth: 0,
      detail: f.bin ? "(binary)" : `(+${f.add}/-${f.del})`,
    });
    for (const k of f.h) pushH(k, 1);
    f = null;
  };

  for (let i = 0; i < len; i++) {
    const line = lines[i]!;
    const ln = i + 1;
    if (line.startsWith("diff --git ")) {
      endF();
      const rest = line.slice(11).trim();
      const q = rest[0] === '"' ? /^"((?:[^"\\]|\\.)+)"\s+"((?:[^"\\]|\\.)+)"/.exec(rest) : null;
      const sp = rest.indexOf(" b/") > 0 ? rest.indexOf(" b/") : rest.indexOf(" ");
      const [a, b] = q ? [cleanPath(`"${q[1]!}"`), cleanPath(`"${q[2]!}"`)]
        : sp > 0 ? [cleanPath(rest.slice(0, sp)), cleanPath(rest.slice(sp + 1))] : [cleanPath(rest), cleanPath(rest)];
      f = mkF(a, b, ln, ln, true, false);
      continue;
    }
    const hm = line.startsWith("@@ ") ? HUNK_RE.exec(line) : null;
    if (hm) {
      endH();
      const c = hm[5]?.trim() ?? "";
      h = {
        name: `@@ -${hm[2] ? `${hm[1]},${hm[2]}` : hm[1]} +${hm[4] ? `${hm[3]},${hm[4]}` : hm[3]} @@`,
        ctx: c.length > 60 ? `${c.slice(0, 57)}...` : c,
        s: ln, e: ln, a: 0, d: 0, ro: hm[2] ? +hm[2] : 1, rn: hm[4] ? +hm[4] : 1,
      };
      if (f) f.e = ln;
      continue;
    }
    if (h) {
      if (line.startsWith("\\ ")) { h.e = ln; continue; }
      const ch = line[0];
      if ((h.ro > 0 || h.rn > 0) && (ch === "+" || ch === "-" || ch === " " || !line)) {
        if (ch === "+") { h.a++; if (f) f.add++; if (h.rn) h.rn--; }
        else if (ch === "-") { h.d++; if (f) f.del++; if (h.ro) h.ro--; }
        else { if (h.ro) h.ro--; if (h.rn) h.rn--; }
        h.e = ln;
        continue;
      }
      endH();
    }
    if (line.startsWith("--- ") && i + 1 < len && lines[i + 1]!.startsWith("+++ ")) {
      const a = cleanPath(line.slice(4)), b = cleanPath(lines[++i]!.slice(4));
      if (f && f.git && !f.pm && !f.h.length) { upd(f, a, b); f.pm = true; f.e = ln + 1; }
      else { endF(); f = mkF(a, b, ln, ln + 1, false, true); }
      continue;
    }
    if (line === "-- ") { endF(); continue; }
    const bm = line.startsWith("Binary files ") ? BIN_RE.exec(line) : null;
    if (bm) {
      const a = cleanPath(bm[1]!), b = cleanPath(bm[2]!);
      if (f && !f.h.length) { upd(f, a, b); f.bin = true; f.e = ln; }
      else { endF(); f = mkF(a, b, ln, ln, false, false, true); endF(); }
      continue;
    }
    if (f && !f.h.length) {
      if (line === "GIT binary patch") { f.bin = true; f.e = ln; }
      else if (/^(?:rename|copy) to /.test(line)) { f.b = cleanPath(line.slice(line.indexOf("to ") + 3)); f.e = ln; }
      else if (line.startsWith("rename from ")) { f.a = cleanPath(line.slice(12)); f.e = ln; }
      else if (META_RE.test(line) || (f.bin && line)) f.e = ln;
    }
  }
  endF();
  return out;
}
