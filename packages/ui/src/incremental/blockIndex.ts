import type { HeadingEntry } from "./types";
import { flattenHeadings } from "./headingIndex";

export interface MarkdownBlock {
  id: string;
  from: number;
  to: number;
  lineCount: number;
  estimatedHeight: number;
  kind: "heading" | "paragraphs" | "empty" | "code" | "table" | "list" | "quote" | "rule";
  heading?: HeadingEntry;
}

const FENCE = /^\s*(`{3,}|~{3,})/;
const HEADING = /^#{1,7}\s/;
const RULE = /^\s*(?:---+|___+|\*\*\*+)\s*$/;
const LIST_ITEM = /^\s*(?:[-+*]|\d+[.)])\s+/;
const QUOTE = /^\s*>/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

/**
 * Produces cheap source ranges instead of copied strings. The index is shared by
 * every document size; rendering decides which ranges to materialize.
 */
export function indexMarkdownBlocks(markdown: string, headings: HeadingEntry[]): MarkdownBlock[] {
  const headingByFrom = new Map(flattenHeadings(headings).map((heading) => [heading.from, heading]));
  const lines = lineRanges(markdown);
  const blocks: MarkdownBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const first = lines[index]!;
    const firstText = markdown.slice(first.from, first.to);
    if (!firstText.trim()) {
      blocks.push(createBlock(first, first, 1, "empty", headingByFrom));
      index += 1;
      continue;
    }
    const start = index;
    let kind: MarkdownBlock["kind"];
    const fence = FENCE.exec(firstText)?.[1]?.[0];
    if (fence) {
      kind = "code";
      index += 1;
      while (index < lines.length) {
        const line = lines[index]!;
        const lineFence = FENCE.exec(markdown.slice(line.from, line.to))?.[1]?.[0];
        index += 1;
        if (lineFence === fence) break;
      }
    } else if (HEADING.test(firstText)) {
      kind = "heading";
      index += 1;
    } else if (RULE.test(firstText)) {
      kind = "rule";
      index += 1;
    } else if (isTableStart(markdown, lines, index)) {
      kind = "table";
      index += 2;
      while (index < lines.length && tableRow(markdown.slice(lines[index]!.from, lines[index]!.to))) index += 1;
    } else if (LIST_ITEM.test(firstText)) {
      kind = "list";
      index += 1;
      while (index < lines.length) {
        const text = markdown.slice(lines[index]!.from, lines[index]!.to);
        if (!text.trim() || HEADING.test(text) || FENCE.test(text) || RULE.test(text)) break;
        index += 1;
      }
    } else if (QUOTE.test(firstText)) {
      kind = "quote";
      index += 1;
      while (index < lines.length && QUOTE.test(markdown.slice(lines[index]!.from, lines[index]!.to))) index += 1;
    } else {
      kind = "paragraphs";
      index += 1;
      while (index < lines.length) {
        const line = lines[index]!;
        const text = markdown.slice(line.from, line.to);
        if (!text.trim()) break;
        if (HEADING.test(text) || FENCE.test(text) || RULE.test(text) || LIST_ITEM.test(text) || QUOTE.test(text) || isTableStart(markdown, lines, index)) break;
        index += 1;
      }
    }
    const last = lines[Math.max(start, index - 1)]!;
    blocks.push(createBlock(first, last, index - start, kind, headingByFrom));
  }
  return blocks;
}

function createBlock(
  first: { from: number; to: number },
  last: { from: number; to: number },
  lineCount: number,
  kind: MarkdownBlock["kind"],
  headingByFrom: Map<number, HeadingEntry>,
): MarkdownBlock {
  const from = first.from;
  const to = last.to;
  return {
    id: `${from}:${to}:${kind}`,
    from,
    to,
    lineCount,
    estimatedHeight: estimateBlockHeight(to - from, lineCount, kind),
    kind,
    heading: headingByFrom.get(from),
  };
}

function isTableStart(markdown: string, lines: Array<{ from: number; to: number }>, index: number) {
  const current = lines[index];
  const next = lines[index + 1];
  return Boolean(current && next
    && tableRow(markdown.slice(current.from, current.to))
    && TABLE_DELIMITER.test(markdown.slice(next.from, next.to)));
}

function tableRow(text: string) {
  return text.includes("|");
}

function lineRanges(markdown: string) {
  // Store offsets only. Keeping a copied string per line doubled peak memory for
  // large notes before the renderer even materialized a visible block.
  const lines: Array<{ from: number; to: number }> = [];
  let from = 0;
  while (from <= markdown.length) {
    const newline = markdown.indexOf("\n", from);
    const to = newline < 0 ? markdown.length : newline;
    lines.push({ from, to });
    if (newline < 0) break;
    from = newline + 1;
  }
  return lines;
}

function estimateBlockHeight(sourceLength: number, lineCount: number, kind: MarkdownBlock["kind"]) {
  if (kind === "heading") return 62;
  if (kind === "empty") return 42;
  if (kind === "paragraphs") return Math.min(12_000, lineCount * 16 + Math.max(lineCount, Math.ceil(sourceLength / 42)) * 26);
  const visualLines = Math.max(lineCount, Math.ceil(sourceLength / 42));
  return Math.min(12_000, 16 + visualLines * 26);
}
