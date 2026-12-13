import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { extractSymbols } from "../src/tools/outliners/index.js";
import {
  classifyStructuralDiff,
  collectTypeRollupSeeds,
  normalizeCodeForStructuralDiff,
} from "../src/utils/impact.js";
import { invalidateModuleGraphCaches } from "../src/utils/module-graph.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("impact structural diff gate & type/constructor rollup", () => {
  it("classifies COSMETIC, BODY_ONLY_CHANGED, and SIGNATURE_CHANGED accurately at unit level", () => {
    const baseTs = [
      "export function compute(x: number): { ok: boolean } {",
      '  const label = "hello   world";',
      "  return { ok: x > 0 && label.length > 0 };",
      "}",
      "export const doubleVal = (n: number): number => n * 2;",
      "export interface PricingContract {",
      "  quote(sku: string): number;",
      "}",
    ].join("\n");

    // 1. Comment + formatting only -> COSMETIC
    const cosmeticTs = [
      "// Added doc comment",
      "export function compute( x: number ): { ok: boolean } {",
      '  /* inline comment */ const label = "hello   world";',
      "",
      "  return { ok: x > 0 && label.length > 0 };",
      "}",
      "export const doubleVal = ( n: number ): number => n * 2; // trailing",
      "export interface PricingContract {",
      "  // interface comment",
      "  quote( sku: string ): number;",
      "}",
    ].join("\n");
    assert.equal(
      normalizeCodeForStructuralDiff(baseTs, "src/pricing.ts"),
      normalizeCodeForStructuralDiff(cosmeticTs, "src/pricing.ts"),
    );
    const cosmeticDiff = classifyStructuralDiff({
      filePath: "src/pricing.ts",
      beforeContent: baseTs,
      afterContent: cosmeticTs,
    });
    assert.equal(cosmeticDiff.fileKind, "COSMETIC");

    // 2. String literal whitespace change inside body -> BODY_ONLY_CHANGED (NOT cosmetic!)
    const stringEditTs = baseTs.replace("hello   world", "hello world");
    const stringEditDiff = classifyStructuralDiff({
      filePath: "src/pricing.ts",
      beforeContent: baseTs,
      afterContent: stringEditTs,
    });
    assert.equal(stringEditDiff.fileKind, "BODY_ONLY_CHANGED");
    assert.equal(stringEditDiff.symbolKinds.get("compute"), "BODY_ONLY_CHANGED");
    assert.equal(stringEditDiff.symbolKinds.get("doubleVal"), "COSMETIC");

    // 3. Arrow expression body change -> BODY_ONLY_CHANGED; param change -> SIGNATURE_CHANGED
    const arrowBodyTs = baseTs.replace("n * 2", "n * 3");
    const arrowBodyDiff = classifyStructuralDiff({
      filePath: "src/pricing.ts",
      beforeContent: baseTs,
      afterContent: arrowBodyTs,
    });
    assert.equal(arrowBodyDiff.fileKind, "BODY_ONLY_CHANGED");
    assert.equal(arrowBodyDiff.symbolKinds.get("doubleVal"), "BODY_ONLY_CHANGED");

    const arrowSigTs = baseTs.replace("(n: number): number", "(n: number, factor = 2): number");
    const arrowSigDiff = classifyStructuralDiff({
      filePath: "src/pricing.ts",
      beforeContent: baseTs,
      afterContent: arrowSigTs,
    });
    assert.equal(arrowSigDiff.fileKind, "SIGNATURE_CHANGED");
    assert.equal(arrowSigDiff.symbolKinds.get("doubleVal"), "SIGNATURE_CHANGED");

    // 4. Inline object return type change -> SIGNATURE_CHANGED
    const retTypeTs = baseTs.replace(": { ok: boolean }", ": { ok: boolean; code: number }");
    const retTypeDiff = classifyStructuralDiff({
      filePath: "src/pricing.ts",
      beforeContent: baseTs,
      afterContent: retTypeTs,
    });
    assert.equal(retTypeDiff.fileKind, "SIGNATURE_CHANGED");
    assert.equal(retTypeDiff.symbolKinds.get("compute"), "SIGNATURE_CHANGED");

    // 5. Interface member signature edit -> SIGNATURE_CHANGED
    const ifaceTs = baseTs.replace("quote(sku: string): number;", "quote(sku: string, qty: number): number;");
    const ifaceDiff = classifyStructuralDiff({
      filePath: "src/pricing.ts",
      beforeContent: baseTs,
      afterContent: ifaceTs,
    });
    assert.equal(ifaceDiff.fileKind, "SIGNATURE_CHANGED");
    assert.equal(ifaceDiff.symbolKinds.get("PricingContract"), "SIGNATURE_CHANGED");

    // 6. Barrel export surface change -> SIGNATURE_CHANGED
    const barrelDiff = classifyStructuralDiff({
      filePath: "src/index.ts",
      beforeContent: 'export { a } from "./a.js";\n',
      afterContent: 'export { a, b } from "./a.js";\n',
    });
    assert.equal(barrelDiff.fileKind, "SIGNATURE_CHANGED");

    // 7. Python: comment-only is COSMETIC, body edit is BODY_ONLY_CHANGED, param edit is SIGNATURE_CHANGED
    const pyBefore = "def score(x: int) -> int:\n    return x * 2\n";
    const pyCosmetic = "# header\ndef score(x: int) -> int:\n    # body note\n    return x * 2\n";
    const pyBody = "def score(x: int) -> int:\n    return x * 3\n";
    const pySig = "def score(x: int, boost: int = 0) -> int:\n    return x * 2 + boost\n";
    assert.equal(
      classifyStructuralDiff({ filePath: "calc.py", beforeContent: pyBefore, afterContent: pyCosmetic }).fileKind,
      "COSMETIC",
    );
    assert.equal(
      classifyStructuralDiff({ filePath: "calc.py", beforeContent: pyBefore, afterContent: pyBody }).fileKind,
      "BODY_ONLY_CHANGED",
    );
    assert.equal(
      classifyStructuralDiff({ filePath: "calc.py", beforeContent: pyBefore, afterContent: pySig }).fileKind,
      "SIGNATURE_CHANGED",
    );
  });

  it("gates HEAD, staged, and working git diffs with [COSMETIC], [BODY_ONLY], and [SIGNATURE_CHANGED] badges", async () => {
    invalidateModuleGraphCaches();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-impact-struct-"));
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "test@example.com"]);
      git(root, ["config", "user.name", "Test User"]);

      await fs.mkdir(path.join(root, "src"), { recursive: true });
      await fs.mkdir(path.join(root, "test"), { recursive: true });

      const pricingV1 = [
        "export function computeTotal(amount: number): number {",
        "  return amount * 1.1;",
        "}",
        "export function legacyTax(amount: number): number {",
        "  return amount * 0.05;",
        "}",
      ].join("\n") + "\n";

      await fs.writeFile(path.join(root, "src", "pricing.ts"), pricingV1, "utf8");
      await fs.writeFile(
        path.join(root, "src", "index.ts"),
        'export { computeTotal, legacyTax } from "./pricing.js";\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "src", "checkout.ts"),
        'import { computeTotal } from "./pricing.js";\nexport function runCheckout(n: number) { return computeTotal(n); }\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "src", "api.ts"),
        'import { computeTotal } from "./index.js";\nexport function handlePrice(n: number) { return computeTotal(n); }\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "src", "legacy-caller.ts"),
        'import { legacyTax } from "./pricing.js";\nexport function oldReport(n: number) { return legacyTax(n); }\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "test", "pricing.test.ts"),
        'import { computeTotal } from "../src/pricing.js";\nconsole.log(computeTotal(10));\n',
        "utf8",
      );

      git(root, ["add", "."]);
      git(root, ["commit", "-m", "init"]);

      // 1. COSMETIC edit (comment + blank lines only) -> skips noisy dependent fanout on HEAD and staged
      const pricingCosmetic = [
        "// Pricing utilities",
        "export function computeTotal( amount: number ): number {",
        "  /* apply 10% markup */",
        "  return amount * 1.1;",
        "}",
        "",
        "export function legacyTax(amount: number): number {",
        "  return amount * 0.05;",
        "}",
      ].join("\n") + "\n";
      await fs.writeFile(path.join(root, "src", "pricing.ts"), pricingCosmetic, "utf8");

      const cosHead = await runBatchSearch({
        cwd: root,
        queries: [{ type: "impact", pattern: "HEAD" }],
      });
      assert.equal(cosHead.isError, false, cosHead.text);
      assert.match(cosHead.text, /src\/pricing\.ts \[COSMETIC\]/);
      assert.match(cosHead.text, /1 cosmetic skipped/);
      assert.match(cosHead.text, /Affected production \(none\)/);
      assert.match(cosHead.text, /Tests to run \(none\)/);
      assert.doesNotMatch(cosHead.text, /src\/checkout\.ts/);
      assert.doesNotMatch(cosHead.text, /^Summary:/m);

      git(root, ["add", "src/pricing.ts"]);
      const cosStaged = await runBatchSearch({
        cwd: root,
        queries: [{ type: "impact", pattern: "staged" }],
      });
      assert.equal(cosStaged.isError, false, cosStaged.text);
      assert.match(cosStaged.text, /src\/pricing\.ts \[COSMETIC\]/);
      assert.match(cosStaged.text, /Affected production \(none\)/);

      // 2. BODY_ONLY edit staged, SIGNATURE_CHANGED edit unstaged in working tree!
      const pricingBody = [
        "export function computeTotal(amount: number): number {",
        "  return Math.round(amount * 1.15);",
        "}",
        "export function legacyTax(amount: number): number {",
        "  return amount * 0.05;",
        "}",
      ].join("\n") + "\n";
      await fs.writeFile(path.join(root, "src", "pricing.ts"), pricingBody, "utf8");
      git(root, ["add", "src/pricing.ts"]);

      const pricingSig = [
        "export function computeTotal(amount: number, currency: string): number {",
        "  return currency === 'USD' ? Math.round(amount * 1.15) : amount;",
        "}",
        "export function legacyTax(amount: number): number {",
        "  return amount * 0.05;",
        "}",
      ].join("\n") + "\n";
      await fs.writeFile(path.join(root, "src", "pricing.ts"), pricingSig, "utf8");

      // staged compares HEAD -> index (BODY_ONLY), NOT polluted by unstaged signature edit!
      const bodyStaged = await runBatchSearch({
        cwd: root,
        queries: [{ type: "impact", pattern: "staged" }],
      });
      assert.equal(bodyStaged.isError, false, bodyStaged.text);
      assert.match(bodyStaged.text, /src\/pricing\.ts \[BODY_ONLY\]/);
      assert.match(bodyStaged.text, /computeTotal \[BODY_ONLY\]/);
      assert.match(bodyStaged.text, /Summary: 3 dependents \(depth 1: 2, depth 2: 1\) · 1 test/);
      assert.match(bodyStaged.text, /src\/checkout\.ts/);
      assert.match(bodyStaged.text, /src\/api\.ts \(via src\/index\.ts/);
      assert.match(bodyStaged.text, /test\/pricing\.test\.ts/);

      // HEAD compares HEAD -> working tree (SIGNATURE_CHANGED)
      const sigHead = await runBatchSearch({
        cwd: root,
        queries: [{ type: "impact", pattern: "HEAD" }],
      });
      assert.equal(sigHead.isError, false, sigHead.text);
      assert.match(sigHead.text, /src\/pricing\.ts \[SIGNATURE_CHANGED\]/);
      assert.match(sigHead.text, /computeTotal \[SIGNATURE_CHANGED\]/);
      assert.match(sigHead.text, /Summary: 3 dependents \(depth 1: 2, depth 2: 1\) · 1 test/);
      assert.match(sigHead.text, /src\/checkout\.ts/);
      assert.match(sigHead.text, /src\/api\.ts \(via src\/index\.ts/);

      // 3. Removed symbol (`legacyTax` deleted) -> SIGNATURE_CHANGED and discovers `src/legacy-caller.ts`
      const pricingRemoved = [
        "export function computeTotal(amount: number): number {",
        "  return amount * 1.1;",
        "}",
      ].join("\n") + "\n";
      await fs.writeFile(path.join(root, "src", "pricing.ts"), pricingRemoved, "utf8");
      const removedHead = await runBatchSearch({
        cwd: root,
        queries: [{ type: "impact", pattern: "HEAD" }],
      });
      assert.equal(removedHead.isError, false, removedHead.text);
      assert.match(removedHead.text, /src\/pricing\.ts \[SIGNATURE_CHANGED\]/);
      assert.match(removedHead.text, /legacyTax \[SIGNATURE_CHANGED\]/);
      assert.match(removedHead.text, /src\/legacy-caller\.ts/);
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rolls up class/interface methods and factory helpers for file::TypeName and emits 1-line depth summary", async () => {
    invalidateModuleGraphCaches();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-impact-rollup-"));
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "test@example.com"]);
      git(root, ["config", "user.name", "Test User"]);

      await fs.mkdir(path.join(root, "src"), { recursive: true });
      await fs.mkdir(path.join(root, "test"), { recursive: true });

      // Class + method `cancel` + factory `createOrderService` + unrelated helper
      await fs.writeFile(
        path.join(root, "src", "order.ts"),
        [
          "export class OrderService {",
          "  cancel(orderId: string): boolean {",
          "    return orderId.length > 0;",
          "  }",
          "}",
          "export function createOrderService(): OrderService {",
          "  return new OrderService();",
          "}",
          "export function unrelatedOrderUtil(): number {",
          "  return 42;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      // Interface + method `cancel` + factory `createOrderService`
      await fs.writeFile(
        path.join(root, "src", "order-iface.ts"),
        [
          "export interface OrderService {",
          "  cancel(orderId: string): boolean;",
          "}",
          "export function createOrderService(): OrderService {",
          "  return { cancel: (id) => id.length > 0 };",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      // Barrel re-exporting class & factory & unrelated util
      await fs.writeFile(
        path.join(root, "src", "index.ts"),
        'export { OrderService, createOrderService, unrelatedOrderUtil } from "./order.js";\n',
        "utf8",
      );

      // Direct caller (depth 1): only imports factory & calls `.cancel()` (never mentions `OrderService`!)
      await fs.writeFile(
        path.join(root, "src", "direct-caller.ts"),
        [
          'import { createOrderService } from "./order.js";',
          "export function abortDirect(id: string) {",
          "  const svc = createOrderService();",
          "  return svc.cancel(id);",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      // Barrel consumer (depth 2): only imports factory from barrel & calls `.cancel()`
      await fs.writeFile(
        path.join(root, "src", "barrel-consumer.ts"),
        [
          'import { createOrderService } from "./index.js";',
          "export function abortViaBarrel(id: string) {",
          "  return createOrderService().cancel(id);",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      // Unrelated barrel consumer: MUST be excluded
      await fs.writeFile(
        path.join(root, "src", "unrelated.ts"),
        'import { unrelatedOrderUtil } from "./index.js";\nexport const v = unrelatedOrderUtil();\n',
        "utf8",
      );

      // Caller of interface factory & method
      await fs.writeFile(
        path.join(root, "src", "iface-caller.ts"),
        [
          'import { createOrderService } from "./order-iface.js";',
          "export function abortIface(id: string) {",
          "  return createOrderService().cancel(id);",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      // Test file
      await fs.writeFile(
        path.join(root, "test", "order.test.ts"),
        'import { createOrderService } from "../src/order.js";\nconsole.log(createOrderService().cancel("1"));\n',
        "utf8",
      );

      git(root, ["add", "."]);
      git(root, ["commit", "-m", "init"]);

      // 1. Class rollup: `src/order.ts::OrderService`
      const classRes = await runBatchSearch({
        cwd: root,
        queries: [{ type: "impact", pattern: "src/order.ts::OrderService" }],
      });
      assert.equal(classRes.isError, false, classRes.text);
      const classAffected = classRes.text.slice(0, classRes.text.indexOf("Git co-change"));
      assert.match(classAffected, /^Summary: 3 dependents \(depth 1: 2, depth 2: 1\) · 1 test$/m);
      assert.match(classAffected, /\(\+rollup:.*createOrderService.*cancel/);
      assert.match(classAffected, /src\/direct-caller\.ts/);
      assert.match(classAffected, /src\/index\.ts/);
      assert.match(classAffected, /src\/barrel-consumer\.ts \(via src\/index\.ts/);
      assert.match(classAffected, /test\/order\.test\.ts/);
      assert.doesNotMatch(classAffected, /src\/unrelated\.ts/);

      // 2. Interface rollup: `src/order-iface.ts::OrderService`
      const ifaceRes = await runBatchSearch({
        cwd: root,
        queries: [{ type: "impact", pattern: "src/order-iface.ts::OrderService" }],
      });
      assert.equal(ifaceRes.isError, false, ifaceRes.text);
      assert.match(ifaceRes.text, /^Summary: 1 dependent \(depth 1: 1, depth 2: 0\) · 0 tests$/m);
      assert.match(ifaceRes.text, /\(\+rollup:.*createOrderService.*cancel/);
      assert.match(ifaceRes.text, /src\/iface-caller\.ts/);

      // 3. Git diff on an interface edit rolls up factory & method callers automatically
      await fs.writeFile(
        path.join(root, "src", "order-iface.ts"),
        [
          "export interface OrderService {",
          "  cancel(orderId: string, reason?: string): boolean;",
          "}",
          "export function createOrderService(): OrderService {",
          "  return { cancel: (id) => id.length > 0 };",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      const ifaceDiffRes = await runBatchSearch({
        cwd: root,
        queries: [{ type: "impact", pattern: "HEAD" }],
      });
      assert.equal(ifaceDiffRes.isError, false, ifaceDiffRes.text);
      assert.match(ifaceDiffRes.text, /src\/order-iface\.ts \[SIGNATURE_CHANGED\]/);
      assert.match(ifaceDiffRes.text, /OrderService \[SIGNATURE_CHANGED\]/);
      assert.match(ifaceDiffRes.text, /src\/iface-caller\.ts/);

      // 4. Unit verification for Go struct + New<Type> + receiver method rollup
      const goCode = [
        "package orders",
        "type OrderService struct {",
        "  id string",
        "}",
        "func NewOrderService() *OrderService { return &OrderService{} }",
        "func (s *OrderService) Cancel(id string) bool { return id != \"\" }",
      ].join("\n");
      const goLines = goCode.split("\n");
      const goSyms = extractSymbols("orders.go", goCode);
      const goRollup = collectTypeRollupSeeds(goLines, goSyms, ["OrderService"]);
      assert.deepEqual(goRollup.factoryNames, ["NewOrderService"]);
      assert.deepEqual(goRollup.methodNames, ["Cancel"]);
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
