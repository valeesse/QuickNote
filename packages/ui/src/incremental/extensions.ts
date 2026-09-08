import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import type { HeadingEntry } from "./types";
import {
  buildHeadingDocumentIndex,
  flattenHeadings,
  updateHeadingDocumentIndex,
  type HeadingDocumentIndex,
} from "./headingIndex";
import { htmlToMarkdown } from "./content";
import { measureHeadingNumberGutterFromEntries } from "./headingLayout";

export const toggleHeadingFold = StateEffect.define<number>();

function headingPresentation(doc: EditorState["doc"], headings: HeadingEntry[]) {
  const decorations: Array<ReturnType<Decoration["range"]>> = [];
  const flattened = flattenHeadings(headings);
  const cardTitle = flattened[0];
  const cardTitleFrom = cardTitle?.level === 1 && !doc.sliceString(0, cardTitle.from).trim()
    ? cardTitle.from
    : -1;
  if (doc.length === 0) {
    decorations.push(Decoration.line({
      class: "cm-heading-line cm-heading-1 cm-card-title-line cm-empty-card-title-line",
    }).range(0));
    decorations.push(Decoration.widget({ widget: new EmptyCardTitleWidget(), side: 1 }).range(0));
  }
  for (const heading of flattened) {
    const cardTitle = heading.from === cardTitleFrom;
    const emptyTitle = cardTitle && !doc.sliceString(heading.textFrom, heading.to).trim();
    const titleClass = cardTitle
      ? ` cm-card-title-line${emptyTitle ? " cm-empty-card-title-line" : ""}`
      : "";
    decorations.push(Decoration.line({ class: `cm-heading-line cm-heading-${heading.level}${titleClass}` }).range(heading.from));
    decorations.push(Decoration.widget({
      widget: new HeadingNumberWidget(heading),
      side: -1,
    }).range(heading.from));
    if (emptyTitle) {
      decorations.push(Decoration.widget({ widget: new EmptyCardTitleWidget(), side: 1 }).range(heading.to));
    }
  }
  return {
    decorations: Decoration.set(decorations, true),
    gutter: measureHeadingNumberGutterFromEntries(flattened, cardTitleFrom),
  };
}

class EmptyCardTitleWidget extends WidgetType {
  toDOM() {
    const placeholder = document.createElement("span");
    placeholder.className = "cm-card-title-placeholder";
    placeholder.textContent = "请输入标题";
    placeholder.setAttribute("aria-hidden", "true");
    return placeholder;
  }

  ignoreEvent() { return false; }
}

class HeadingNumberWidget extends WidgetType {
  constructor(private readonly heading: HeadingEntry) { super(); }
  eq(other: HeadingNumberWidget) {
    return other.heading.from === this.heading.from && other.heading.number === this.heading.number;
  }
  toDOM(view: EditorView) {
    const wrapper = document.createElement("span");
    wrapper.className = "cm-heading-prefix";
    const number = document.createElement("button");
    number.type = "button";
    number.className = "cm-heading-number cm-heading-number-toggle";
    number.textContent = this.heading.number;
    const initiallyCollapsed = view.state.field(foldedHeadingsField).positions.has(this.heading.from);
    number.dataset.collapsed = String(initiallyCollapsed);
    number.setAttribute("aria-expanded", String(!initiallyCollapsed));
    number.setAttribute("aria-label", `${initiallyCollapsed ? "展开" : "折叠"}${this.heading.text}`);
    number.title = `${initiallyCollapsed ? "展开" : "折叠"}“${this.heading.text}”`;
    number.addEventListener("click", () => {
      const willFold = !view.state.field(foldedHeadingsField).positions.has(this.heading.from);
      number.dataset.collapsed = String(willFold);
      number.setAttribute("aria-expanded", String(!willFold));
      number.setAttribute("aria-label", `${willFold ? "展开" : "折叠"}${this.heading.text}`);
      number.title = `${willFold ? "展开" : "折叠"}“${this.heading.text}”`;
      view.dispatch({
        selection: { anchor: this.heading.to },
        effects: [
          toggleHeadingFold.of(this.heading.from),
          EditorView.scrollIntoView(this.heading.from, { y: "nearest", yMargin: 24 }),
        ],
      });
    });
    wrapper.append(number);
    return wrapper;
  }
  ignoreEvent() { return true; }
}

export const headingIndexField = StateField.define<HeadingDocumentIndex & { decorations: DecorationSet; gutter: number }>({
  create: (state) => {
    const index = buildHeadingDocumentIndex(state.doc);
    return { ...index, ...headingPresentation(state.doc, index.headings) };
  },
  update: (value, transaction) => {
    if (!transaction.docChanged) return value;
    const index = updateHeadingDocumentIndex(value, transaction.startState.doc, transaction.newDoc, transaction.changes);
    return { ...index, ...headingPresentation(transaction.newDoc, index.headings) };
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.decorations),
    EditorView.atomicRanges.of((view) => view.state.field(field).decorations),
  ],
});

const headingGutterPlugin = ViewPlugin.fromClass(class {
  private gutter = -1;

  constructor(view: EditorView) {
    this.updateGutter(view);
  }

  update(update: ViewUpdate) {
    if (update.docChanged) this.updateGutter(update.view);
  }

  private updateGutter(view: EditorView) {
    const gutter = view.state.field(headingIndexField).gutter;
    if (gutter === this.gutter) return;
    this.gutter = gutter;
    view.dom.style.setProperty("--md-heading-gutter", `${gutter}px`);
  }
});

function foldDecorations(state: EditorState, positions: Set<number>): DecorationSet {
  const decorations = [];
  const headings = flattenHeadings(state.field(headingIndexField).headings);
  for (const heading of headings) {
    if (!positions.has(heading.from)) continue;
    const contentFrom = Math.min(state.doc.length, heading.to + 1);
    if (contentFrom < heading.sectionTo) {
      decorations.push(Decoration.replace({ block: true }).range(contentFrom, heading.sectionTo));
    }
  }
  return Decoration.set(decorations, true);
}

export const foldedHeadingsField = StateField.define<{ positions: Set<number>; decorations: DecorationSet }>({
  create: () => ({ positions: new Set(), decorations: Decoration.none }),
  update: (value, transaction) => {
    const positions = new Set<number>();
    for (const position of value.positions) {
      const mapped = transaction.changes.mapPos(position);
      if (transaction.newDoc.lineAt(mapped).text.match(/^#{1,7}\s/)) positions.add(mapped);
    }
    for (const effect of transaction.effects) {
      if (!effect.is(toggleHeadingFold)) continue;
      if (positions.has(effect.value)) positions.delete(effect.value);
      else positions.add(effect.value);
    }
    return { positions, decorations: foldDecorations(transaction.state, positions) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

const markdownSyntaxPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet;

  constructor(view: EditorView) {
    this.decorations = hiddenMarkdownSyntax(view);
  }

  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || update.selectionSet || update.focusChanged) {
      this.decorations = hiddenMarkdownSyntax(update.view);
    }
  }
}, {
  decorations: (value) => value.decorations,
});

const markdownSyntaxHiding = [
  markdownSyntaxPlugin,
  EditorView.atomicRanges.of((view) => view.plugin(markdownSyntaxPlugin)?.decorations ?? Decoration.none),
];

const IMAGE_LINE = /^\s*!\[([^\]\n]*)\]\((\S+?)(?:\s+["'].*["'])?\)\s*$/;

class MarkdownImageWidget extends WidgetType {
  constructor(
    private readonly from: number,
    private readonly alt: string,
    private readonly source: string,
    private readonly resolveImageSrc?: (attachmentId: string) => Promise<string>,
  ) { super(); }

  eq(other: MarkdownImageWidget) {
    return other.from === this.from && other.alt === this.alt && other.source === this.source;
  }

  toDOM(view: EditorView) {
    const figure = document.createElement("span");
    figure.className = "cm-markdown-image";
    figure.tabIndex = 0;
    figure.setAttribute("aria-label", `${this.alt || "图片"}，点击编辑 Markdown 源码`);
    const image = document.createElement("img");
    image.alt = this.alt || "图片";
    image.loading = "lazy";
    image.decoding = "async";
    image.referrerPolicy = "no-referrer";
    figure.append(image);

    const revealSource = () => {
      view.dispatch({
        selection: { anchor: this.from },
        effects: EditorView.scrollIntoView(this.from, { y: "nearest", yMargin: 24 }),
      });
      view.focus();
    };
    figure.addEventListener("click", revealSource);
    figure.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      revealSource();
    });
    const loaded = () => {
      figure.classList.add("is-loaded");
      view.requestMeasure();
    };
    image.addEventListener("load", loaded, { once: true });
    image.addEventListener("error", () => {
      figure.classList.add("is-error");
      image.alt = `${this.alt || "图片"}（加载失败）`;
      view.requestMeasure();
    }, { once: true });

    if (this.source.startsWith("attachment://")) {
      const id = this.source.slice("attachment://".length);
      if (id && this.resolveImageSrc) {
        void this.resolveImageSrc(id)
          .then((url) => { if (image.isConnected) image.src = url; })
          .catch(() => image.dispatchEvent(new Event("error")));
      } else {
        image.dispatchEvent(new Event("error"));
      }
    } else if (/^(?:https?:|data:image\/|blob:)/i.test(this.source)) {
      image.src = this.source;
    } else {
      image.dispatchEvent(new Event("error"));
    }
    return figure;
  }

  ignoreEvent() { return true; }
}

function imageDecorations(view: EditorView, resolveImageSrc?: (attachmentId: string) => Promise<string>) {
  const activeLine = view.hasFocus ? view.state.doc.lineAt(view.state.selection.main.head).number : -1;
  const decorations: Array<ReturnType<Decoration["range"]>> = [];
  const visited = new Set<number>();
  for (const range of view.visibleRanges) {
    let line = view.state.doc.lineAt(range.from);
    while (line.from <= range.to) {
      if (!visited.has(line.number) && line.number !== activeLine) {
        visited.add(line.number);
        const match = IMAGE_LINE.exec(line.text);
        if (match && line.to > line.from) {
          decorations.push(Decoration.replace({
            widget: new MarkdownImageWidget(line.from, match[1] || "图片", match[2]!, resolveImageSrc),
          }).range(line.from, line.to));
        }
      }
      if (line.number >= view.state.doc.lines) break;
      line = view.state.doc.line(line.number + 1);
    }
  }
  return Decoration.set(decorations, true);
}

function imageProjection(resolveImageSrc?: (attachmentId: string) => Promise<string>) {
  const plugin = ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    constructor(view: EditorView) { this.decorations = imageDecorations(view, resolveImageSrc); }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || update.selectionSet || update.focusChanged) {
        this.decorations = imageDecorations(update.view, resolveImageSrc);
      }
    }
  }, { decorations: (value) => value.decorations });
  return [
    plugin,
    EditorView.atomicRanges.of((view) => view.plugin(plugin)?.decorations ?? Decoration.none),
  ];
}

const blockRhythmPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = blockRhythmDecorations(view); }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged) {
      this.decorations = blockRhythmDecorations(update.view);
    }
  }
}, { decorations: (value) => value.decorations });

function blockRhythmDecorations(view: EditorView) {
  const decorations: Array<ReturnType<Decoration["range"]>> = [];
  const visited = new Set<number>();
  const tree = syntaxTree(view.state);
  for (const range of view.visibleRanges) {
    let line = view.state.doc.lineAt(range.from);
    while (line.from <= range.to) {
      if (!visited.has(line.number) && isVisualBlockEnd(tree, line.from, line.to)) {
        visited.add(line.number);
        decorations.push(Decoration.line({ class: "cm-block-spacing-line" }).range(line.from));
      }
      if (line.number >= view.state.doc.lines) break;
      line = view.state.doc.line(line.number + 1);
    }
  }
  return Decoration.set(decorations, true);
}

/**
 * Source lines are the editor's paragraph units: wrapping stays inside one
 * CodeMirror line, so spacing the line adds space after the paragraph rather
 * than between its visual wraps. Multi-line Markdown structures remain one
 * block and only receive spacing on their final source line.
 *
 * A blank source line deliberately follows the same line-box rule as a line
 * with text. This keeps an empty paragraph stable when the caret enters it and
 * avoids the old, smaller special-purpose "gap line".
 */
function isVisualBlockEnd(tree: ReturnType<typeof syntaxTree>, from: number, to: number) {
  let node = tree.resolveInner(from, 1);
  while (node.parent && node.parent.name !== "Document") node = node.parent;
  if (["BulletList", "OrderedList", "Blockquote", "FencedCode", "CodeBlock", "Table"].includes(node.name)) {
    return to >= node.to;
  }
  return true;
}

/**
 * Obsidian-style live source projection: Markdown remains the stored document.
 * Heading markers stay hidden even on the active line because heading levels
 * are edited through the toolbar; other inline markers are revealed only on
 * the active line when their exact source needs editing.
 */
function hiddenMarkdownSyntax(view: EditorView): DecorationSet {
  const state = view.state;
  const activeLine = view.hasFocus ? state.doc.lineAt(state.selection.main.head).number : -1;
  const headingIndex = state.field(headingIndexField);
  const headingTextStarts = new Map(headingIndex.rawHeadings.map((heading) => [heading.from, heading.displayTextFrom]));
  const decorations: Array<ReturnType<Decoration["range"]>> = [];
  const occupied: Array<{ from: number; to: number }> = [];
  const hide = (from: number, to: number) => {
    if (to <= from || occupied.some((range) => from < range.to && to > range.from)) return;
    occupied.push({ from, to });
    decorations.push(Decoration.replace({}).range(from, to));
  };

  for (const visible of view.visibleRanges) {
    let line = state.doc.lineAt(visible.from);
    while (line.from <= visible.to) {
      const insideFence = headingIndex.fences.some((fence) => line.from >= fence.from && line.from <= fence.to);
      if (!insideFence) {
        const textStart = headingTextStarts.get(line.from);
        if (textStart !== undefined) hide(line.from, textStart);
        else {
          const heading = /^(#{1,7})[ \t]+/.exec(line.text);
          if (heading) hide(line.from, line.from + heading[0].length);
        }
      }
      if (line.number !== activeLine && !insideFence) {
        if (IMAGE_LINE.test(line.text)) {
          if (line.number >= state.doc.lines) break;
          line = state.doc.line(line.number + 1);
          continue;
        }
        if (!/^\s*(?:\*{3,}|_{3,}|-{3,})\s*$/.test(line.text)) {
          hideInlineMarkdown(line.text, line.from, hide);
        }
      }
      if (line.number >= state.doc.lines) break;
      line = state.doc.line(line.number + 1);
    }
  }
  return Decoration.set(decorations, true);
}

function hideInlineMarkdown(text: string, offset: number, hide: (from: number, to: number) => void) {
  for (const match of text.matchAll(/(!?)\[([^\]\n]+)\]\(([^)\n]+)\)/g)) {
    const start = offset + match.index;
    const openingLength = match[1] ? 2 : 1;
    hide(start, start + openingLength);
    const labelEnd = start + openingLength + match[2]!.length;
    hide(labelEnd, start + match[0].length);
  }
  for (const token of ["**", "__", "~~", "`"]) hidePairedToken(text, offset, token, hide);
  for (const match of text.matchAll(/(^|[^*_\w])([*_])(?=\S)([^\n]*?\S)\2(?![*_\w])/g)) {
    const marker = match[2]!;
    const start = offset + match.index + match[1]!.length;
    const end = start + marker.length + match[3]!.length;
    hide(start, start + marker.length);
    hide(end, end + marker.length);
  }
}

function hidePairedToken(
  text: string,
  offset: number,
  token: string,
  hide: (from: number, to: number) => void,
) {
  let cursor = 0;
  for (;;) {
    const opening = text.indexOf(token, cursor);
    if (opening < 0) return;
    const closing = text.indexOf(token, opening + token.length);
    if (closing < 0) return;
    if (closing > opening + token.length) {
      hide(offset + opening, offset + opening + token.length);
      hide(offset + closing, offset + closing + token.length);
    }
    cursor = closing + token.length;
  }
}

export function createEditorExtensions(
  onChange: (update: ViewUpdate) => void,
  resolveImageSrc?: (attachmentId: string) => Promise<string>,
) {
  return [
    history(),
    markdown({ base: markdownLanguage }),
    syntaxHighlighting(markdownHighlightStyle),
    search({ top: true }),
    keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
    headingIndexField,
    headingGutterPlugin,
    foldedHeadingsField,
    markdownSyntaxHiding,
    imageProjection(resolveImageSrc),
    blockRhythmPlugin,
    EditorState.allowMultipleSelections.of(true),
    EditorView.contentAttributes.of({
      class: "tiptap",
      "data-editor-engine": "codemirror",
      "aria-label": "便签内容，首行为标题",
    }),
    EditorView.lineWrapping,
    EditorView.inputHandler.of((view, from, to, text) => {
      if (view.state.doc.length !== 0 || from !== 0 || to !== 0 || !text) return false;
      if (/^#{1,7}[ \t]/.test(text)) return false;
      if (/^[\r\n]+$/.test(text)) return true;
      const insert = `# ${text}`;
      view.dispatch({
        changes: { from: 0, to: 0, insert },
        selection: { anchor: insert.length },
      });
      return true;
    }),
    EditorView.domEventHandlers({
      paste(event, view) {
        const html = event.clipboardData?.getData("text/html");
        if (!html?.trim()) return false;
        const markdown = htmlToMarkdown(html);
        if (!markdown) return false;
        event.preventDefault();
        view.dispatch(view.state.replaceSelection(markdown));
        return true;
      },
    }),
    EditorView.updateListener.of(onChange),
    EditorView.theme({
      "&": { height: "100%" },
      ".cm-scroller": { overflow: "auto", fontFamily: "inherit" },
      ".cm-content": { minHeight: "100%", padding: "1.25rem 2.5rem 5rem" },
      ".cm-line": { padding: "0" },
      ".cm-gutters": { display: "none" },
      ".cm-activeLine": { backgroundColor: "transparent" },
      ".cm-selectionBackground": { backgroundColor: "rgb(191 219 254 / 0.65) !important" },
      ".cm-cursor": { borderLeftColor: "#2563eb" },
    }),
  ];
}

const markdownHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: "#0f172a", fontWeight: "700" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.link, color: "#2563eb", textDecoration: "underline" },
  { tag: tags.url, color: "#0369a1" },
  { tag: tags.monospace, color: "#be185d", backgroundColor: "#f8fafc" },
  { tag: tags.quote, color: "#475569" },
  { tag: tags.meta, color: "#94a3b8" },
]);
