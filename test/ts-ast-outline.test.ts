import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  extractSkeleton,
  extractSymbols,
  runQuickOutline,
  runReadSlices,
} from "../src/tools/read-slices.js";
import {
  loadWorkspaceTypeScript,
  resetTsAstLoaderCache,
} from "../src/utils/ts-ast-loader.js";
import { clearWorkspaceCaches } from "../src/utils/workspace-cache.js";

const REPO_ROOT = process.cwd();
const REAL_TS_ENTRY = path.join(
  REPO_ROOT,
  "node_modules",
  "typescript",
  "lib",
  "typescript.js",
);

async function withEnv(
  key: string,
  value: string | undefined,
  fn: () => void | Promise<void>,
): Promise<void> {
  const prev = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    if (prev === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prev;
    }
  }
}

describe("ts-ast-loader & optional TypeScript AST outline", () => {
  let tmpRoot: string;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ts-ast-"));
  });

  after(async () => {
    resetTsAstLoaderCache();
    clearWorkspaceCaches();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("loads workspace typescript from node_modules, walks ancestors, caches, and respects AGY_FAST_TS_AST=0", async () => {
    resetTsAstLoaderCache();

    // 1. Direct repo root load
    const tsDirect = loadWorkspaceTypeScript(REPO_ROOT);
    assert.ok(tsDirect, "Expected workspace TypeScript to load from repo node_modules");
    assert.equal(typeof tsDirect.createSourceFile, "function");

    // 2. Repeated lookup returns cached module reference
    assert.equal(loadWorkspaceTypeScript(REPO_ROOT), tsDirect);

    // 3. Ancestor walk from nested subdirectory
    const nestedDir = path.join(REPO_ROOT, "src", "tools", "outliners");
    const tsNested = loadWorkspaceTypeScript(nestedDir);
    assert.ok(tsNested, "Expected ancestor walk to find repo TypeScript");
    assert.equal(typeof tsNested.createSourceFile, "function");

    // 4. Passing a file path resolves from its parent directory
    const tsFromFile = loadWorkspaceTypeScript(path.join(nestedDir, "ts-js.ts"));
    assert.ok(tsFromFile, "Expected file path input to resolve workspace TypeScript");

    // 5. Missing typescript in isolated temp dir returns null cleanly
    const noTsDir = path.join(tmpRoot, "no-typescript-repo");
    await fs.mkdir(noTsDir, { recursive: true });
    assert.equal(loadWorkspaceTypeScript(noTsDir), null);
    // Second call hits negative cache
    assert.equal(loadWorkspaceTypeScript(noTsDir), null);

    // 6. Kill switch AGY_FAST_TS_AST=0 disables loading immediately even when cache is warm
    await withEnv("AGY_FAST_TS_AST", "0", () => {
      assert.equal(loadWorkspaceTypeScript(REPO_ROOT), null);
      assert.equal(loadWorkspaceTypeScript(nestedDir), null);
    });
    // Restored cleanly once kill switch is cleared
    assert.ok(loadWorkspaceTypeScript(REPO_ROOT));
  });

  it("supports pnpm .pnpm/typescript@* monorepo layout and rejects invalid candidates cleanly", async () => {
    resetTsAstLoaderCache();

    // 1. Valid pnpm layout
    const pnpmRepo = path.join(tmpRoot, "pnpm-monorepo");
    const pnpmTsLibDir = path.join(
      pnpmRepo,
      "node_modules",
      ".pnpm",
      "typescript@5.8.0",
      "node_modules",
      "typescript",
      "lib",
    );
    const pkgSrcDir = path.join(pnpmRepo, "packages", "web", "src");
    await fs.mkdir(pnpmTsLibDir, { recursive: true });
    await fs.mkdir(pkgSrcDir, { recursive: true });
    await fs.writeFile(
      path.join(pnpmTsLibDir, "typescript.js"),
      `module.exports = require(${JSON.stringify(REAL_TS_ENTRY)});\n`,
      "utf8",
    );

    const tsFromPnpm = loadWorkspaceTypeScript(pkgSrcDir);
    assert.ok(tsFromPnpm, "Expected loader to resolve pnpm .pnpm/typescript@* entry");
    assert.equal(typeof tsFromPnpm.createSourceFile, "function");

    // 2. Invalid / non-TS module at node_modules/typescript/lib/typescript.js returns null
    const badRepo = path.join(tmpRoot, "bad-ts-repo");
    const badLibDir = path.join(badRepo, "node_modules", "typescript", "lib");
    await fs.mkdir(badLibDir, { recursive: true });
    await fs.writeFile(
      path.join(badLibDir, "typescript.js"),
      "module.exports = { notTypeScript: true };\n",
      "utf8",
    );
    assert.equal(loadWorkspaceTypeScript(badRepo), null);

    // 3. Directory masquerading as typescript.js returns null cleanly
    const dirFakeRepo = path.join(tmpRoot, "dir-fake-repo");
    await fs.mkdir(
      path.join(dirFakeRepo, "node_modules", "typescript", "lib", "typescript.js"),
      { recursive: true },
    );
    assert.equal(loadWorkspaceTypeScript(dirFakeRepo), null);

    // 4. Exceeding bounded LRU cache (>32 entries) stays safe
    for (let i = 0; i < 40; i++) {
      const sub = path.join(tmpRoot, "lru-check", `dir-${i}`);
      assert.equal(loadWorkspaceTypeScript(sub), null);
    }
  });

  it("extracts exact AST spans for complex TS constructs where regex scanners struggle", () => {
    resetTsAstLoaderCache();

    const complexTs = [
      "export type DeepResult<T> = T extends { ok: true }", // 1
      "  ? { status: 'ok'; data: T }", // 2
      "  : { status: 'err'; reason: string };", // 3
      "", // 4
      "export interface Registry<T extends { id: string }> {", // 5
      "  get(id: string): T | undefined;", // 6
      "  list(): ReadonlyArray<T>;", // 7
      "}", // 8
      "", // 9
      "export const enum Mode {", // 10
      "  Fast = 1,", // 11
      "  Accurate = 2,", // 12
      "}", // 13
      "", // 14
      "export async function mergeEntities<", // 15
      "  T extends { id: string },", // 16
      "  U extends Record<string, unknown>,", // 17
      ">(", // 18
      "  base: T,", // 19
      "  patch: U,", // 20
      "): Promise<{ merged: T & U; ok: boolean }> {", // 21
      "  return { merged: { ...base, ...patch }, ok: true };", // 22
      "}", // 23
      "", // 24
      "export const buildEnvelope = <T extends object>(", // 25
      "  payload: T,", // 26
      "): {", // 27
      "  ok: boolean;", // 28
      "  payload: T;", // 29
      "  wrap: (tag: string) => { tag: string; payload: T };", // 30
      "} => {", // 31
      "  const inner = (tag: string) => ({ tag, payload });", // 32
      "  return { ok: true, payload, wrap: inner };", // 33
      "};", // 34
      "", // 35
      "function Sealed(_target: unknown, _ctx?: unknown) {}", // 36
      "function Trace(_label: string) {", // 37
      "  return (_target: unknown, _key?: unknown) => {};", // 38
      "}", // 39
      "", // 40
      "@Sealed", // 41
      "export class Formatter {", // 42
      "  private _prefix = '';", // 43
      "", // 44
      "  constructor(prefix: string) {", // 45
      "    this._prefix = prefix;", // 46
      "  }", // 47
      "", // 48
      "  get prefix(): string {", // 49
      "    return this._prefix;", // 50
      "  }", // 51
      "", // 52
      "  set prefix(value: string) {", // 53
      "    this._prefix = value;", // 54
      "  }", // 55
      "", // 56
      "  format(value: number): string;", // 57
      "  format(value: Date): string;", // 58
      "  @Trace('format')", // 59
      "  format(value: number | Date): string {", // 60
      "    return `${this._prefix}${String(value)}`;", // 61
      "  }", // 62
      "}", // 63
      "", // 64
      "export namespace App.Core {", // 65
      "  export interface Options {", // 66
      "    retries: number;", // 67
      "  }", // 68
      "  export class Runner {", // 69
      "    run(opts: Options): boolean {", // 70
      "      return opts.retries > 0;", // 71
      "    }", // 72
      "  }", // 73
      "  export function helper(): number {", // 74
      "    return 42;", // 75
      "  }", // 76
      "}", // 77
    ].join("\n");

    const syms = extractSymbols("src/complex.ts", complexTs, REPO_ROOT);
    assert.deepEqual(
      syms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`),
      [
        "type:DeepResult:1-3:d0",
        "interface:Registry:5-8:d0",
        "enum:Mode:10-13:d0",
        "function:mergeEntities:15-23:d0",
        "function:buildEnvelope:25-34:d0",
        "function:Sealed:36-36:d0",
        "function:Trace:37-39:d0",
        "class:Formatter:41-63:d0",
        "method:constructor:45-47:d1",
        "getter:prefix:49-51:d1",
        "setter:prefix:53-55:d1",
        "method:format:57-57:d1",
        "method:format:58-58:d1",
        "method:format:59-62:d1",
        "namespace:App.Core:65-77:d0",
        "interface:Options:66-68:d1",
        "class:Runner:69-73:d1",
        "method:run:70-72:d2",
        "function:helper:74-76:d1",
      ],
    );

    // Verify skeleton mode renders clean signatures including overloads, decorators, getters/setters, and namespace
    const skel = extractSkeleton("src/complex.ts", complexTs, REPO_ROOT);
    assert.match(skel, /^## Skeleton: src\/complex\.ts \(77 lines\)/);
    assert.match(skel, /export type DeepResult<T> = T extends \{ ok: true \}/);
    assert.match(skel, /export const enum Mode \{/);
    assert.match(skel, /export async function mergeEntities</);
    assert.match(skel, /@Sealed\nexport class Formatter \{/);
    assert.match(skel, /get prefix\(\): string \{ \.\.\. \} \/\/ L49-L51/);
    assert.match(skel, /set prefix\(value: string\) \{ \.\.\. \} \/\/ L53-L55/);
    assert.match(skel, /format\(value: number\): string;/);
    assert.match(skel, /format\(value: Date\): string;/);
    assert.match(skel, /@Trace\('format'\)\n  format\(value: number \| Date\): string \{ \.\.\. \} \/\/ L59-L62/);
    assert.match(skel, /export namespace App\.Core \{/);
    assert.match(skel, /export function helper\(\): number \{ \.\.\. \} \/\/ L74-L76/);
    assert.doesNotMatch(skel, /const inner = \(tag: string\)/);
  });

  it("handles JSX/TSX components, .mts/.cts extensions, quick_outline, read_slices symbols, and AGY_FAST_TS_AST=0 fallback", async () => {
    resetTsAstLoaderCache();
    clearWorkspaceCaches();

    const tsxSrc = [
      'import React, { forwardRef } from "react";', // 1
      "", // 2
      "export interface CardProps<T extends string = string> {", // 3
      "  title: T;", // 4
      "  onSelect?: (value: T) => void;", // 5
      "}", // 6
      "", // 7
      "export const GenericCard = <T extends string>({", // 8
      "  title,", // 9
      "  onSelect,", // 10
      "}: CardProps<T>): JSX.Element => (", // 11
      "  <section data-title={title} onClick={() => onSelect?.(title)}>", // 12
      "    <h2>{title}</h2>", // 13
      "  </section>", // 14
      ");", // 15
      "", // 16
      "export const MemoBadge = React.memo(", // 17
      "  forwardRef<HTMLSpanElement, { label: string }>(({ label }, ref) => (", // 18
      "    <span ref={ref}>{label}</span>", // 19
      "  )),", // 20
      ");", // 21
    ].join("\n");

    const tsxSyms = extractSymbols("ui/Card.tsx", tsxSrc, REPO_ROOT);
    assert.deepEqual(
      tsxSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "interface:CardProps:3-6",
        "function:GenericCard:8-15",
        "component:MemoBadge:17-21",
      ],
    );

    // .mts and .cts files also take the AST path
    const mtsSrc = [
      "export namespace Net {", // 1
      "  export const fetchJson = <T>(url: string): Promise<T> => Promise.resolve(url as unknown as T);", // 2
      "}", // 3
    ].join("\n");
    for (const fname of ["client.mts", "client.cts"]) {
      const syms = extractSymbols(fname, mtsSrc, REPO_ROOT);
      assert.deepEqual(
        syms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`),
        ["namespace:Net:1-3:d0", "function:fetchJson:2-2:d1"],
      );
    }

    // End-to-end quick_outline + read_slices in a temp workspace with pnpm-like TS loader
    const wsDir = path.join(tmpRoot, "e2e-workspace");
    const tsLibDir = path.join(wsDir, "node_modules", "typescript", "lib");
    await fs.mkdir(tsLibDir, { recursive: true });
    await fs.writeFile(
      path.join(tsLibDir, "typescript.js"),
      `module.exports = require(${JSON.stringify(REAL_TS_ENTRY)});\n`,
      "utf8",
    );
    await fs.writeFile(path.join(wsDir, "Card.tsx"), tsxSrc + "\n", "utf8");
    await fs.writeFile(
      path.join(wsDir, "ns.ts"),
      [
        "export namespace Billing {",
        "  export class Ledger {",
        "    get balance(): number {",
        "      return 100;",
        "    }",
        "  }",
        "  export function formatCents(cents: number): string {",
        "    return `$${(cents / 100).toFixed(2)}`;",
        "  }",
        "}",
        "export const makeItem = <T>(x: T): { value: T } => ({ value: x });",
      ].join("\n") + "\n",
      "utf8",
    );

    // 1. AST-enabled quick_outline (outline + skeleton) & qualified symbol lookup
    const outlineRes = await runQuickOutline({
      cwd: wsDir,
      paths: ["Card.tsx", "ns.ts"],
      mode: "outline",
    });
    assert.equal(outlineRes.isError, false);
    assert.match(outlineRes.text, /L8-L15 \[function\] GenericCard/);
    assert.match(outlineRes.text, /L17-L21 \[component\] MemoBadge/);
    assert.match(outlineRes.text, /L1-L10 \[namespace\] Billing/);
    assert.match(outlineRes.text, /L3-L5 \[getter\] balance/);
    assert.match(outlineRes.text, /L7-L9 \[function\] formatCents/);
    assert.match(outlineRes.text, /L11 \[function\] makeItem/);

    const skelRes = await runQuickOutline({
      cwd: wsDir,
      paths: ["Card.tsx", "ns.ts"],
      mode: "skeleton",
    });
    assert.equal(skelRes.isError, false);
    assert.match(skelRes.text, /## Skeleton: Card\.tsx/);
    assert.match(skelRes.text, /export const GenericCard = <T extends string>/);
    assert.match(skelRes.text, /export namespace Billing \{/);
    assert.match(skelRes.text, /export class Ledger \{ \.\.\. \} \/\/ L2-L6/);
    assert.match(skelRes.text, /export function formatCents\(cents: number\): string \{ \.\.\. \} \/\/ L7-L9/);
    assert.match(skelRes.text, /export const makeItem = <T>\(x: T\): \{ value: T \} => \(\{ value: x \}\);/);

    const symRes = await runReadSlices({
      cwd: wsDir,
      symbols: ["ns.ts::Billing.Ledger.balance"],
    });
    assert.equal(symRes.isError, false);
    assert.match(symRes.text, /--- \[getter\] Billing\.Ledger\.balance L3-L5/);
    assert.match(symRes.text, /return 100;/);

    // 2. Seamless fallback when AGY_FAST_TS_AST=0 (cache must NOT serve stale AST symbols)
    await withEnv("AGY_FAST_TS_AST", "0", async () => {
      const fallbackOutline = await runQuickOutline({
        cwd: wsDir,
        paths: ["Card.tsx", "ns.ts"],
        mode: "outline",
      });
      assert.equal(fallbackOutline.isError, false);
      assert.match(fallbackOutline.text, /L3-L6 \[interface\] CardProps/);
      assert.match(fallbackOutline.text, /L17-L21 \[component\] MemoBadge/);
      // Regex fallback does not detect TS namespace or generic `= <T>(...) =>` arrows
      assert.doesNotMatch(fallbackOutline.text, /\[namespace\] Billing/);
      assert.doesNotMatch(fallbackOutline.text, /\[function\] GenericCard/);
    });
  });

  it("falls back cleanly on severe syntax errors and oversized (>512KB) files without throwing", () => {
    resetTsAstLoaderCache();

    // 1. Severe syntax error where AST yields 0 symbols falls back gracefully
    const brokenTs = "??? @@@ === (((\nexport function recovered() {\n  return 1;\n}\n";
    const brokenSyms = extractSymbols("broken.ts", brokenTs, REPO_ROOT);
    assert.ok(Array.isArray(brokenSyms));
    assert.ok(
      brokenSyms.some((s) => s.kind === "function" && s.name === "recovered"),
      `Expected recovered function symbol, got: ${JSON.stringify(brokenSyms)}`,
    );

    // 2. File > 512,000 chars bypasses AST cleanly and uses lightweight scanner
    const padding = "// " + "x".repeat(520_000) + "\n";
    const bigSrc = padding + "export function afterPadding() {\n  return true;\n}\n";
    const bigSyms = extractSymbols("huge.ts", bigSrc, REPO_ROOT);
    assert.deepEqual(
      bigSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["function:afterPadding:2-4"],
    );
  });
});
