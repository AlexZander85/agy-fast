import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import {
  detectRemovedSecurityGuards,
  extractPublicExports,
} from "../src/utils/edit-guards.js";

const tempDirs: string[] = [];

function makeFixtureDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edit-guards-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.AGY_FAST_EDIT_GUARDS;
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("edit-guards unit extractors", () => {
  it("extracts public exports for TS/JS, Python, Go, and Rust", () => {
    const ts = extractPublicExports(
      [
        "export function alpha() {}",
        "export const beta = 1;",
        "export interface Gamma { x: number }",
        "export { delta, internal as epsilon };",
        "// export const commented = 2;",
      ].join("\n"),
      ".ts",
    );
    assert.deepEqual([...ts].sort(), ["Gamma", "alpha", "beta", "delta", "epsilon"]);

    const py = extractPublicExports(
      "def public_fn():\n  pass\ndef _private():\n  pass\nclass PublicCls:\n  def method(self): pass\n",
      ".py",
    );
    assert.deepEqual([...py].sort(), ["PublicCls", "public_fn"]);

    const go = extractPublicExports(
      "func HandleReq() {}\nfunc helper() {}\ntype PublicCfg struct{}\ntype priv struct{}\n",
      ".go",
    );
    assert.deepEqual([...go].sort(), ["HandleReq", "PublicCfg"]);

    const rs = extractPublicExports(
      "pub fn compute() {}\npub(crate) struct State {}\nfn internal() {}\n",
      ".rs",
    );
    assert.deepEqual([...rs].sort(), ["State", "compute"]);
  });

  it("detects removed security/validation guards and ignores refactored guards", () => {
    const before = [
      "export function serve(req, filePath, rootDir) {",
      "  if (!requireAuth(req)) throw new Error('Unauthorized');",
      "  const resolved = path.resolve(rootDir, filePath);",
      "  if (!resolved.startsWith(rootDir)) throw new Error('outsideWorkspace');",
      "  const safe = sanitizeHtml(req.body);",
      "  return safe;",
      "}",
    ].join("\n");

    const stripped = [
      "export function serve(req, filePath, rootDir) {",
      "  const resolved = path.resolve(rootDir, filePath);",
      "  return req.body;",
      "}",
    ].join("\n");

    const removed = detectRemovedSecurityGuards(before, stripped);
    assert.deepEqual(removed, ["auth/permission", "path-traversal", "input-validation"]);

    // Refactoring the guard into a different call keeps the category -> 0 false positives
    const refactored = [
      "export function serve(req, filePath, rootDir) {",
      "  if (!isAuthenticated(req)) return { status: 401 };",
      "  const resolved = fs.realpathSync(path.resolve(rootDir, filePath));",
      "  if (!resolved.startsWith(rootDir)) throw new Error('denied');",
      "  return DOMPurify.sanitize(req.body);",
      "}",
    ].join("\n");
    assert.deepEqual(detectRemovedSecurityGuards(before, refactored), []);
  });
});

describe("apply_edits Contract-Drift & Guard-Removal integration", () => {
  it("warns on removed export with unedited caller, and stays silent when caller is also edited", async () => {
    const dir = makeFixtureDir();
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src/lib.ts"),
      "export function calcTax(n: number) { return n * 0.2; }\nexport const version = 1;\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "src/app.ts"),
      "import { calcTax } from './lib.js';\nconsole.log(calcTax(10));\n",
      "utf8",
    );

    // Rename export without editing src/app.ts -> [CONTRACT WARN]
    const r1 = await runApplyEdits({
      cwd: dir,
      edits: [
        {
          path: "src/lib.ts",
          hunks: [{ target: "export function calcTax", replacement: "export function computeTax" }],
        },
      ],
    });
    assert.equal(r1.isError, false);
    assert.match(r1.text, /\[CONTRACT WARN\] Removed\/renamed export\(s\) in src\/lib\.ts: calcTax \(1 unedited caller\)/);

    // Rename another export AND update its caller in the same batch -> no [CONTRACT WARN]
    const r2 = await runApplyEdits({
      cwd: dir,
      edits: [
        {
          path: "src/lib.ts",
          hunks: [{ target: "export function computeTax", replacement: "export function taxAmount" }],
        },
        {
          path: "src/app.ts",
          hunks: [{ target: "import { calcTax } from './lib.js';", replacement: "import { taxAmount } from './lib.js';" }],
        },
      ],
    });
    assert.equal(r2.isError, false);
    assert.doesNotMatch(r2.text, /\[CONTRACT WARN\]/);
  });

  it("warns on removed security guard in source file, skips test files, dryRun, and env opt-out", async () => {
    const dir = makeFixtureDir();
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "test"), { recursive: true });
    const guardedCode = [
      "export function deleteUser(req: any) {",
      "  if (!requireAuth(req)) throw new Error('Forbidden');",
      "  return true;",
      "}",
    ].join("\n");
    fs.writeFileSync(path.join(dir, "src/users.ts"), guardedCode, "utf8");
    fs.writeFileSync(path.join(dir, "test/users.test.ts"), guardedCode, "utf8");

    // dryRun -> no warning
    const dry = await runApplyEdits({
      cwd: dir,
      dryRun: true,
      edits: [
        {
          path: "src/users.ts",
          hunks: [{ target: "  if (!requireAuth(req)) throw new Error('Forbidden');\n", replacement: "" }],
        },
      ],
    });
    assert.doesNotMatch(dry.text, /\[GUARD WARN\]/);

    // test file -> no warning
    const testEdit = await runApplyEdits({
      cwd: dir,
      edits: [
        {
          path: "test/users.test.ts",
          hunks: [{ target: "  if (!requireAuth(req)) throw new Error('Forbidden');\n", replacement: "" }],
        },
      ],
    });
    assert.doesNotMatch(testEdit.text, /\[GUARD WARN\]/);

    // real source edit -> [GUARD WARN]
    const srcEdit = await runApplyEdits({
      cwd: dir,
      edits: [
        {
          path: "src/users.ts",
          hunks: [{ target: "  if (!requireAuth(req)) throw new Error('Forbidden');\n", replacement: "" }],
        },
      ],
    });
    assert.equal(srcEdit.isError, false);
    assert.match(srcEdit.text, /\[GUARD WARN\] Removed security\/validation check\(s\) in src\/users\.ts \(auth\/permission\)/);
  });
});
