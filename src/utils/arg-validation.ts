export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function describeValueType(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return `array (len=${value.length})`;
  if (typeof value === "boolean") return `boolean (${String(value)})`;
  if (typeof value === "number") return `number (${String(value)})`;
  if (typeof value === "string") return `string (len=${value.length})`;
  return typeof value;
}

export type ParsedArrayResult =
  | { ok: true; value: unknown[] }
  | { ok: false; kind: "corrupted_literal"; detail: string; value: boolean | null }
  | {
      ok: false;
      kind: "missing" | "invalid_json" | "wrong_type";
      detail: string;
    };

/**
 * Accept a native JSON array or a stringified JSON array (some tool wrappers
 * stringify nested array arguments). Distinguish malformed JSON strings and
 * stringified boolean/null corruption from plain type mismatches.
 */
export function parseMaybeJsonArray(value: unknown): ParsedArrayResult {
  if (value === undefined) {
    return { ok: false, kind: "missing", detail: "undefined" };
  }
  if (Array.isArray(value)) {
    return { ok: true, value };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return { ok: false, kind: "wrong_type", detail: "empty string" };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
      if (parsed === null || typeof parsed === "boolean") {
        return {
          ok: false,
          kind: "corrupted_literal",
          detail: describeValueType(parsed),
          value: parsed,
        };
      }
      return {
        ok: false,
        kind: "invalid_json",
        detail: `decoded to ${describeValueType(parsed)} instead of a JSON array`,
      };
    } catch (err) {
      return {
        ok: false,
        kind: "invalid_json",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return {
    ok: false,
    kind: "wrong_type",
    detail: describeValueType(value),
  };
}

/**
 * Accept a native array, a stringified JSON array, or a bare non-empty string
 * (wrapped into a single-element array). Never coerces corrupted boolean/null
 * literals, malformed JSON fragments starting with `[` or `{`, valid non-array
 * JSON values (e.g. `{}`, `123`), markdown fences, or multiline strings.
 */
export function parseMaybeStringOrJsonArray(value: unknown): ParsedArrayResult {
  const parsed = parseMaybeJsonArray(value);
  if (parsed.ok || parsed.kind === "corrupted_literal" || parsed.kind === "missing") {
    return parsed;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return parsed;
    }
    if (
      trimmed.startsWith("[") ||
      trimmed.startsWith("{") ||
      trimmed.startsWith("```") ||
      /[\r\n]/.test(trimmed)
    ) {
      return parsed;
    }
    if (parsed.kind === "invalid_json" && parsed.detail.startsWith("decoded to ")) {
      return parsed;
    }
    return { ok: true, value: [trimmed] };
  }
  return parsed;
}

export const TOOL_VALIDATION_EXAMPLES = {
  batch_search: '{"queries":[{"type":"text","pattern":"foo","path":"src"}]}',
  apply_edits:
    '{"edits":[{"path":"src/app.ts","hunks":[{"target":"old","replacement":"new"}]}]}',
  read_slices: '{"outlines":["src/app.ts"],"lineRanges":["src/app.ts:1-60"]}',
  read_slices_line_range: '{"lineRanges":["src/app.ts:1-60"]}',
  read_slices_symbols: '{"symbols":["src/app.ts::main,MyClass.run"]}',
  quick_outline: '{"paths":["src/app.ts"]}',
  run_checks: '{"commands":[{"name":"test","command":"npm test"}]}',
} as const;

export function withValidationExample(message: string, exampleJson: string): string {
  return `${message}\nExample: ${exampleJson}`;
}

export interface CorruptedItem {
  label: string;
  value: unknown;
  expected?: string;
}

export function formatCorruptedArrayError(options: {
  header: string;
  toolName: string;
  items: CorruptedItem[];
  fallbackAdvice: string;
}): string {
  const details = options.items
    .slice(0, 8)
    .map(
      (item) =>
        `- ${item.label}: received ${describeValueType(item.value)} instead of ${item.expected ?? "an object"}`,
    );
  if (options.items.length > 8) {
    details.push(`- ... (+${options.items.length - 8} more corrupted entries)`);
  }
  return [
    `${options.header}: nested argument serialization corruption detected in call_mcp_tool.`,
    ...details,
    "",
    `Hint: untyped call_mcp_tool Arguments can occasionally collapse nested objects/arrays into booleans, null, or an empty array. Do NOT retry the same ${options.toolName} payload — ${options.fallbackAdvice}`,
  ].join("\n");
}

/**
 * Benign stray meta fields frequently injected by LLM tool callers/hosts.
 * Stripped before tool validation when not declared in the tool's inputSchema.
 */
export const BENIGN_LLM_META_FIELDS: ReadonlySet<string> = new Set([
  "explanation",
  "reasoning",
  "thought",
  "rationale",
  "toolSummary",
  "tool_summary",
]);

/**
 * Tolerates common LLM argument quirks before tool validation:
 * 1. Strips benign stray meta fields not declared in `inputSchema.properties`.
 * 2. Auto-coerces valid JSON-stringified array/object values when the schema
 *    property declares `type: "array"` or `type: "object"`. Invalid JSON or
 *    mismatched decoded types are left untouched so tool-specific error
 *    messages and string-mode compatibility remain intact.
 */
export function sanitizeToolArguments(
  args: Record<string, unknown>,
  inputSchema?: Record<string, unknown>,
): Record<string, unknown> {
  const properties =
    inputSchema && isPlainObject(inputSchema.properties)
      ? (inputSchema.properties as Record<string, unknown>)
      : null;

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(args)) {
    const hasSchemaProp =
      properties !== null && Object.prototype.hasOwnProperty.call(properties, key);
    if (BENIGN_LLM_META_FIELDS.has(key) && !hasSchemaProp) {
      continue;
    }

    if (hasSchemaProp && typeof val === "string") {
      const propSchema = properties[key];
      const expectedType = isPlainObject(propSchema) ? propSchema.type : undefined;
      if (expectedType === "array" || expectedType === "object") {
        const trimmed = val.trim();
        if (
          (expectedType === "array" && trimmed.startsWith("[")) ||
          (expectedType === "object" && trimmed.startsWith("{"))
        ) {
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (expectedType === "array" && Array.isArray(parsed)) {
              out[key] = parsed;
              continue;
            }
            if (expectedType === "object" && isPlainObject(parsed)) {
              out[key] = parsed;
              continue;
            }
          } catch {
            // Leave malformed JSON untouched so downstream validation reports a clear error
          }
        }
      }
    }

    out[key] = val;
  }
  return out;
}

const BATCH_SEARCH_OUTPUT_MODE_TYPES = new Set([
  "count",
  "files_with_matches",
  "content",
]);
const BATCH_SEARCH_REGEX_META_RE = /[\\^$*+?.()|[\]{}]/;

/**
 * Narrow pure coercion for common `batch_search` schema mix-ups sent by CLI / lazy /
 * non-validating hosts:
 * - `type` in `["count", "files_with_matches", "content"]` -> moved to `outputMode` (if unset)
 *   and `type` inferred as `"regex"` (if pattern contains regex metacharacters) or `"text"`.
 * - `outputMode === "glob"` -> `type = "glob"` and `outputMode` removed.
 * - stray numeric `queries[i].maxChars` -> hoisted to top-level `maxChars` (if unset)
 *   and removed from the query object.
 *
 * Never mutates the caller's object or arrays in place.
 */
export function coerceBatchSearchArgs<T>(rawArgs: T): T {
  if (!isPlainObject(rawArgs)) {
    return rawArgs;
  }

  const parsedQueries = parseMaybeJsonArray(rawArgs.queries);
  if (!parsedQueries.ok) {
    return rawArgs;
  }

  const rawQueries = parsedQueries.value;
  let queriesChanged = false;
  let hoistedMaxChars: number | undefined;
  const hasTopLevelMaxChars = rawArgs.maxChars !== undefined;

  const nextQueries = rawQueries.map((item) => {
    if (!isPlainObject(item)) {
      return item;
    }

    const rawType = item.type;
    const hasSwappedType =
      typeof rawType === "string" && BATCH_SEARCH_OUTPUT_MODE_TYPES.has(rawType);
    const hasGlobOutputMode = item.outputMode === "glob";
    const hasStrayMaxChars =
      Object.hasOwn(item, "maxChars") &&
      typeof item.maxChars === "number" &&
      Number.isFinite(item.maxChars);

    if (!hasSwappedType && !hasGlobOutputMode && !hasStrayMaxChars) {
      return item;
    }

    queriesChanged = true;
    const cloned: Record<string, unknown> = { ...item };

    if (hasSwappedType) {
      if (cloned.outputMode === undefined) {
        cloned.outputMode = rawType;
      }
      const pattern = typeof cloned.pattern === "string" ? cloned.pattern : "";
      cloned.type = BATCH_SEARCH_REGEX_META_RE.test(pattern) ? "regex" : "text";
    }

    if (cloned.outputMode === "glob") {
      cloned.type = "glob";
      delete cloned.outputMode;
    }

    if (hasStrayMaxChars) {
      if (!hasTopLevelMaxChars && hoistedMaxChars === undefined) {
        hoistedMaxChars = item.maxChars as number;
      }
      delete cloned.maxChars;
    }

    return cloned;
  });

  if (!queriesChanged) {
    return rawArgs;
  }

  const coerced: Record<string, unknown> = {
    ...rawArgs,
    queries: nextQueries,
  };
  if (!hasTopLevelMaxChars && hoistedMaxChars !== undefined) {
    coerced.maxChars = hoistedMaxChars;
  }
  return coerced as T;
}
