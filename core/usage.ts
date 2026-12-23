// Counts GenUI component usage from assistant replies (```ui fences, ```app
// fences, and ::ui{id="…"} directives) using the language's own lexer/parser.
import type { Expr, Statement } from "./ast";
import { COMPONENTS, type ComponentGroup, type ComponentName } from "./catalog";
import { DiagnosticList } from "./diagnostics";
import { compile } from "./index";
import { tokenize } from "./lexer";
import { parse } from "./parser";

export interface ComponentTally {
  calls: number;
  blocks: number;
}

export interface ReplyUsageSummary {
  uiBlocks: number;
  appBlocks: number;
  directiveBlocks: number;
  brokenBlocks: number;
  components: Record<string, ComponentTally>;
}

export interface ComponentUsageRow {
  readonly name: ComponentName;
  readonly group: ComponentGroup;
  readonly calls: number;
  readonly blocks: number;
  readonly threads: number;
  /** Fraction of total component calls (0..1). */
  readonly share: number;
}

export interface UsageStatsReport {
  readonly scannedAt: number;
  readonly threadsTotal: number;
  readonly threadsActive: number;
  readonly threadsArchived: number;
  readonly threadsWithUi: number;
  readonly uiBlocks: number;
  readonly appBlocks: number;
  readonly directiveBlocks: number;
  readonly brokenBlocks: number;
  readonly totalCalls: number;
  readonly usedComponents: number;
  readonly totalComponents: number;
  readonly components: readonly ComponentUsageRow[];
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/;
const UI_DIRECTIVE = /^ {0,3}::ui\{id="([a-z0-9]{10})"\}\s*$/;

export interface ExtractedBlock {
  readonly kind: "fence" | "directive";
  readonly language: "ui" | "app";
  readonly source: string;
}

/** Extracts all ```ui, ```app fences and resolved ::ui{id="…"} directives from one message. */
export async function extractReplyBlocks(
  text: string,
  resolveUi?: (id: string) => Promise<{ readonly source: string; readonly language: "ui" | "app" } | null>,
): Promise<ExtractedBlock[]> {
  if (!text.includes("```") && !text.includes("~~~") && !text.includes("::ui{")) return [];
  const lines = text.split("\n");
  const blocks: ExtractedBlock[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const open = FENCE_OPEN.exec(line);
    if (open !== null) {
      const marker = open[1] ?? "```";
      const language = (open[2] ?? "").toLowerCase();
      const closing = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
      let close = index + 1;
      while (close < lines.length && !closing.test(lines[close] ?? "")) close++;
      if (language === "ui" || language === "app") {
        blocks.push({ kind: "fence", language, source: lines.slice(index + 1, close).join("\n") });
      }
      index = close;
      continue;
    }
    if (resolveUi !== undefined) {
      const directive = UI_DIRECTIVE.exec(line);
      if (directive !== null) {
        const stored = await resolveUi(directive[1]!);
        if (stored !== null) {
          blocks.push({ kind: "directive", language: stored.language, source: stored.source });
        }
      }
    }
  }
  return blocks;
}

function walkExpr(expr: Expr, counts: Map<ComponentName, number>): void {
  switch (expr.type) {
    case "literal":
    case "state":
    case "ident":
      return;
    case "template":
      for (const part of expr.parts) walkExpr(part, counts);
      return;
    case "list":
      for (const item of expr.items) walkExpr(item, counts);
      return;
    case "object":
      for (const entry of expr.entries) walkExpr(entry.value, counts);
      return;
    case "unary":
      walkExpr(expr.operand, counts);
      return;
    case "binary":
      walkExpr(expr.left, counts);
      walkExpr(expr.right, counts);
      return;
    case "conditional":
      walkExpr(expr.test, counts);
      walkExpr(expr.then, counts);
      walkExpr(expr.else, counts);
      return;
    case "member":
      walkExpr(expr.object, counts);
      return;
    case "index":
      walkExpr(expr.object, counts);
      walkExpr(expr.index, counts);
      return;
    case "arrow":
      walkExpr(expr.body, counts);
      return;
    case "method":
      walkExpr(expr.object, counts);
      for (const arg of expr.args) walkExpr(arg, counts);
      for (const arg of expr.named) walkExpr(arg.value, counts);
      return;
    case "call":
      if (Object.hasOwn(COMPONENTS, expr.name)) {
        const name = expr.name as ComponentName;
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      for (const arg of expr.args) walkExpr(arg, counts);
      for (const arg of expr.named) walkExpr(arg.value, counts);
      return;
  }
}

/** Counts every catalog component call in a single ```ui spec (best-effort even on broken specs). */
export function countSpecComponents(source: string): { readonly counts: Map<ComponentName, number>; readonly broken: boolean } {
  const diagnostics = new DiagnosticList();
  const statements: Statement[] = parse(tokenize(source, diagnostics), diagnostics);
  const counts = new Map<ComponentName, number>();
  for (const statement of statements) walkExpr(statement.value, counts);
  const broken = diagnostics.hasErrors || compile(source).program === null;
  return { counts, broken };
}

export function emptyReplyUsage(): ReplyUsageSummary {
  return { uiBlocks: 0, appBlocks: 0, directiveBlocks: 0, brokenBlocks: 0, components: {} };
}

/** Accumulates component counts from a list of assistant message texts. */
export async function summarizeMessagesUsage(
  messages: readonly string[],
  resolveUi?: (id: string) => Promise<{ readonly source: string; readonly language: "ui" | "app" } | null>,
): Promise<ReplyUsageSummary> {
  const summary = emptyReplyUsage();
  for (const text of messages) {
    const blocks = await extractReplyBlocks(text, resolveUi);
    for (const block of blocks) {
      if (block.kind === "directive") summary.directiveBlocks += 1;
      if (block.language === "app") {
        summary.appBlocks += 1;
        continue;
      }
      summary.uiBlocks += 1;
      const { counts, broken } = countSpecComponents(block.source);
      if (broken) summary.brokenBlocks += 1;
      for (const [name, calls] of counts) {
        const prev = summary.components[name] ?? { calls: 0, blocks: 0 };
        summary.components[name] = { calls: prev.calls + calls, blocks: prev.blocks + 1 };
      }
    }
  }
  return summary;
}
