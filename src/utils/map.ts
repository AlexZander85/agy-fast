import { promises as fs } from "node:fs";
import path from "node:path";
import {
  extractSymbolsFromLines,
  type SymbolEntry,
} from "../tools/outliners/index.js";
import {
  decodeTextBuffer,
  isLikelyBinary,
  type WalkDirEntry,
} from "./fs-utils.js";
import {
  computeImportPageRank,
  getOrBuildWorkspaceImportGraph,
} from "./module-graph.js";
import { sliceSafeChars } from "./output-filter.js";
import {
  isTestFilePath,
  type RenderedSmartSection,
} from "./smart-search.js";
import { getCachedOutline, setCachedOutline } from "./workspace-cache.js";

const DOCS_PATH_RE =
  /(?:^|\/)(?:docs?|documentation)\/|\.(?:md|mdx|markdown|rst|txt)$|(?:^|\/)(?:README|CHANGELOG|CONTRIBUTING|LICENSE)(?:\.[^/]+)?$/i;
const isDocsFilePath = (rel: string): boolean => DOCS_PATH_RE.test(rel);
const bLen = (s: string): number => Buffer.byteLength(s, "utf8");
const MAX_READ_BYTES = 2 * 1024 * 1024;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  deadline: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const count = Math.min(Math.max(1, Math.trunc(concurrency)), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (nextIdx < items.length) {
        if (Date.now() >= deadline) return;
        const idx = nextIdx++;
        await worker(items[idx]!);
      }
    }),
  );
}

async function readLinesAndSymbols(
  absPath: string,
): Promise<{ lines: string[]; symbols: SymbolEntry[] } | null> {
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile() || st.size > MAX_READ_BYTES) return null;
    const buf = await fs.readFile(absPath);
    if (isLikelyBinary(buf)) return null;
    const decoded = decodeTextBuffer(buf);
    const lines = decoded.content.replace(/\r\n/g, "\n").split("\n");
    const cached = getCachedOutline(absPath, st);
    if (cached) {
      return { lines, symbols: cached.symbols };
    }
    const symbols = extractSymbolsFromLines(absPath, lines);
    setCachedOutline(absPath, st, {
      lineCount: lines.length,
      encoding: decoded.encoding,
      symbols,
    });
    return { lines, symbols };
  } catch {
    return null;
  }
}

function formatCompactSignature(sym: SymbolEntry, lines: string[]): string {
  const rawLine = (lines[sym.startLine - 1] ?? "").trim().replace(/\s+/g, " ");
  if (rawLine && rawLine.length <= 115 && !rawLine.startsWith("{")) {
    const cleaned = rawLine.replace(/\s*\{\s*$/, "");
    return `L${sym.startLine}: ${cleaned}`;
  }
  const range = sym.endLine > sym.startLine ? `L${sym.startLine}-L${sym.endLine}` : `L${sym.startLine}`;
  const sig = rawLine
    ? `${sliceSafeChars(rawLine.replace(/\s*\{\s*$/, ""), 100)}...`
    : `[${sym.kind}] ${sym.name}`;
  return `${range}: ${sig}`;
}

export async function runMapQuery(params: {
  header: string;
  pattern: string;
  baseCwd: string;
  searchRoot: string;
  outputMode?: "content" | "files_with_matches" | "count";
  maxResults?: number;
  allowTests?: boolean;
  allowDocs?: boolean;
  remainingMs: number;
  dirCache?: Map<string, Promise<WalkDirEntry[] | null>>;
}): Promise<RenderedSmartSection> {
  const {
    header,
    pattern,
    baseCwd,
    searchRoot,
    outputMode = "content",
    allowTests = false,
    allowDocs = false,
    remainingMs,
    dirCache,
  } = params;
  const deadline = Date.now() + Math.max(500, remainingMs);
  const trimmed = pattern.trim();
  const isWildcardFocus =
    !trimmed || trimmed === "*" || trimmed === "**/*" || trimmed === "." || trimmed.toLowerCase() === "all";
  const focusTokens = isWildcardFocus
    ? []
    : trimmed
        .toLowerCase()
        .split(/[\s,/\\]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2);

  const graph = await getOrBuildWorkspaceImportGraph(baseCwd, searchRoot, {
    timeoutMs: Math.min(5_500, Math.max(500, remainingMs)),
    dirCache,
  });

  const eligibleFiles = graph.files.filter((f) => {
    if (!allowDocs && isDocsFilePath(f)) return false;
    if (!allowTests && isTestFilePath(f)) return false;
    return true;
  });

  if (eligibleFiles.length === 0) {
    return {
      text: `${header}\n(no indexed JS/TS/Vue/Svelte/Python/Go/Rust source files in scope)`,
    };
  }

  const seeds = new Set<string>();
  const tokenHits = new Map<string, number>();
  if (focusTokens.length > 0) {
    for (const f of eligibleFiles) {
      const lower = f.toLowerCase();
      let hits = 0;
      for (const tok of focusTokens) {
        if (lower.includes(tok)) hits += 1;
      }
      if (hits > 0) {
        seeds.add(f);
        tokenHits.set(f, hits);
      }
    }
  }

  const prScores = computeImportPageRank(graph, {
    seeds: seeds.size > 0 ? seeds : undefined,
    iterations: 20,
    damping: 0.85,
    excludeTests: !allowTests,
    isTestFile: isTestFilePath,
  });

  let totalEdges = 0;
  for (const outs of graph.outEdges.values()) totalEdges += outs.length;

  const ranked = eligibleFiles
    .map((file) => {
      const inDeg = graph.inEdges.get(file)?.length ?? 0;
      const outDeg = graph.outEdges.get(file)?.length ?? 0;
      const pr = prScores.get(file) ?? 0;
      const seedScore = tokenHits.get(file) ?? 0;
      return { file, inDeg, outDeg, pr, seedScore, isBarrel: graph.barrels.has(file) };
    })
    .sort(
      (a, b) =>
        b.seedScore - a.seedScore ||
        b.pr - a.pr ||
        b.inDeg - a.inDeg ||
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
    );

  const defaultMax = outputMode === "content" ? 15 : 40;
  const maxTop = outputMode === "content"
    ? Math.max(1, Math.min(40, params.maxResults ?? defaultMax))
    : Math.max(1, Math.min(200, params.maxResults ?? defaultMax));
  const picked = ranked.slice(0, maxTop);

  const focusNote =
    focusTokens.length > 0
      ? seeds.size > 0
        ? ` · personalized (${seeds.size} seed${seeds.size === 1 ? "" : "s"} for "${trimmed}")`
        : ` · no path seeds for "${trimmed}" (global PageRank)`
      : " · global PageRank";
  const statusFlags = [
    ...(graph.truncated ? ["file-cap reached"] : []),
    ...(graph.timedOut ? ["time-capped — narrow 'path' to a package/subdir"] : []),
  ];
  const statusSuffix = statusFlags.length > 0 ? ` · ${statusFlags.join(", ")}` : "";
  const summaryLine = `... [map: ${eligibleFiles.length} files · ${totalEdges} import edges · ${graph.barrels.size} barrels${focusNote}${statusSuffix}]`;

  if (outputMode === "files_with_matches" || outputMode === "count") {
    const lines = picked.map((r) =>
      outputMode === "count"
        ? `${r.file}: in=${r.inDeg} out=${r.outDeg} pr=${r.pr.toFixed(4)}${r.isBarrel ? " [barrel]" : ""}`
        : r.file,
    );
    const omitted = ranked.length - picked.length;
    const footer = omitted > 0 ? `\n... (+${omitted} more files)` : "";
    return { text: `${header}\n${summaryLine}\n${lines.join("\n")}${footer}` };
  }

  // Content mode: extract top-level signatures for top-ranked hub files using outline cache
  const sigByFile = new Map<string, string[]>();
  await runWithConcurrency(picked, 8, deadline, async (entry) => {
    const parsed = await readLinesAndSymbols(path.resolve(baseCwd, entry.file));
    if (parsed && parsed.symbols.length > 0) {
      const topLevel = parsed.symbols.filter((s) => s.depth === 0);
      const chosen = (topLevel.length > 0 ? topLevel : parsed.symbols).slice(0, 6);
      const sigs = chosen.map((s) => formatCompactSignature(s, parsed.lines));
      if (topLevel.length > 6) {
        sigs.push(`... (+${topLevel.length - 6} more symbols)`);
      }
      sigByFile.set(entry.file, sigs);
      return;
    }
    if (entry.isBarrel) {
      const outs = graph.outEdges.get(entry.file) ?? [];
      if (outs.length > 0) {
        const fmtReExport = (p: string): string => {
          const base = path.posix.basename(p);
          if (base.toLowerCase().startsWith("index.")) {
            const parent = path.posix.basename(path.posix.dirname(p));
            return parent && parent !== "." ? `${parent}/${base}` : base;
          }
          return base;
        };
        const shown = outs.slice(0, 4).map(fmtReExport);
        const more = outs.length > 4 ? ` +${outs.length - 4} more` : "";
        sigByFile.set(entry.file, [`re-exports: ${shown.join(", ")}${more}`]);
      }
    }
  });

  const blocks = picked.map((entry) => {
    const barrelTag = entry.isBarrel ? " · barrel" : "";
    const fileHeader = `${entry.file} [in:${entry.inDeg} · out:${entry.outDeg}${barrelTag}]`;
    const sigs = sigByFile.get(entry.file) ?? [];
    const full = sigs.length > 0 ? `${fileHeader}\n${sigs.map((s) => `  ${s}`).join("\n")}` : fileHeader;
    const compact = sigs.length > 0 ? `${fileHeader}\n  ${sigs[0]!}` : fileHeader;
    return { full, compact, fileHeader };
  });

  const render = (cb: number, bb: number): string | null => {
    const bounded = Number.isFinite(cb) || Number.isFinite(bb);
    const hdr = `${header}\n${summaryLine}`;
    if (bounded && (hdr.length + 24 > cb || bLen(hdr) + 24 > bb)) return null;

    const parts = [hdr];
    let usedC = hdr.length;
    let usedB = bLen(hdr);
    let shown = 0;

    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i]!;
      const remAfter = ranked.length - (i + 1);
      const footerReserve = remAfter > 0 ? `\n... (+${remAfter} more ranked files)` : "";
      const resC = bounded ? footerReserve.length : 0;
      const resB = bounded ? bLen(footerReserve) : 0;

      const tryAppend = (chunkText: string): boolean => {
        const chunk = `\n${chunkText}`;
        const cLen = chunk.length;
        const cbLen = bLen(chunk);
        if (!bounded || (usedC + cLen + resC <= cb && usedB + cbLen + resB <= bb)) {
          parts.push(chunk);
          usedC += cLen;
          usedB += cbLen;
          shown += 1;
          return true;
        }
        return false;
      };

      if (tryAppend(blk.full)) continue;
      if (tryAppend(blk.compact)) continue;
      if (tryAppend(blk.fileHeader)) continue;
      break;
    }

    if (shown === 0) return null;
    const omitted = ranked.length - shown;
    if (omitted > 0) {
      const ftr = `\n... (+${omitted} more ranked files)`;
      if (!bounded || (usedC + ftr.length <= cb && usedB + bLen(ftr) <= bb)) {
        parts.push(ftr);
      }
    }
    return parts.join("");
  };

  return { text: render(Infinity, Infinity)!, customFit: render };
}
