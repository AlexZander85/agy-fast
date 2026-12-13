import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import {
  extractFlowEdgesFromContent,
  hasFlowEdgeCandidate,
  MAX_FLOW_EDGES_PER_FILE,
  selectTopFlowEdges,
} from "../src/utils/flow-edges.js";
import { getModuleKey, rollupModuleEdges } from "../src/utils/map.js";
import { invalidateModuleGraphCaches } from "../src/utils/module-graph.js";

describe("Feature C4: module-level edge rollup & pre-gated flow_edges in map", () => {
  it("rolls up cross-module edges (xN) accurately, excludes intra-module self-edges, and sorts deterministically", () => {
    // Module key computation across monorepo, nested src, shallow dirs, root files, and Windows separators
    assert.equal(getModuleKey("packages/app/src/routes/orders.ts"), "packages/app");
    assert.equal(getModuleKey("packages\\shared\\src\\types.ts"), "packages/shared");
    assert.equal(getModuleKey("src/tools/batch-search.ts"), "src/tools");
    assert.equal(getModuleKey("src/utils/map.ts"), "src/utils");
    assert.equal(getModuleKey("api/routes.ts"), "api");
    assert.equal(getModuleKey("index.ts"), ".");

    // Single module -> returns empty (no Module edges section)
    const singleMod = rollupModuleEdges(
      ["src/a.ts", "src/b.ts"],
      new Map([["src/a.ts", ["src/b.ts"]]]),
    );
    assert.deepEqual(singleMod, []);

    // Multi-directory monorepo fixture with intra-module edges + ties
    const files = [
      "packages/app/src/routes.ts",
      "packages/app/src/controller.ts",
      "packages/app/src/helper.ts",
      "packages/core/src/orders.ts",
      "packages/core/src/types.ts",
      "packages/ui/src/page.ts",
      "packages/ui/src/widget.ts",
      "packages/zeta/src/entry.ts",
    ];
    const outEdges = new Map<string, string[]>([
      // 3 cross-module edges: packages/app -> packages/core, plus 1 intra-module edge (excluded)
      ["packages/app/src/routes.ts", ["packages/app/src/controller.ts", "packages/core/src/orders.ts"]],
      ["packages/app/src/controller.ts", ["packages/core/src/orders.ts", "packages/core/src/types.ts"]],
      ["packages/app/src/helper.ts", ["packages/app/src/routes.ts"]],
      // 1 intra-module edge inside packages/core (excluded)
      ["packages/core/src/orders.ts", ["packages/core/src/types.ts"]],
      // Tie at x2: packages/ui -> packages/core (x2) vs packages/app -> packages/ui (x1) vs packages/zeta -> packages/core (x2)
      ["packages/ui/src/page.ts", ["packages/core/src/types.ts", "packages/ui/src/widget.ts"]],
      ["packages/ui/src/widget.ts", ["packages/core/src/orders.ts"]],
      ["packages/zeta/src/entry.ts", ["packages/core/src/orders.ts", "packages/core/src/types.ts"]],
    ]);

    const rolled = rollupModuleEdges(files, outEdges);
    assert.deepEqual(rolled, [
      { from: "packages/app", to: "packages/core", count: 3 },
      { from: "packages/ui", to: "packages/core", count: 2 },
      { from: "packages/zeta", to: "packages/core", count: 2 },
    ]);
  });

  it("extracts route->handler and render->view flow edges across Express/Hono, FastAPI/Django, Go, and Vue/React with 0 false positives on gated files", () => {
    // 1. Express / Hono / Fastify + res.render + Vue/React lazy component
    const expressSrc = [
      'import { Router } from "express";',
      "const router = Router();",
      'router.get("/api/orders", listOrders);',
      'router.post("/api/orders", rateLimit(), requireAuth, createOrder);',
      'hono.delete("/api/orders/:id", deleteOrder);',
      '// router.get("/api/commented", shouldIgnore);',
      'router.get("/api/inline", (req, res) => res.send("ok"));',
      'router.get("/api/inline-async", async (req, res) => { res.render("orders/list"); });',
      'const routes = [{ path: "/orders", component: () => import("./views/OrdersView.vue") }];',
      'const m = new Map(); m.get("/not/a/route", fallbackVal);',
      'axios.get("/api/external", requestConfig);',
    ].join("\n");

    const jsEdges = extractFlowEdgesFromContent(expressSrc, "src/routes/orders.ts", { maxEdges: 12 });
    assert.deepEqual(jsEdges, [
      { kind: "route", sourceFile: "src/routes/orders.ts", label: "GET /api/orders", target: "listOrders", line: 3 },
      { kind: "route", sourceFile: "src/routes/orders.ts", label: "POST /api/orders", target: "createOrder", line: 4 },
      { kind: "route", sourceFile: "src/routes/orders.ts", label: "DELETE /api/orders/:id", target: "deleteOrder", line: 5 },
      { kind: "render", sourceFile: "src/routes/orders.ts", label: "render", target: "orders/list", line: 8 },
      { kind: "render", sourceFile: "src/routes/orders.ts", label: "component", target: "./views/OrdersView.vue", line: 9 },
    ]);

    // 2. FastAPI decorators + Flask render_template + Django path/render
    const pyFastApi = [
      '@router.get("/api/items")',
      "async def list_items():",
      '    return render_template("items/list.html")',
      "",
      '@app.post("/api/items")',
      "@require_auth",
      "def create_item(body):",
      '    return render(request, "items/created.html")',
    ].join("\n");

    const pyEdges = extractFlowEdgesFromContent(pyFastApi, "app/api/items.py", { maxEdges: 12 });
    assert.deepEqual(pyEdges, [
      { kind: "route", sourceFile: "app/api/items.py", label: "GET /api/items", target: "list_items", line: 1 },
      { kind: "render", sourceFile: "app/api/items.py", label: "render", target: "items/list.html", line: 3 },
      { kind: "route", sourceFile: "app/api/items.py", label: "POST /api/items", target: "create_item", line: 5 },
      { kind: "render", sourceFile: "app/api/items.py", label: "render", target: "items/created.html", line: 8 },
    ]);

    const djangoUrls = [
      "urlpatterns = [",
      '    path("orders/", views.order_list),',
      '    re_path(r"^orders/(?P<pk>\\d+)/$", OrderDetailView.as_view()),',
      '    path("admin/", include("admin.urls")),',
      "]",
    ].join("\n");

    const djEdges = extractFlowEdgesFromContent(djangoUrls, "shop/urls.py", { maxEdges: 12 });
    assert.deepEqual(djEdges, [
      { kind: "route", sourceFile: "shop/urls.py", label: "PATH orders/", target: "views.order_list", line: 2 },
      { kind: "route", sourceFile: "shop/urls.py", label: "PATH ^orders/(?P<pk>\\d+)/$", target: "OrderDetailView", line: 3 },
    ]);

    // 3. Go HandleFunc + chi r.Get
    const goSrc = [
      "package main",
      'func register(r chi.Router) {',
      '  http.HandleFunc("/health", healthCheck)',
      '  r.Get("/api/orders", handlers.ListOrders)',
      "}",
    ].join("\n");
    const goEdges = extractFlowEdgesFromContent(goSrc, "cmd/server/main.go");
    assert.deepEqual(goEdges, [
      { kind: "route", sourceFile: "cmd/server/main.go", label: "HANDLE /health", target: "healthCheck", line: 3 },
      { kind: "route", sourceFile: "cmd/server/main.go", label: "GET /api/orders", target: "handlers.ListOrders", line: 4 },
    ]);

    // 4. Pre-gate skips plain business-logic files cleanly with 0 false positives
    const plainSrc = [
      "export function computeInvoiceTotal(items: { price: number; qty: number }[]): number {",
      "  return items.reduce((acc, item) => acc + item.price * item.qty, 0);",
      "}",
    ].join("\n");
    assert.equal(hasFlowEdgeCandidate(plainSrc, ".ts"), false);
    assert.deepEqual(extractFlowEdgesFromContent(plainSrc, "src/utils/invoice.ts"), []);

    // 5. Per-file cap & deduplication & balanced route/render selection
    const dupSrc = Array.from({ length: 10 }, (_, i) => `router.get("/r${i}", h${i});`).join("\n");
    const capped = extractFlowEdgesFromContent(dupSrc, "src/many.ts");
    assert.equal(capped.length, MAX_FLOW_EDGES_PER_FILE);

    const mixed = [
      ...capped,
      { kind: "render" as const, sourceFile: "src/views.ts", label: "render", target: "home.ejs", line: 10 },
    ];
    const selected = selectTopFlowEdges(mixed, 6);
    assert.equal(selected.length, 6);
    assert.ok(selected.some((e) => e.kind === "render"), "must preserve render edge when both route and render exist");
  });

  it("includes Module edges: and Flow edges: in end-to-end batch_search(type: 'map') and respects tight maxChars budgets", async () => {
    invalidateModuleGraphCaches();
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-map-c4-"));
    try {
      await fs.mkdir(path.join(base, "packages", "api", "src"), { recursive: true });
      await fs.mkdir(path.join(base, "packages", "core", "src"), { recursive: true });
      await fs.mkdir(path.join(base, "packages", "web", "src"), { recursive: true });

      await fs.writeFile(
        path.join(base, "packages", "core", "src", "types.ts"),
        "export interface Order { id: string; total: number; }\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(base, "packages", "core", "src", "service.ts"),
        [
          'import type { Order } from "./types.js";',
          "export function createOrder(total: number): Order {",
          '  return { id: "ord-1", total };',
          "}",
          "export function listOrders(): Order[] { return []; }",
        ].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        path.join(base, "packages", "api", "src", "handlers.ts"),
        [
          'import { createOrder, listOrders } from "../../core/src/service.js";',
          'import type { Order } from "../../core/src/types.js";',
          "export function handleCreateOrder(): Order { return createOrder(42); }",
          "export function handleListOrders(): Order[] { return listOrders(); }",
        ].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        path.join(base, "packages", "api", "src", "routes.ts"),
        [
          'import { handleCreateOrder, handleListOrders } from "./handlers.js";',
          'import type { Order } from "../../core/src/types.js";',
          "export function mountRoutes(router: { get: Function; post: Function }, res: { render: Function }): Order[] {",
          '  router.get("/api/orders", handleListOrders);',
          '  router.post("/api/orders", handleCreateOrder);',
          '  res.render("orders/dashboard");',
          "  return handleListOrders();",
          "}",
        ].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        path.join(base, "packages", "web", "src", "router.ts"),
        [
          'import type { Order } from "../../core/src/types.js";',
          "export const webRoutes: Array<{ path: string; component: unknown; sample?: Order }> = [",
          '  { path: "/orders", component: () => import("./OrdersView.vue") },',
          "];",
        ].join("\n"),
        "utf8",
      );

      // Full budget: both Module edges: and Flow edges: appear with exact rollup counts
      const res = await runBatchSearch({
        cwd: base,
        queries: [{ type: "map", pattern: "*" }],
      });
      assert.equal(res.isError, false, res.text);
      assert.match(res.text, /Module edges:/);
      // packages/api has 3 cross-module edges to packages/core (handlers->service, handlers->types, routes->types)
      // intra-module edge routes->handlers is excluded!
      assert.match(res.text, /packages\/api -> packages\/core \(x3\)/);
      assert.match(res.text, /packages\/web -> packages\/core \(x1\)/);
      assert.doesNotMatch(res.text, /packages\/api -> packages\/api/);
      assert.doesNotMatch(res.text, /packages\/core -> packages\/core/);

      assert.match(res.text, /Flow edges:/);
      assert.match(res.text, /GET \/api\/orders -> handleListOrders \(packages\/api\/src\/routes\.ts:4\)/);
      assert.match(res.text, /POST \/api\/orders -> handleCreateOrder \(packages\/api\/src\/routes\.ts:5\)/);
      assert.match(res.text, /render -> orders\/dashboard \(packages\/api\/src\/routes\.ts:6\)/);
      assert.match(res.text, /component -> \.\/OrdersView\.vue \(packages\/web\/src\/router\.ts:3\)/);

      // Tight maxChars budget: stays strictly within budget without error
      const tight = await runBatchSearch({
        cwd: base,
        maxChars: 900,
        queries: [{ type: "map", pattern: "*" }],
      });
      assert.equal(tight.isError, false, tight.text);
      assert.ok(tight.text.length <= 900, `Expected <= 900 chars, got ${tight.text.length}:\n${tight.text}`);
      assert.match(tight.text, /Module edges:/);
      assert.match(tight.text, /Flow edges:/);
    } finally {
      invalidateModuleGraphCaches();
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});
