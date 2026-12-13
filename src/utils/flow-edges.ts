import path from "node:path";

export type FlowEdgeKind = "route" | "render";

export interface FlowEdge {
  kind: FlowEdgeKind;
  sourceFile: string;
  label: string;
  target: string;
  line: number;
}

export const MAX_FLOW_EDGES = 12;
export const MAX_FLOW_EDGES_PER_FILE = 6;
export const MAX_FLOW_EDGE_FILE_BYTES = 256 * 1024;
const MAX_FLOW_EDGE_LINE_CHARS = 512;

const JS_TS_WEB_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
  ".svelte",
  ".astro",
]);
const PY_EXTS = new Set([".py", ".pyi"]);
const GO_EXTS = new Set([".go"]);

const JS_ROUTE_GATES = [".get(", ".post(", ".put(", ".delete(", ".patch(", ".all("] as const;
const PY_ROUTE_GATES = [
  ".get(",
  ".post(",
  ".put(",
  ".delete(",
  ".patch(",
  ".route(",
  ".api_route(",
  "path(",
  "re_path(",
  "url(",
  "add_url_rule(",
] as const;
const GO_ROUTE_GATES = [
  "HandleFunc(",
  ".Get(",
  ".Post(",
  ".Put(",
  ".Delete(",
  ".Patch(",
  ".GET(",
  ".POST(",
  ".PUT(",
  ".DELETE(",
  ".PATCH(",
] as const;
const JS_RENDER_GATES = ["render(", ".view(", "component:"] as const;
const PY_RENDER_GATES = ["render_template(", "render_to_response(", "render("] as const;

const ROUTER_RECEIVER_EXACT = new Set([
  "app",
  "router",
  "api",
  "server",
  "route",
  "routes",
  "r",
  "e",
  "g",
  "mux",
  "fastify",
  "koa",
  "hono",
  "fiber",
  "chi",
  "echo",
  "gin",
  "bp",
  "blueprint",
  "v1",
  "v2",
  "subrouter",
  "group",
]);

const NON_ROUTER_RECEIVER_EXACT = new Set([
  "map",
  "dict",
  "cache",
  "store",
  "config",
  "env",
  "headers",
  "params",
  "query",
  "cookies",
  "session",
  "storage",
  "formdata",
  "searchparams",
  "urlsearchparams",
  "axios",
  "http",
  "https",
  "fetch",
  "client",
  "got",
  "ky",
  "request",
  "superagent",
  "prisma",
  "redis",
  "knex",
  "db",
  "apiclient",
  "httpclient",
]);

const ROUTER_RECEIVER_SUFFIX_RE =
  /(?:router|routes|route|app|api|server|mux|group|blueprint|hono|fastify|koa)$/i;

const HANDLER_SKIP = new Set([
  "function",
  "async",
  "await",
  "require",
  "express",
  "lambda",
  "self",
  "cls",
  "this",
  "new",
  "render",
  "redirect",
  "next",
  "true",
  "false",
  "null",
  "undefined",
  "none",
  "include",
  "func",
]);

const CLEAN_HANDLER_RE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,120}$/;

// Bounded single-line regexes (linear-time safe: no nested quantifiers)
const ROUTE_CALL_HEAD_RE =
  /\b([A-Za-z_$][A-Za-z0-9_$]{0,48})\s*\.\s*(get|post|put|delete|patch|all)\s*\(\s*(['"`])([^'"`\r\n]{1,200})\3\s*,/i;

const PY_DECORATOR_ROUTE_RE =
  /^@[A-Za-z_][A-Za-z0-9_.]{0,80}\.(get|post|put|delete|patch|route|api_route)\s*\(\s*r?(['"])([^'"\r\n]{1,200})\2/i;
const PY_METHODS_RE = /\bmethods\s*=\s*[\[(]\s*['"]([A-Za-z]{3,7})['"]/;
const PY_DEF_RE = /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]{0,120})\s*\(/;

const DJANGO_ROUTE_RE =
  /(?:^|[^.\w$])(?:re_path|path|url)\s*\(\s*r?(['"])([^'"\r\n]{0,200})\1\s*,\s*([A-Za-z_][A-Za-z0-9_.]{0,120})(?:\s*\(\s*\))?/;

const FLASK_ADD_URL_RE =
  /\.add_url_rule\s*\(\s*(['"])([^'"\r\n]{1,200})\1[^)\r\n]{0,160}?\bview_func\s*=\s*([A-Za-z_][A-Za-z0-9_.]{0,120})/;

const GO_HANDLE_FUNC_RE =
  /\bHandleFunc\s*\(\s*(["`])([^"`\r\n]{1,200})\1\s*,\s*([A-Za-z_][A-Za-z0-9_.]{0,120})\s*\)/;
const GO_VERB_PREFIX_RE = /^(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+/;

const JS_RES_RENDER_RE =
  /\b(?:res|response|reply|ctx)\s*\.\s*(?:render|view)\s*\(\s*(['"`])([^'"`\r\n]{1,200})\1/;

const JS_LAZY_COMPONENT_RE =
  /\bcomponent\s*:\s*(?:(?:React\.)?lazy\s*\(\s*)?(?:async\s*)?\(\s*\)\s*=>\s*import\s*\(\s*(?:\/\*[^*]{0,120}\*\/\s*)?(['"`])([^'"`\r\n]{1,200})\1\s*\)/;

const PY_RENDER_TEMPLATE_RE =
  /\b(?:render_template|render_to_response)\s*\(\s*(['"])([^'"\r\n]{1,200})\1/;

const PY_DJANGO_RENDER_RE =
  /\brender\s*\(\s*[A-Za-z_][A-Za-z0-9_.]{0,60}\s*,\s*(['"])([^'"\r\n]{1,200})\1/;

const SAFE_VIEW_NAME_RE = /^[A-Za-z0-9_./@-]{1,200}$/;

const TEMPLATE_EXTS = [
  ".html",
  ".htm",
  ".jinja",
  ".jinja2",
  ".j2",
  ".twig",
  ".ejs",
  ".erb",
  ".hbs",
  ".handlebars",
  ".mustache",
  ".pug",
  ".jade",
  ".njk",
  ".liquid",
  ".vue",
  ".svelte",
  ".astro",
  ".tpl",
  ".tmpl",
  ".haml",
  ".slim",
] as const;

function containsAny(haystack: string, needles: readonly string[]): boolean {
  for (let i = 0; i < needles.length; i++) {
    if (haystack.includes(needles[i]!)) return true;
  }
  return false;
}

function isRouterReceiver(name: string): boolean {
  const lower = name.toLowerCase();
  if (NON_ROUTER_RECEIVER_EXACT.has(lower)) return false;
  if (ROUTER_RECEIVER_EXACT.has(lower)) return true;
  return ROUTER_RECEIVER_SUFFIX_RE.test(name);
}

function isValidHandlerName(candidate: string): boolean {
  if (!CLEAN_HANDLER_RE.test(candidate)) return false;
  const parts = candidate.split(".");
  for (const part of parts) {
    if (!part) return false;
  }
  const first = parts[0]!.toLowerCase();
  const last = parts[parts.length - 1]!.toLowerCase();
  return !HANDLER_SKIP.has(first) && !HANDLER_SKIP.has(last);
}

function looksLikeTemplate(val: string, requireTemplateSignal: boolean): boolean {
  if (!SAFE_VIEW_NAME_RE.test(val)) return false;
  if (!requireTemplateSignal) return true;
  const low = val.toLowerCase();
  for (let i = 0; i < TEMPLATE_EXTS.length; i++) {
    if (low.endsWith(TEMPLATE_EXTS[i]!)) return true;
  }
  return val.includes("/") && val.includes(".");
}

/**
 * Extracts top-level comma-separated arguments starting right after the comma
 * following the route path in a single-line route registration call.
 */
function extractFinalCallArg(line: string, startIdx: number): string | null {
  let parenDepth = 1;
  let braceDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  let argStart = startIdx;
  const args: string[] = [];

  for (let i = startIdx; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        const seg = line.slice(argStart, i).trim();
        if (seg) args.push(seg);
        return args.length > 0 ? args[args.length - 1]! : null;
      }
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth > 0) braceDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      if (bracketDepth > 0) bracketDepth -= 1;
    } else if (ch === "," && parenDepth === 1 && braceDepth === 0 && bracketDepth === 0) {
      const seg = line.slice(argStart, i).trim();
      if (seg) args.push(seg);
      argStart = i + 1;
    }
  }

  // Handle single-line prefix of a multiline call when no unclosed inner group exists
  if (parenDepth === 1 && braceDepth === 0 && bracketDepth === 0 && !quote) {
    const seg = line.slice(argStart).trim();
    if (seg) args.push(seg);
    return args.length > 0 ? args[args.length - 1]! : null;
  }
  return null;
}

/**
 * Cheap substring pre-gate so non-routing / non-rendering files skip line splitting and regexes.
 */
export function hasFlowEdgeCandidate(content: string, ext = ""): boolean {
  const normExt = ext.toLowerCase();
  const isJs = !normExt || JS_TS_WEB_EXTS.has(normExt);
  const isPy = !normExt || PY_EXTS.has(normExt);
  const isGo = !normExt || GO_EXTS.has(normExt);

  if (isJs && (containsAny(content, JS_ROUTE_GATES) || containsAny(content, JS_RENDER_GATES))) {
    return true;
  }
  if (isPy && (containsAny(content, PY_ROUTE_GATES) || containsAny(content, PY_RENDER_GATES))) {
    return true;
  }
  if (isGo && containsAny(content, GO_ROUTE_GATES)) {
    return true;
  }
  return false;
}

export function extractFlowEdgesFromContent(
  content: string,
  sourceFile: string,
  options?: { maxEdges?: number },
): FlowEdge[] {
  const normFile = sourceFile.replace(/\\/g, "/");
  const ext = path.posix.extname(normFile).toLowerCase();
  if (!content || !hasFlowEdgeCandidate(content, ext)) return [];

  const maxEdges = Math.max(1, options?.maxEdges ?? MAX_FLOW_EDGES_PER_FILE);
  const isJs = !ext || JS_TS_WEB_EXTS.has(ext);
  const isPy = !ext || PY_EXTS.has(ext);
  const isGo = !ext || GO_EXTS.has(ext);

  const hasJsRoute = isJs && containsAny(content, JS_ROUTE_GATES);
  const hasJsRender = isJs && containsAny(content, JS_RENDER_GATES);
  const hasPyRoute = isPy && containsAny(content, PY_ROUTE_GATES);
  const hasPyRender = isPy && containsAny(content, PY_RENDER_GATES);
  const hasGoRoute = isGo && containsAny(content, GO_ROUTE_GATES);

  const lines = content.split(/\r?\n/);
  const out: FlowEdge[] = [];
  const seen = new Set<string>();

  const pushEdge = (kind: FlowEdgeKind, label: string, target: string, line: number): boolean => {
    const key = `${kind}\0${normFile}\0${label}\0${target}`;
    if (seen.has(key)) return out.length >= maxEdges;
    seen.add(key);
    out.push({ kind, sourceFile: normFile, label, target, line });
    return out.length >= maxEdges;
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (rawLine.length === 0 || rawLine.length > MAX_FLOW_EDGE_LINE_CHARS) continue;
    const trimmed = rawLine.trim();
    if (
      !trimmed ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("*")
    ) {
      continue;
    }

    // 1. Express / Fastify / Hono / Koa / Go chi/gin/echo `.get("/x", handler)`
    if (
      (hasJsRoute && containsAny(trimmed, JS_ROUTE_GATES)) ||
      (hasGoRoute && containsAny(trimmed, GO_ROUTE_GATES))
    ) {
      if (hasGoRoute && trimmed.includes("HandleFunc(")) {
        const gm = GO_HANDLE_FUNC_RE.exec(trimmed);
        if (gm) {
          const routePath = gm[2]!;
          const handler = gm[3]!;
          if (isValidHandlerName(handler)) {
            const label = GO_VERB_PREFIX_RE.test(routePath) ? routePath : `HANDLE ${routePath}`;
            if (pushEdge("route", label, handler, i + 1)) break;
          }
        }
      }
      const rm = ROUTE_CALL_HEAD_RE.exec(trimmed);
      if (rm) {
        const receiver = rm[1]!;
        const verb = rm[2]!.toUpperCase();
        const routePath = rm[4]!;
        if (isRouterReceiver(receiver) && (routePath.startsWith("/") || routePath === "*")) {
          const finalArg = extractFinalCallArg(trimmed, rm.index + rm[0].length);
          if (finalArg && isValidHandlerName(finalArg)) {
            if (pushEdge("route", `${verb} ${routePath}`, finalArg, i + 1)) break;
          }
        }
      }
    }

    // 2. Python FastAPI / Flask decorators + Django `path()` + Flask `add_url_rule()`
    if (hasPyRoute) {
      if (trimmed.startsWith("@") && containsAny(trimmed, PY_ROUTE_GATES)) {
        const dm = PY_DECORATOR_ROUTE_RE.exec(trimmed);
        if (dm) {
          const rawVerb = dm[1]!.toLowerCase();
          const routePath = dm[3]!;
          let verb = rawVerb.toUpperCase();
          if (rawVerb === "route" || rawVerb === "api_route") {
            const mm = PY_METHODS_RE.exec(trimmed);
            verb = mm ? mm[1]!.toUpperCase() : "ROUTE";
          }
          let handler: string | null = null;
          const limit = Math.min(lines.length, i + 6);
          for (let j = i + 1; j < limit; j++) {
            const nextTrim = lines[j]!.trim();
            if (!nextTrim || nextTrim.startsWith("#") || nextTrim.startsWith("@")) continue;
            const fnm = PY_DEF_RE.exec(lines[j]!);
            if (fnm) handler = fnm[1]!;
            break;
          }
          if (handler && isValidHandlerName(handler)) {
            if (pushEdge("route", `${verb} ${routePath}`, handler, i + 1)) break;
          }
        }
      } else if (
        trimmed.includes("path(") ||
        trimmed.includes("re_path(") ||
        trimmed.includes("url(")
      ) {
        const dj = DJANGO_ROUTE_RE.exec(trimmed);
        if (dj) {
          const routePath = dj[2]!;
          let handler = dj[3]!;
          if (handler.endsWith(".as_view")) {
            handler = handler.slice(0, -".as_view".length);
          }
          if (isValidHandlerName(handler)) {
            if (pushEdge("route", `PATH ${routePath || "/"}`, handler, i + 1)) break;
          }
        }
      } else if (trimmed.includes("add_url_rule(")) {
        const fl = FLASK_ADD_URL_RE.exec(trimmed);
        if (fl) {
          const routePath = fl[2]!;
          const handler = fl[3]!;
          if (isValidHandlerName(handler)) {
            if (pushEdge("route", `ROUTE ${routePath}`, handler, i + 1)) break;
          }
        }
      }
    }

    // 3. JS / TS / Vue / React render -> view / lazy component
    if (hasJsRender) {
      if (trimmed.includes("render(") || trimmed.includes(".view(")) {
        const vm = JS_RES_RENDER_RE.exec(trimmed);
        if (vm && looksLikeTemplate(vm[2]!, false)) {
          if (pushEdge("render", "render", vm[2]!, i + 1)) break;
        }
      }
      if (trimmed.includes("component:") && trimmed.includes("import(")) {
        const lm = JS_LAZY_COMPONENT_RE.exec(trimmed);
        if (lm) {
          if (pushEdge("render", "component", lm[2]!, i + 1)) break;
        }
      }
    }

    // 4. Python Flask / Django render_template / render(req, "x.html")
    if (hasPyRender) {
      if (trimmed.includes("render_template(") || trimmed.includes("render_to_response(")) {
        const tm = PY_RENDER_TEMPLATE_RE.exec(trimmed);
        if (tm && looksLikeTemplate(tm[2]!, false)) {
          if (pushEdge("render", "render", tm[2]!, i + 1)) break;
        }
      } else if (trimmed.includes("render(")) {
        const dr = PY_DJANGO_RENDER_RE.exec(trimmed);
        if (dr && looksLikeTemplate(dr[2]!, true)) {
          if (pushEdge("render", "render", dr[2]!, i + 1)) break;
        }
      }
    }
  }

  return out;
}

/**
 * Selects up to `maxEdges` flow edges while preserving relative order and ensuring
 * both `route` and `render` edges are represented when both kinds are present.
 */
export function selectTopFlowEdges(
  edges: readonly FlowEdge[],
  maxEdges = 6,
): FlowEdge[] {
  if (edges.length <= maxEdges) return [...edges];
  const routes: number[] = [];
  const renders: number[] = [];
  for (let i = 0; i < edges.length; i++) {
    if (edges[i]!.kind === "route") routes.push(i);
    else renders.push(i);
  }
  if (routes.length === 0 || renders.length === 0) {
    return edges.slice(0, maxEdges);
  }
  const renderQuota = Math.min(renders.length, Math.max(1, Math.min(2, Math.floor(maxEdges / 3))));
  const routeQuota = Math.min(routes.length, maxEdges - renderQuota);
  const chosenIdx = new Set<number>([
    ...routes.slice(0, routeQuota),
    ...renders.slice(0, renderQuota),
  ]);
  for (let i = 0; i < edges.length && chosenIdx.size < maxEdges; i++) {
    chosenIdx.add(i);
  }
  return [...chosenIdx]
    .sort((a, b) => a - b)
    .map((idx) => edges[idx]!);
}
