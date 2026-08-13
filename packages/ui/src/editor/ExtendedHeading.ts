import {
  mergeAttributes,
  Node,
  textblockTypeInputRule,
  type MarkdownToken,
} from "@tiptap/core";

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface ExtendedHeadingOptions {
  levels: HeadingLevel[];
  HTMLAttributes: Record<string, unknown>;
}

/**
 * Tiptap's built-in heading follows HTML and stops at h6. QuickNote keeps the
 * same node name and adds h7 as an intentionally non-standard, round-trippable
 * extension for documents that need one more outline level.
 */
export const ExtendedHeading = Node.create<ExtendedHeadingOptions>({
  name: "heading",

  addOptions() {
    return {
      levels: [1, 2, 3, 4, 5, 6, 7],
      HTMLAttributes: {},
    };
  },

  content: "inline*",
  group: "block",
  defining: true,

  addAttributes() {
    return {
      level: { default: 1, rendered: false },
    };
  },

  parseHTML() {
    return this.options.levels.map((level) => ({
      tag: `h${level}`,
      attrs: { level },
    }));
  },

  renderHTML({ node, HTMLAttributes }) {
    const level = this.options.levels.includes(node.attrs.level)
      ? node.attrs.level
      : this.options.levels[0];
    return [`h${level}`, mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), 0];
  },

  markdownTokenName: "heading",

  parseMarkdown(token: MarkdownToken, helpers) {
    return helpers.createNode(
      "heading",
      { level: Number(token.depth) || 1 },
      helpers.parseInline(token.tokens || []),
    );
  },

  renderMarkdown(node, helpers) {
    const level = Math.min(7, Math.max(1, Number(node.attrs?.level) || 1));
    return `${"#".repeat(level)} ${helpers.renderChildren(node.content || [])}`;
  },

  // Marked treats seven hashes as a paragraph. Register the extra outline
  // syntax before its standard heading tokenizer gets a chance to do so.
  markdownTokenizer: {
    name: "headingSeven",
    level: "block",
    start: (source: string) => source.search(/^#{7}(?!#)[ \t]+/m),
    tokenize(source, _tokens, lexer) {
      const match = /^#{7}(?!#)[ \t]+([^\n]*?)(?:[ \t]+#*)?(?:\n|$)/.exec(source);
      if (!match) return undefined;
      const text = match[1]!.trim();
      return {
        type: "heading",
        raw: match[0],
        depth: 7,
        text,
        tokens: lexer.inlineTokens(text),
      };
    },
  },

  addCommands() {
    return {
      setHeading:
        (attributes: { level: HeadingLevel }) =>
        ({ commands }) => this.options.levels.includes(attributes.level)
          && commands.setNode(this.name, attributes),
      toggleHeading:
        (attributes: { level: HeadingLevel }) =>
        ({ commands }) => this.options.levels.includes(attributes.level)
          && commands.toggleNode(this.name, "paragraph", attributes),
    };
  },

  addKeyboardShortcuts() {
    return Object.fromEntries(this.options.levels.map((level) => [
      `Mod-Alt-${level}`,
      () => this.editor.commands.toggleHeading({ level } as never),
    ]));
  },

  addInputRules() {
    return this.options.levels.map((level) => textblockTypeInputRule({
      find: new RegExp(`^(#{${level}})\\s$`),
      type: this.type,
      getAttributes: { level },
    }));
  },
});
