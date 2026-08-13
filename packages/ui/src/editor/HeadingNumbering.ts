import { Extension } from "@tiptap/core";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { HeadingLevel } from "./ExtendedHeading";

export type HeadingNumberFormatter = (counters: readonly number[], level: HeadingLevel) => string;

export interface HeadingNumberingOptions {
  formatNumber: HeadingNumberFormatter;
}

const CHINESE_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

export function formatChineseInteger(value: number): string {
  if (value < 10) return CHINESE_DIGITS[value]!;
  if (value < 20) return `十${value % 10 ? CHINESE_DIGITS[value % 10]! : ""}`;
  if (value < 100) {
    const ones = value % 10;
    return `${CHINESE_DIGITS[Math.floor(value / 10)]!}十${ones ? CHINESE_DIGITS[ones]! : ""}`;
  }
  return String(value);
}

export const defaultHeadingNumberFormatter: HeadingNumberFormatter = (counters, level) => {
  if (level === 1) return `${formatChineseInteger(counters[0] ?? 0)}、`;
  return `${counters.slice(0, level).join(".")} `;
};

function createHeadingDecorations(
  doc: ProseMirrorNode,
  formatter: HeadingNumberFormatter,
): DecorationSet {
  const counters = Array.from<number>({ length: 7 }).fill(0);
  const decorations: Decoration[] = [];

  doc.descendants((node, position) => {
    if (node.type.name !== "heading") return true;
    const level = Math.min(7, Math.max(1, Number(node.attrs.level) || 1)) as HeadingLevel;
    for (let index = 0; index < level - 1; index += 1) {
      if (counters[index] === 0) counters[index] = 1;
    }
    counters[level - 1] = (counters[level - 1] ?? 0) + 1;
    counters.fill(0, level);
    decorations.push(Decoration.node(position, position + node.nodeSize, {
      "data-heading-number": formatter(counters, level),
    }));
    return false;
  });

  return DecorationSet.create(doc, decorations);
}

/** Adds derived numbering attributes without changing the editable document. */
export const HeadingNumbering = Extension.create<HeadingNumberingOptions>({
  name: "headingNumbering",

  addOptions() {
    return { formatNumber: defaultHeadingNumberFormatter };
  },

  addProseMirrorPlugins() {
    const formatter = this.options.formatNumber;
    const pluginKey = new PluginKey<DecorationSet>("headingNumbering");
    return [new Plugin({
      key: pluginKey,
      state: {
        init: (_, state) => createHeadingDecorations(state.doc, formatter),
        apply: (transaction, current) => transaction.docChanged
          ? createHeadingDecorations(transaction.doc, formatter)
          : current.map(transaction.mapping, transaction.doc),
      },
      props: {
        decorations: (state) => pluginKey.getState(state),
      },
    })];
  },
});
