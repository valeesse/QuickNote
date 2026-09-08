import type { ChangeSet, Text } from "@codemirror/state";
import type { HeadingEntry, HeadingLevel } from "./types";
import {
  defaultHeadingNumberFormatter,
  type HeadingNumberFormatter,
} from "./headingNumberFormat";

const HEADING_PATTERN = /^(#{1,7})([ \t]+)(.*?)[ \t]*#*[ \t]*$/;
const FENCE_PATTERN = /^[ \t]*(?:`{3,}|~{3,})/;

interface RawHeading {
  from: number;
  textFrom: number;
  displayTextFrom: number;
  to: number;
  line: number;
  level: HeadingLevel;
  text: string;
}

export interface FenceRange {
  from: number;
  to: number;
}

export interface HeadingDocumentIndex {
  headings: HeadingEntry[];
  rawHeadings: RawHeading[];
  fences: FenceRange[];
}

export function buildHeadingDocumentIndex(
  doc: Text,
  formatter: HeadingNumberFormatter = defaultHeadingNumberFormatter,
): HeadingDocumentIndex {
  const rawHeadings: RawHeading[] = [];
  const fences: FenceRange[] = [];
  let openFence: { marker: string; from: number } | null = null;

  for (let lineNumber = 1; lineNumber <= doc.lines; lineNumber += 1) {
    const line = doc.line(lineNumber);
    const marker = FENCE_PATTERN.exec(line.text)?.[0]?.trimStart();
    if (marker) {
      if (!openFence) {
        openFence = { marker: marker[0]!, from: line.from };
      } else if (marker[0] === openFence.marker) {
        fences.push({ from: openFence.from, to: line.to });
        openFence = null;
      }
      continue;
    }
    if (!openFence) {
      const heading = parseHeading(line.text, line.from, line.to, lineNumber);
      if (heading) rawHeadings.push(heading);
    }
  }
  if (openFence) fences.push({ from: openFence.from, to: doc.length });
  return { rawHeadings, fences, headings: buildHeadingTree(rawHeadings, doc.length, formatter) };
}

/**
 * Updates only lines touched by a CodeMirror transaction. The heading tree and
 * derived numbers are rebuilt from the small heading index, never from all text.
 * Fence edits intentionally trigger a full correctness pass because their scope
 * can extend to the end of the document.
 */
export function updateHeadingDocumentIndex(
  previous: HeadingDocumentIndex,
  oldDoc: Text,
  newDoc: Text,
  changes: ChangeSet,
  formatter: HeadingNumberFormatter = defaultHeadingNumberFormatter,
): HeadingDocumentIndex {
  let fenceChanged = false;
  changes.iterChanges((fromA, toA, fromB, toB) => {
    fenceChanged ||= FENCE_PATTERN.test(oldDoc.sliceString(fromA, toA))
      || FENCE_PATTERN.test(newDoc.sliceString(fromB, toB));
  });
  if (fenceChanged) return buildHeadingDocumentIndex(newDoc, formatter);

  const oldRanges: Array<{ from: number; to: number }> = [];
  const newRanges: Array<{ from: number; to: number }> = [];
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    oldRanges.push(expandToLines(oldDoc, fromA, toA));
    newRanges.push(expandToLines(newDoc, fromB, toB));
  });
  const mergedOld = mergeRanges(oldRanges);
  const mergedNew = mergeRanges(newRanges);
  const mappedFences = previous.fences.map((range) => ({
    from: changes.mapPos(range.from, 1),
    to: changes.mapPos(range.to, -1),
  }));
  const rawHeadings = previous.rawHeadings
    .filter((heading) => !containsPosition(mergedOld, heading.from))
    .map((heading) => mapHeading(heading, newDoc, changes));

  for (const range of mergedNew) {
    let line = newDoc.lineAt(range.from);
    while (line.from <= range.to) {
      if (!insideFence(mappedFences, line.from)) {
        const heading = parseHeading(line.text, line.from, line.to, line.number);
        if (heading) rawHeadings.push(heading);
      }
      if (line.number >= newDoc.lines) break;
      line = newDoc.line(line.number + 1);
    }
  }
  rawHeadings.sort((left, right) => left.from - right.from);
  return {
    rawHeadings,
    fences: mappedFences,
    headings: buildHeadingTree(rawHeadings, newDoc.length, formatter),
  };
}

export function buildHeadingIndex(doc: Text): HeadingEntry[] {
  return buildHeadingDocumentIndex(doc).headings;
}

export function flattenHeadings(headings: HeadingEntry[]): HeadingEntry[] {
  const result: HeadingEntry[] = [];
  const visit = (entries: HeadingEntry[]) => {
    for (const entry of entries) {
      result.push(entry);
      visit(entry.children);
    }
  };
  visit(headings);
  return result;
}

function parseHeading(text: string, from: number, to: number, line: number): RawHeading | null {
  const match = HEADING_PATTERN.exec(text);
  if (!match) return null;
  const level = match[1]!.length as HeadingLevel;
  const textFrom = from + match[1]!.length + match[2]!.length;
  const rawText = match[3]!.trim() || "无标题";
  const existingNumber = existingHeadingNumber(rawText, level);
  return {
    from,
    textFrom,
    displayTextFrom: textFrom + existingNumber.length,
    to,
    line,
    level,
    text: rawText.slice(existingNumber.length) || "无标题",
  };
}

function existingHeadingNumber(text: string, level: HeadingLevel): string {
  const match = text.match(/^((?:\d+(?:\.\d+)*)[.、]?|[一二三四五六七八九十百]+、)\s+/);
  if (!match?.[1]) return "";
  if (level === 1) return match[0];
  const numeric = match[1].replace(/[.、]$/, "");
  return /^\d+(?:\.\d+)+$/.test(numeric) && numeric.split(".").length === level ? match[0] : "";
}

function buildHeadingTree(
  rawHeadings: RawHeading[],
  docLength: number,
  formatter: HeadingNumberFormatter,
): HeadingEntry[] {
  const roots: HeadingEntry[] = [];
  const stack: HeadingEntry[] = [];
  const counters = Array.from<number>({ length: 7 }).fill(0);
  for (const raw of rawHeadings) {
    const level = raw.level;
    for (let index = 0; index < level - 1; index += 1) {
      if (counters[index] === 0) counters[index] = 1;
    }
    counters[level - 1] = (counters[level - 1] ?? 0) + 1;
    counters.fill(0, level);
    const entry: HeadingEntry = {
      ...raw,
      id: `${raw.from}:${level}`,
      number: formatter(counters, level).trim(),
      sectionTo: docLength,
      children: [],
    };
    while (stack.length && stack[stack.length - 1]!.level >= level) {
      stack.pop()!.sectionTo = raw.from;
    }
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(entry); else roots.push(entry);
    stack.push(entry);
  }
  while (stack.length) stack.pop()!.sectionTo = docLength;
  return roots;
}

function expandToLines(doc: Text, from: number, to: number): { from: number; to: number } {
  const first = doc.lineAt(Math.max(0, Math.min(doc.length, from)));
  const last = doc.lineAt(Math.max(0, Math.min(doc.length, to)));
  const startLine = Math.max(1, first.number - 1);
  const endLine = Math.min(doc.lines, last.number + 1);
  return { from: doc.line(startLine).from, to: doc.line(endLine).to };
}

function mergeRanges(ranges: Array<{ from: number; to: number }>) {
  const sorted = [...ranges].sort((left, right) => left.from - right.from);
  const merged: Array<{ from: number; to: number }> = [];
  for (const range of sorted) {
    const tail = merged[merged.length - 1];
    if (tail && range.from <= tail.to + 1) tail.to = Math.max(tail.to, range.to);
    else merged.push({ ...range });
  }
  return merged;
}

function containsPosition(ranges: Array<{ from: number; to: number }>, position: number) {
  return ranges.some((range) => position >= range.from && position <= range.to);
}

function insideFence(fences: FenceRange[], position: number) {
  return fences.some((range) => position >= range.from && position <= range.to);
}

function mapHeading(heading: RawHeading, doc: Text, changes: ChangeSet): RawHeading {
  const from = changes.mapPos(heading.from, 1);
  const line = doc.lineAt(from);
  return {
    ...heading,
    from: line.from,
    textFrom: changes.mapPos(heading.textFrom, 1),
    displayTextFrom: changes.mapPos(heading.displayTextFrom, 1),
    to: line.to,
    line: line.number,
  };
}
