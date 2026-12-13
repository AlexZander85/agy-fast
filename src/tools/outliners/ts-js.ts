import path from "node:path";
import type * as ts from "typescript";
import {
  isTsAstDisabled,
  loadWorkspaceTypeScript,
  type TypeScriptModule,
} from "../../utils/ts-ast-loader.js";
import { findBraceBlockEnd, scanBracesOnLine } from "./brace-scanner.js";
import type { ScanState, SymbolEntry } from "./types.js";

export interface TsJsOutlineOptions {
  filePath?: string;
  workspaceRoot?: string;
}

const TS_AST_EXTS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const MAX_TS_AST_CHARS = 512_000;
const TS_AST_COMPONENT_WRAPPER_RE =
  /^(?:(?:React\.)?(?:memo|forwardRef|lazy)|defineComponent|defineAsyncComponent|observer)$/;
const TS_AST_STATE_CONFIG_WRAPPER_RE =
  /^(?:(?:React\.)?createContext|defineStore|createStore|defineConfig|createSlice|createAsyncThunk)$/;
const TS_AST_ROUTE_RECEIVERS = new Set(["app", "router", "server", "fastify"]);
const TS_AST_ROUTE_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "route"]);
const TS_AST_SUITE_NAMES = new Set(["describe", "suite"]);
const TS_AST_TEST_NAMES = new Set(["it", "test"]);
const TS_AST_TEST_MODIFIERS = new Set(["only", "skip"]);

function skipBalancedTypeParams(
  lines: string[],
  startLineIdx: number,
  startCol: number,
  maxLines = 6,
): { lineIdx: number; col: number } | null {
  const firstLine = lines[startLineIdx] ?? "";
  let i = startCol;
  while (i < firstLine.length && /\s/.test(firstLine[i]!)) i++;
  if (firstLine[i] !== "<") {
    return { lineIdx: startLineIdx, col: i };
  }

  let angleDepth = 0;
  let parenDepth = 0;
  let quote: "'" | '"' | "`" | null = null;
  const limitLine = Math.min(lines.length - 1, startLineIdx + maxLines);

  for (let ln = startLineIdx; ln <= limitLine; ln++) {
    const text = lines[ln] ?? "";
    const fromCol = ln === startLineIdx ? i : 0;
    for (let c = fromCol; c < text.length; c++) {
      const ch = text[c]!;
      const prev = c > 0 ? text[c - 1] : "";
      if (quote) {
        if (ch === "\\") {
          c++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "/" && text[c + 1] === "/") break;
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === "<") {
        angleDepth++;
      } else if (ch === ">" && prev !== "=") {
        angleDepth--;
        if (angleDepth === 0 && parenDepth === 0) {
          return { lineIdx: ln, col: c + 1 };
        }
      }
    }
  }
  return null;
}

function findTypeAliasEqualsPos(
  lines: string[],
  startIdx: number,
): { lineIdx: number; col: number } | null {
  const firstLine = lines[startIdx] ?? "";
  const headMatch = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/.exec(
    firstLine,
  );
  if (!headMatch) return null;
  const afterGenerics = skipBalancedTypeParams(
    lines,
    startIdx,
    headMatch[0].length,
  );
  if (!afterGenerics) return null;

  const limitLine = Math.min(lines.length - 1, afterGenerics.lineIdx + 2);
  for (let ln = afterGenerics.lineIdx; ln <= limitLine; ln++) {
    const text = lines[ln] ?? "";
    let col = ln === afterGenerics.lineIdx ? afterGenerics.col : 0;
    while (col < text.length && /\s/.test(text[col]!)) col++;
    if (col < text.length) {
      if (text[col] === "=" && text[col + 1] !== ">") {
        return { lineIdx: ln, col };
      }
      return null;
    }
  }
  return null;
}

function findTypeAliasEnd(lines: string[], startIdx: number): number {
  const eqPos = findTypeAliasEqualsPos(lines, startIdx);
  const eqLineIdx = eqPos ? eqPos.lineIdx : startIdx;
  const eqLine = lines[eqLineIdx] ?? "";
  const rhs = eqPos ? eqLine.slice(eqPos.col + 1) : eqLine;
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  const firstScan = scanBracesOnLine(rhs, state, "js");
  if (firstScan.open > firstScan.close) {
    return findBraceBlockEnd(lines, eqLineIdx, "js");
  }
  if (firstScan.endsWithSemi && firstScan.openParen <= firstScan.closeParen) {
    return eqLineIdx + 1;
  }

  // Handle multiline union/intersection/mapped types without braces (including semi: false style)
  let endIdx = eqLineIdx;
  let parenBal = firstScan.openParen - firstScan.closeParen;
  let prevLast = firstScan.lastCodeChar;
  const maxScan = Math.min(lines.length - 1, startIdx + 40);
  while (endIdx < maxScan) {
    const nextLine = lines[endIdx + 1] ?? "";
    const nextTrim = nextLine.trim();
    if (!nextTrim) break;
    const isContinuation =
      parenBal > 0 ||
      prevLast === "=" ||
      prevLast === "|" ||
      prevLast === "&" ||
      prevLast === "?" ||
      prevLast === ":" ||
      /^[ \t]+(?:[|&?:]|\w+\s*\?*:)/.test(nextLine);
    if (!isContinuation) break;
    endIdx++;
    const scan = scanBracesOnLine(nextLine, state, "js");
    if (scan.open > scan.close) {
      return findBraceBlockEnd(lines, endIdx, "js");
    }
    parenBal += scan.openParen - scan.closeParen;
    prevLast = scan.lastCodeChar;
    if (scan.endsWithSemi && parenBal <= 0) break;
  }
  return endIdx + 1;
}

function findParenCallEnd(lines: string[], startIdx: number): number {
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  let seenParen = false;
  const maxScan = Math.min(lines.length, startIdx + 2000);
  for (let i = startIdx; i < maxScan; i++) {
    const { openParen } = scanBracesOnLine(lines[i]!, state, "js");
    if (openParen > 0) seenParen = true;
    if (seenParen && (state.parenDepth ?? 0) <= 0) {
      return i + 1;
    }
  }
  return startIdx + 1;
}

function findJsBalancedExprEnd(
  lines: string[],
  fromLineIdx: number,
  fromCol = 0,
): number {
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let seenOpen = false;
  const maxScan = Math.min(lines.length, fromLineIdx + 2000);

  for (let i = fromLineIdx; i < maxScan; i++) {
    const slice = i === fromLineIdx ? lines[i]!.slice(fromCol) : lines[i]!;
    const scan = scanBracesOnLine(slice, state, "js");
    if (scan.open > 0 || scan.openParen > 0 || scan.openBracket > 0) {
      seenOpen = true;
    }
    braceDepth += scan.open - scan.close;
    parenDepth += scan.openParen - scan.closeParen;
    bracketDepth += scan.openBracket - scan.closeBracket;
    if (seenOpen && braceDepth <= 0 && parenDepth <= 0 && bracketDepth <= 0) {
      return i + 1;
    }
  }

  return seenOpen ? Math.min(lines.length, maxScan) : fromLineIdx + 1;
}

function findConstAssignEq(line: string): { name: string; eqCol: number } | null {
  const m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/.exec(line);
  if (!m || !m[1]) return null;
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let quote: "'" | '"' | "`" | null = null;
  for (let k = m[0].length; k < line.length; k++) {
    const ch = line[k]!;
    const prev = k > 0 ? line[k - 1] : "";
    if (quote) {
      if (ch === "\\") {
        k++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && line[k + 1] === "/") break;
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "<") angle++;
    else if (ch === ">" && prev !== "=" && angle > 0) angle--;
    else if (
      ch === "=" &&
      prev !== "=" &&
      prev !== "!" &&
      line[k + 1] !== "=" &&
      line[k + 1] !== ">" &&
      angle === 0 &&
      paren === 0 &&
      brace === 0 &&
      bracket === 0
    ) {
      return { name: m[1], eqCol: k };
    }
  }
  return null;
}

const TS_COMPONENT_WRAPPER_RE =
  /^(?:(?:React\s*\.\s*)?(?:memo|forwardRef|lazy)|defineComponent|defineAsyncComponent|observer)\b/;
const TS_STATE_CONFIG_WRAPPER_RE =
  /^(?:(?:React\s*\.\s*)?createContext|defineStore|createStore|defineConfig|createSlice|createAsyncThunk)\b/;

function matchWrapperCallEnd(
  lines: string[],
  lineIdx: number,
  colAfterWrapper: number,
): number | null {
  const afterGen = skipBalancedTypeParams(lines, lineIdx, colAfterWrapper, 8);
  if (!afterGen) return null;
  for (let ln = afterGen.lineIdx; ln <= Math.min(lines.length - 1, afterGen.lineIdx + 2); ln++) {
    const text = lines[ln] ?? "";
    let c = ln === afterGen.lineIdx ? afterGen.col : 0;
    while (c < text.length && /\s/.test(text[c]!)) c++;
    if (c < text.length) {
      return text[c] === "(" ? findJsBalancedExprEnd(lines, ln, c) : null;
    }
  }
  return null;
}

function hasArrowOrBraceWithin(
  lines: string[],
  startIdx: number,
  maxLookahead = 12,
): { hasArrow: boolean; hasBrace: boolean } {
  const state: ScanState = { inBlockComment: false, templateExprStack: [], inBacktick: false };
  let parenDepth = 0;
  let seenParen = false;
  let hasArrow = false;
  const end = Math.min(lines.length, startIdx + maxLookahead);
  for (let i = startIdx; i < end; i++) {
    const line = lines[i]!;
    const { open, openParen, closeParen, endsWithSemi } = scanBracesOnLine(line, state, "js");
    if (openParen > 0) seenParen = true;
    parenDepth += openParen - closeParen;
    if (line.includes("=>")) hasArrow = true;
    if (open > 0 && (!seenParen || parenDepth <= 0)) {
      return { hasArrow, hasBrace: true };
    }
    if (seenParen && parenDepth <= 0 && endsWithSemi) {
      return { hasArrow, hasBrace: false };
    }
  }
  return { hasArrow, hasBrace: false };
}

function linesCharLength(lines: string[]): number {
  let total = Math.max(0, lines.length - 1);
  for (let i = 0; i < lines.length; i++) {
    total += lines[i]!.length;
  }
  return total;
}

function hasModifierKind(node: ts.Node, kind: ts.SyntaxKind): boolean {
  const mods = (node as { modifiers?: readonly ts.ModifierLike[] }).modifiers;
  return Array.isArray(mods) && mods.some((m) => m.kind === kind);
}

function unwrapTsExpression(tsMod: TypeScriptModule, expr: ts.Expression): ts.Expression {
  const SK = tsMod.SyntaxKind;
  let cur: ts.Expression = expr;
  for (let guard = 0; guard < 8; guard++) {
    if (cur.kind === SK.ParenthesizedExpression) {
      cur = (cur as ts.ParenthesizedExpression).expression;
    } else if (cur.kind === SK.AsExpression) {
      cur = (cur as ts.AsExpression).expression;
    } else if (
      SK.SatisfiesExpression !== undefined &&
      cur.kind === SK.SatisfiesExpression
    ) {
      cur = (cur as ts.SatisfiesExpression).expression;
    } else if (cur.kind === SK.TypeAssertionExpression) {
      cur = (cur as ts.TypeAssertion).expression;
    } else if (cur.kind === SK.NonNullExpression) {
      cur = (cur as ts.NonNullExpression).expression;
    } else {
      break;
    }
  }
  return cur;
}

function getTsPropertyNameText(
  tsMod: TypeScriptModule,
  name: ts.PropertyName,
  sf: ts.SourceFile,
): string | null {
  const SK = tsMod.SyntaxKind;
  if (
    name.kind === SK.Identifier ||
    name.kind === SK.PrivateIdentifier ||
    name.kind === SK.StringLiteral ||
    name.kind === SK.NumericLiteral ||
    name.kind === SK.NoSubstitutionTemplateLiteral
  ) {
    return (name as ts.Identifier | ts.PrivateIdentifier | ts.StringLiteral | ts.NumericLiteral).text;
  }
  if (name.kind === SK.ComputedPropertyName) {
    const raw = (name as ts.ComputedPropertyName).expression
      .getText(sf)
      .replace(/\s+/g, " ")
      .trim();
    return raw ? `[${raw.slice(0, 60)}]` : null;
  }
  return null;
}

function getTsCalleeName(tsMod: TypeScriptModule, expr: ts.Expression, depth = 0): string | null {
  if (depth > 4) return null;
  const SK = tsMod.SyntaxKind;
  if (expr.kind === SK.Identifier) {
    return (expr as ts.Identifier).text;
  }
  if (expr.kind === SK.PropertyAccessExpression) {
    const prop = expr as ts.PropertyAccessExpression;
    const left = getTsCalleeName(tsMod, prop.expression, depth + 1);
    return left ? `${left}.${prop.name.text}` : null;
  }
  return null;
}

function getTsStringArg(tsMod: TypeScriptModule, expr: ts.Expression | undefined): string | null {
  if (!expr) return null;
  const SK = tsMod.SyntaxKind;
  if (expr.kind === SK.StringLiteral || expr.kind === SK.NoSubstitutionTemplateLiteral) {
    return (expr as ts.StringLiteral).text;
  }
  return null;
}

function matchTestCallKind(
  callee: string | null,
): "suite" | "test" | null {
  if (!callee) return null;
  const dot = callee.indexOf(".");
  if (dot === -1) {
    if (TS_AST_SUITE_NAMES.has(callee)) return "suite";
    if (TS_AST_TEST_NAMES.has(callee)) return "test";
    return null;
  }
  const head = callee.slice(0, dot);
  const tail = callee.slice(dot + 1);
  if (!TS_AST_TEST_MODIFIERS.has(tail)) return null;
  if (TS_AST_SUITE_NAMES.has(head)) return "suite";
  if (TS_AST_TEST_NAMES.has(head)) return "test";
  return null;
}

function extractTsAstSymbols(
  tsMod: TypeScriptModule,
  filePath: string,
  ext: string,
  lines: string[],
): SymbolEntry[] | null {
  const content = lines.join("\n");
  const scriptKind = ext === ".tsx" ? tsMod.ScriptKind.TSX : tsMod.ScriptKind.TS;

  let sf: ts.SourceFile;
  try {
    sf = tsMod.createSourceFile(filePath, content, tsMod.ScriptTarget.Latest, true, scriptKind);
  } catch {
    return null;
  }

  const SK = tsMod.SyntaxKind;
  const symbols: SymbolEntry[] = [];

  const getSpan = (node: ts.Node): { startLine: number; endLine: number } => {
    const startPos = node.getStart(sf);
    const endPos = node.getEnd();
    const effectiveEnd = endPos > startPos ? endPos - 1 : startPos;
    const startLine = sf.getLineAndCharacterOfPosition(startPos).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(effectiveEnd).line + 1;
    return { startLine, endLine: Math.max(startLine, endLine) };
  };

  const extractClassMembers = (members: ts.NodeArray<ts.ClassElement>, depth: number): void => {
    for (const member of members) {
      if (member.kind === SK.MethodDeclaration) {
        const m = member as ts.MethodDeclaration;
        const name = getTsPropertyNameText(tsMod, m.name, sf);
        if (name) {
          symbols.push({ kind: "method", name, ...getSpan(m), depth });
        }
      } else if (member.kind === SK.Constructor) {
        symbols.push({ kind: "method", name: "constructor", ...getSpan(member), depth });
      } else if (member.kind === SK.GetAccessor) {
        const g = member as ts.GetAccessorDeclaration;
        const name = getTsPropertyNameText(tsMod, g.name, sf);
        if (name) {
          symbols.push({ kind: "getter", name, ...getSpan(g), depth });
        }
      } else if (member.kind === SK.SetAccessor) {
        const s = member as ts.SetAccessorDeclaration;
        const name = getTsPropertyNameText(tsMod, s.name, sf);
        if (name) {
          symbols.push({ kind: "setter", name, ...getSpan(s), depth });
        }
      } else if (member.kind === SK.PropertyDeclaration) {
        const prop = member as ts.PropertyDeclaration;
        if (!prop.initializer) continue;
        const init = unwrapTsExpression(tsMod, prop.initializer);
        if (init.kind === SK.ArrowFunction || init.kind === SK.FunctionExpression) {
          const name = getTsPropertyNameText(tsMod, prop.name, sf);
          if (name) {
            symbols.push({ kind: "method", name, ...getSpan(prop), depth });
          }
        }
      }
    }
  };

  const extractRoutesFromBlock = (body: ts.Block, depth: number): void => {
    for (const stmt of body.statements) {
      if (stmt.kind !== SK.ExpressionStatement) continue;
      const expr = (stmt as ts.ExpressionStatement).expression;
      if (expr.kind !== SK.CallExpression) continue;
      const call = expr as ts.CallExpression;
      if (call.expression.kind !== SK.PropertyAccessExpression) continue;
      const prop = call.expression as ts.PropertyAccessExpression;
      if (prop.expression.kind !== SK.Identifier) continue;
      const recv = (prop.expression as ts.Identifier).text;
      const method = prop.name.text;
      if (!TS_AST_ROUTE_RECEIVERS.has(recv) || !TS_AST_ROUTE_METHODS.has(method)) continue;
      const routePath = getTsStringArg(tsMod, call.arguments[0]);
      if (!routePath) continue;
      symbols.push({
        kind: "route",
        name: `${method.toUpperCase()} ${routePath}`,
        ...getSpan(stmt),
        depth,
      });
    }
  };

  const extractSuiteChildren = (call: ts.CallExpression, depth: number): void => {
    if (depth > 3) return;
    for (let idx = call.arguments.length - 1; idx >= 1; idx--) {
      const arg = call.arguments[idx];
      if (!arg) continue;
      if (arg.kind === SK.ArrowFunction || arg.kind === SK.FunctionExpression) {
        const fn = arg as ts.ArrowFunction | ts.FunctionExpression;
        if (fn.body.kind !== SK.Block) break;
        const block = fn.body as ts.Block;
        for (const inner of block.statements) {
          if (inner.kind !== SK.ExpressionStatement) continue;
          const expr = (inner as ts.ExpressionStatement).expression;
          if (expr.kind !== SK.CallExpression) continue;
          const innerCall = expr as ts.CallExpression;
          const callee = getTsCalleeName(tsMod, innerCall.expression);
          const testKind = matchTestCallKind(callee);
          if (!testKind) continue;
          const title = getTsStringArg(tsMod, innerCall.arguments[0]);
          if (!title) continue;
          symbols.push({
            kind: testKind,
            name: title.slice(0, 64),
            ...getSpan(inner),
            depth,
          });
          if (testKind === "suite") {
            extractSuiteChildren(innerCall, depth + 1);
          }
        }
        break;
      }
    }
  };

  const visitStatements = (statements: ts.NodeArray<ts.Statement>, depth: number): void => {
    for (const stmt of statements) {
      if (stmt.kind === SK.ClassDeclaration) {
        const cls = stmt as ts.ClassDeclaration;
        const name =
          cls.name?.text ?? (hasModifierKind(cls, SK.DefaultKeyword) ? "default" : null);
        if (name) {
          symbols.push({ kind: "class", name, ...getSpan(cls), depth });
          extractClassMembers(cls.members, depth + 1);
        }
      } else if (stmt.kind === SK.InterfaceDeclaration) {
        const iface = stmt as ts.InterfaceDeclaration;
        symbols.push({ kind: "interface", name: iface.name.text, ...getSpan(iface), depth });
      } else if (stmt.kind === SK.TypeAliasDeclaration) {
        const ta = stmt as ts.TypeAliasDeclaration;
        symbols.push({ kind: "type", name: ta.name.text, ...getSpan(ta), depth });
      } else if (stmt.kind === SK.EnumDeclaration) {
        const en = stmt as ts.EnumDeclaration;
        symbols.push({ kind: "enum", name: en.name.text, ...getSpan(en), depth });
      } else if (stmt.kind === SK.FunctionDeclaration) {
        const fn = stmt as ts.FunctionDeclaration;
        const name =
          fn.name?.text ?? (hasModifierKind(fn, SK.DefaultKeyword) ? "default" : null);
        if (name) {
          const span = getSpan(fn);
          symbols.push({ kind: "function", name, ...span, depth });
          if (depth === 0 && fn.body && span.endLine - span.startLine >= 40) {
            extractRoutesFromBlock(fn.body, depth + 1);
          }
        }
      } else if (stmt.kind === SK.ModuleDeclaration) {
        let cur = stmt as ts.ModuleDeclaration;
        const parts: string[] = [];
        while (true) {
          parts.push(cur.name.text);
          if (cur.body && cur.body.kind === SK.ModuleDeclaration) {
            cur = cur.body as ts.ModuleDeclaration;
          } else {
            break;
          }
        }
        const span = getSpan(stmt);
        symbols.push({ kind: "namespace", name: parts.join("."), ...span, depth });
        if (cur.body && cur.body.kind === SK.ModuleBlock) {
          visitStatements((cur.body as ts.ModuleBlock).statements, depth + 1);
        }
      } else if (stmt.kind === SK.VariableStatement) {
        const vs = stmt as ts.VariableStatement;
        const decls = vs.declarationList.declarations;
        const stmtSpan = getSpan(vs);
        for (const decl of decls) {
          if (decl.name.kind !== SK.Identifier || !decl.initializer) continue;
          const name = (decl.name as ts.Identifier).text;
          const init = unwrapTsExpression(tsMod, decl.initializer);
          const span = decls.length === 1 ? stmtSpan : getSpan(decl);
          if (init.kind === SK.ArrowFunction || init.kind === SK.FunctionExpression) {
            symbols.push({ kind: "function", name, ...span, depth });
            const fnBody = (init as ts.ArrowFunction | ts.FunctionExpression).body;
            if (depth === 0 && span.endLine - span.startLine >= 40 && fnBody.kind === SK.Block) {
              extractRoutesFromBlock(fnBody as ts.Block, depth + 1);
            }
          } else if (init.kind === SK.CallExpression) {
            const callee = getTsCalleeName(tsMod, (init as ts.CallExpression).expression);
            if (callee && TS_AST_COMPONENT_WRAPPER_RE.test(callee)) {
              symbols.push({ kind: "component", name, ...span, depth });
            } else if (callee && TS_AST_STATE_CONFIG_WRAPPER_RE.test(callee)) {
              symbols.push({ kind: "const", name, ...span, depth });
            }
          } else if (init.kind === SK.ClassExpression) {
            const clsExpr = init as ts.ClassExpression;
            symbols.push({ kind: "class", name, ...span, depth });
            extractClassMembers(clsExpr.members, depth + 1);
          }
        }
      } else if (stmt.kind === SK.ExportAssignment) {
        const ea = stmt as ts.ExportAssignment;
        if (ea.isExportEquals) continue;
        const expr = unwrapTsExpression(tsMod, ea.expression);
        const span = getSpan(ea);
        if (expr.kind === SK.ArrowFunction || expr.kind === SK.FunctionExpression) {
          symbols.push({ kind: "function", name: "default", ...span, depth });
        } else if (expr.kind === SK.ClassExpression) {
          const clsExpr = expr as ts.ClassExpression;
          symbols.push({ kind: "class", name: "default", ...span, depth });
          extractClassMembers(clsExpr.members, depth + 1);
        } else if (expr.kind === SK.CallExpression) {
          const callee = getTsCalleeName(tsMod, (expr as ts.CallExpression).expression);
          if (callee && TS_AST_COMPONENT_WRAPPER_RE.test(callee)) {
            symbols.push({ kind: "component", name: "default", ...span, depth });
          } else {
            symbols.push({ kind: "export", name: "default", ...span, depth });
          }
        } else if (
          expr.kind === SK.ObjectLiteralExpression ||
          expr.kind === SK.ArrayLiteralExpression
        ) {
          symbols.push({ kind: "export", name: "default", ...span, depth });
        }
      } else if (stmt.kind === SK.ExpressionStatement) {
        const expr = (stmt as ts.ExpressionStatement).expression;
        if (expr.kind !== SK.CallExpression) continue;
        const call = expr as ts.CallExpression;
        const callee = getTsCalleeName(tsMod, call.expression);
        const testKind = matchTestCallKind(callee);
        if (!testKind) continue;
        const title = getTsStringArg(tsMod, call.arguments[0]);
        if (!title) continue;
        symbols.push({
          kind: testKind,
          name: title.slice(0, 64),
          ...getSpan(stmt),
          depth,
        });
        if (testKind === "suite") {
          extractSuiteChildren(call, depth + 1);
        }
      }
    }
  };

  try {
    visitStatements(sf.statements, 0);
  } catch {
    return null;
  }

  if (symbols.length === 0 && content.trim().length > 0) {
    const parseDiags = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics;
    const hasSyntaxErrors = Array.isArray(parseDiags) ? parseDiags.length > 0 : true;
    if (hasSyntaxErrors) {
      return null;
    }
  }

  return symbols;
}

function tryExtractTsAst(
  lines: string[],
  options?: TsJsOutlineOptions,
): SymbolEntry[] | null {
  if (!options?.filePath || isTsAstDisabled()) return null;
  const ext = path.extname(options.filePath).toLowerCase();
  if (!TS_AST_EXTS.has(ext)) return null;
  if (linesCharLength(lines) > MAX_TS_AST_CHARS) return null;

  let tsMod: TypeScriptModule | null = null;
  if (options.workspaceRoot) {
    tsMod = loadWorkspaceTypeScript(options.workspaceRoot);
    if (!tsMod && path.isAbsolute(options.filePath)) {
      tsMod = loadWorkspaceTypeScript(path.dirname(options.filePath));
    }
  } else {
    const dir = path.isAbsolute(options.filePath)
      ? path.dirname(options.filePath)
      : process.cwd();
    tsMod = loadWorkspaceTypeScript(dir);
  }
  if (!tsMod) return null;

  return extractTsAstSymbols(tsMod, options.filePath, ext, lines);
}

export function extractTsJsSymbols(
  lines: string[],
  options?: TsJsOutlineOptions,
): SymbolEntry[] {
  const astSymbols = tryExtractTsAst(lines, options);
  if (astSymbols !== null) {
    return astSymbols;
  }

  const symbols: SymbolEntry[] = [];
  const patterns: Array<{ re: RegExp; kind: string; nameGroup: number }> = [
    {
      re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
      kind: "class",
      nameGroup: 1,
    },
    {
      re: /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/,
      kind: "interface",
      nameGroup: 1,
    },
    {
      re: /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/,
      kind: "enum",
      nameGroup: 1,
    },
    {
      re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/,
      kind: "function",
      nameGroup: 1,
    },
    {
      re: /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
      kind: "function",
      nameGroup: 1,
    },
  ];
  const multilineArrowStartRe =
    /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?\(/;

  const typeHeaderRe = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/;
  const classMemberStartRe =
    /^([ \t]{1,6})(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*(\*\s*)?(#?[A-Za-z_$][\w$]*)/;
  const controlKeywords = new Set([
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "else",
    "try",
    "return",
    "new",
    "throw",
    "await",
    "super",
    "typeof",
    "delete",
  ]);

  const routeRegisterRe =
    /^[ \t]{1,6}(?:app|router|server|fastify)\.(get|post|put|patch|delete|all|route)\s*(?:<[^>]*>)?\s*\(\s*['"`]([^'"`]+)['"`]/;
  const testSuiteRe = /^(?:describe|suite)(?:\.(?:only|skip))?\s*\(\s*['"`]([^'"`]+)['"`]/;
  const testCaseRe = /^[ \t]{0,4}(?:it|test)(?:\.(?:only|skip))?\s*\(\s*['"`]([^'"`]+)['"`]/;

  let currentClassEnd = -1;
  let currentClassIndent = -1;
  let currentFnEnd = -1;
  let currentSuiteEnd = -1;
  const commentState: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInComment = commentState.inBlockComment;
    const wasInBacktick = commentState.inBacktick;
    scanBracesOnLine(line, commentState, "js");
    if (wasInComment || wasInBacktick) continue;

    const trimmed = line.trim();
    // Skip blank lines, comments, and orphan JSDoc `* ` / `*/` lines without
    // dropping bare generator class methods like `*items() { yield 1; }` or `* items() {`.
    if (
      !trimmed ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("/*") ||
      trimmed === "*" ||
      trimmed.startsWith("*/") ||
      /^\*\s+(?![#A-Za-z_$][\w$]*\s*(?:<|\())/.test(trimmed)
    ) {
      continue;
    }

    let matchedTop = false;
    if (!line.startsWith(" ") && !line.startsWith("\t")) {
      for (const p of patterns) {
        const m = p.re.exec(line);
        if (m && m[p.nameGroup]) {
          const endLine =
            p.kind === "type"
              ? findTypeAliasEnd(lines, i)
              : findBraceBlockEnd(lines, i, "js");
          symbols.push({
            kind: p.kind,
            name: m[p.nameGroup]!,
            startLine: i + 1,
            endLine,
            depth: 0,
          });
          if (p.kind === "class") {
            currentClassEnd = endLine;
            currentClassIndent = -1;
          } else if (p.kind === "function" && endLine - (i + 1) >= 40) {
            currentFnEnd = endLine;
          }
          matchedTop = true;
          break;
        }
      }

      if (!matchedTop) {
        const mtp = typeHeaderRe.exec(line);
        if (mtp && mtp[1] && findTypeAliasEqualsPos(lines, i) !== null) {
          const endLine = findTypeAliasEnd(lines, i);
          symbols.push({
            kind: "type",
            name: mtp[1],
            startLine: i + 1,
            endLine,
            depth: 0,
          });
          matchedTop = true;
        }
      }

      if (!matchedTop) {
        const ma = multilineArrowStartRe.exec(line);
        if (ma && ma[1]) {
          const { hasArrow } = hasArrowOrBraceWithin(lines, i, 12);
          if (hasArrow) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "function",
              name: ma[1],
              startLine: i + 1,
              endLine,
              depth: 0,
            });
            if (endLine - (i + 1) >= 40) {
              currentFnEnd = endLine;
            }
            matchedTop = true;
          }
        }
      }

      if (!matchedTop) {
        const assign = findConstAssignEq(line);
        if (assign) {
          let rhsLineIdx = i;
          let rhsCol = assign.eqCol + 1;
          while (rhsCol < line.length && /\s/.test(line[rhsCol]!)) rhsCol++;
          if (rhsCol >= line.length && i + 1 < lines.length) {
            rhsLineIdx = i + 1;
            const nextL = lines[rhsLineIdx]!;
            rhsCol = 0;
            while (rhsCol < nextL.length && /\s/.test(nextL[rhsCol]!)) rhsCol++;
          }
          const rhsSlice = (lines[rhsLineIdx] ?? "").slice(rhsCol);
          const compMatch = TS_COMPONENT_WRAPPER_RE.exec(rhsSlice);
          const stateMatch = !compMatch ? TS_STATE_CONFIG_WRAPPER_RE.exec(rhsSlice) : null;
          const wrapperMatch = compMatch ?? stateMatch;
          if (wrapperMatch) {
            const endLine = matchWrapperCallEnd(
              lines,
              rhsLineIdx,
              rhsCol + wrapperMatch[0].length,
            );
            if (endLine !== null) {
              symbols.push({
                kind: compMatch ? "component" : "const",
                name: assign.name,
                startLine: i + 1,
                endLine,
                depth: 0,
              });
              if (endLine - (i + 1) >= 40) {
                currentFnEnd = endLine;
              }
              matchedTop = true;
            }
          }
        }
      }

      if (!matchedTop && /^export\s+default\b/.test(line)) {
        const prefixMatch = /^export\s+default\s+/.exec(line);
        if (prefixMatch) {
          const restCol = prefixMatch[0].length;
          const rest = line.slice(restCol);
          if (/^(?:async\s+)?function\*?\s*\(/.test(rest)) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "function",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0,
            });
            matchedTop = true;
          } else if (/^(?:abstract\s+)?class\b/.test(rest)) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "class",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0,
            });
            currentClassEnd = endLine;
            currentClassIndent = -1;
            matchedTop = true;
          } else if (
            /^(?:async\s+)?(?:\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/.test(rest) ||
            (/^(?:async\s+)?\(/.test(rest) && hasArrowOrBraceWithin(lines, i, 12).hasArrow)
          ) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "function",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0,
            });
            matchedTop = true;
          } else if (rest.startsWith("{") || rest.startsWith("[")) {
            const endLine = findJsBalancedExprEnd(lines, i, restCol);
            symbols.push({
              kind: "export",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0,
            });
            matchedTop = true;
          } else {
            const compWrap = TS_COMPONENT_WRAPPER_RE.exec(rest);
            const anyCallWrap = /^([A-Za-z_$][\w$.]*)/.exec(rest);
            if (compWrap) {
              const endLine = matchWrapperCallEnd(lines, i, restCol + compWrap[0].length);
              if (endLine !== null) {
                symbols.push({
                  kind: "component",
                  name: "default",
                  startLine: i + 1,
                  endLine,
                  depth: 0,
                });
                matchedTop = true;
              }
            } else if (anyCallWrap && anyCallWrap[1]) {
              const endLine = matchWrapperCallEnd(lines, i, restCol + anyCallWrap[0].length);
              if (endLine !== null) {
                symbols.push({
                  kind: "export",
                  name: "default",
                  startLine: i + 1,
                  endLine,
                  depth: 0,
                });
                matchedTop = true;
              }
            }
          }
        }
      }

      if (!matchedTop) {
        const ms = testSuiteRe.exec(line);
        if (ms && ms[1]) {
          const endLine = findParenCallEnd(lines, i);
          symbols.push({
            kind: "suite",
            name: ms[1].slice(0, 64),
            startLine: i + 1,
            endLine,
            depth: 0,
          });
          currentSuiteEnd = endLine;
          matchedTop = true;
        }
      }
    }

    if (!matchedTop && i + 1 <= currentClassEnd) {
      const mm = classMemberStartRe.exec(line);
      const indentRaw = mm?.[1];
      const memberName = mm?.[3];
      if (indentRaw && memberName && !controlKeywords.has(memberName)) {
        const indentWidth = indentRaw.replace(/\t/g, "  ").length;
        const afterGen = skipBalancedTypeParams(lines, i, mm[0].length, 4);
        const tailOnLine =
          afterGen && afterGen.lineIdx === i
            ? line.slice(afterGen.col).trimStart()
            : afterGen
              ? (lines[afterGen.lineIdx] ?? "").slice(afterGen.col).trimStart()
              : "";
        const isMethodCallSig = tailOnLine.startsWith("(");
        const restAfterName = line.slice(mm[0].length);
        const isArrowProp =
          !mm[2] &&
          /^\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/.test(
            restAfterName,
          );

        if (isMethodCallSig || isArrowProp) {
          if (currentClassIndent === -1) {
            currentClassIndent = indentWidth;
          }
          if (indentWidth === currentClassIndent) {
            const probe = hasArrowOrBraceWithin(
              lines,
              afterGen ? afterGen.lineIdx : i,
              10,
            );
            if (isMethodCallSig ? probe.hasBrace : probe.hasArrow) {
              const endLine = findBraceBlockEnd(lines, i, "js");
              symbols.push({
                kind: "method",
                name: memberName,
                startLine: i + 1,
                endLine,
                depth: 1,
              });
            }
          }
        }
      }
    } else if (!matchedTop && i + 1 <= currentFnEnd) {
      const mr = routeRegisterRe.exec(line);
      if (mr && mr[1] && mr[2]) {
        const endLine = findParenCallEnd(lines, i);
        symbols.push({
          kind: "route",
          name: `${mr[1].toUpperCase()} ${mr[2]}`,
          startLine: i + 1,
          endLine,
          depth: 1,
        });
      }
    } else if (!matchedTop) {
      const mt = testCaseRe.exec(line);
      if (mt && mt[1]) {
        const endLine = findParenCallEnd(lines, i);
        symbols.push({
          kind: "test",
          name: mt[1].slice(0, 64),
          startLine: i + 1,
          endLine,
          depth: i + 1 <= currentSuiteEnd ? 1 : 0,
        });
      }
    }
  }

  return symbols;
}
