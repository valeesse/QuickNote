import TurndownService from "turndown";

const HTML_PREFIX = /^\s*<(?:!doctype|html|body|main|p|h[1-7]|div|ul|ol|blockquote|pre|table|img)\b/i;

export function normalizeStoredContent(content: string): string {
  return normalizeMarkdown(HTML_PREFIX.test(content) ? htmlToMarkdown(content) : content);
}

/** Converts browser and Microsoft Word clipboard HTML into the shared Markdown model. */
export function htmlToMarkdown(content: string): string {
  const normalized = typeof DOMParser === "undefined" ? content : normalizeClipboardHtml(content);
  const turndown = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
  });
  turndown.addRule("headingSeven", {
    filter: (node) => node.nodeName === "H7",
    replacement: (inner) => `\n\n####### ${inner.trim()}\n\n`,
  });
  turndown.addRule("attachmentImage", {
    filter: "img",
    replacement: (_inner, node) => {
      const image = node as HTMLImageElement;
      return `![${escapeMarkdown(image.alt || "图片")}](${image.getAttribute("src") || ""})`;
    },
  });
  turndown.addRule("wordListParagraph", {
    filter: (node) => node.nodeName === "P" && (node as HTMLElement).dataset.wordList !== undefined,
    replacement: (inner, node) => {
      const paragraph = node as HTMLElement;
      const level = Math.max(1, Number.parseInt(paragraph.dataset.wordListLevel || "1", 10));
      const marker = paragraph.dataset.wordList === "ordered"
        ? paragraph.dataset.wordListMarker || "1."
        : "-";
      return `\n${"  ".repeat(level - 1)}${marker} ${inner.trim().replace(/\n+/g, " ")}\n`;
    },
  });
  turndown.addRule("strikethrough", {
    filter: (node) => ["DEL", "S", "STRIKE"].includes(node.nodeName),
    replacement: (inner) => inner.trim() ? `~~${inner}~~` : "",
  });
  turndown.addRule("markdownTable", {
    filter: "table",
    replacement: (_inner, node) => tableToMarkdown(node as HTMLTableElement),
  });
  return normalizeMarkdown(turndown.turndown(normalized));
}

/** One-way cleanup for legacy HTML/Word projections. It never changes ordinary
 * inline Markdown outside headings. */
export function normalizeMarkdown(content: string): string {
  const normalized = content
    .replace(/\r\n?/g, "\n")
    .replace(/\*{4}([^*\n]+)\*{4}/g, "**$1**")
    .split("\n")
    .map((line) => {
      const heading = /^(#{1,7})([ \t]+)(.*)$/.exec(line);
      if (!heading) return line.replace(/[ \t]+$/g, "");
      const level = heading[1]!.length;
      let text = heading[3]!.trim().replace(/[ \t]+#+[ \t]*$/, "");
      const strong = /^(?:\*\*|__)([\s\S]*)(?:\*\*|__)$/.exec(text);
      if (strong?.[1]) text = strong[1].trim();
      const prefix = text.match(/^((?:\d+(?:\.\d+)*)[.、]?|[一二三四五六七八九十百]+、)\s+/);
      if (prefix?.[1]) {
        const numeric = prefix[1].replace(/[.、]$/, "");
        if (level === 1 || (/^\d+(?:\.\d+)+$/.test(numeric) && numeric.split(".").length === level)) {
          text = text.slice(prefix[0].length);
        }
      }
      return `${heading[1]} ${text || "无标题"}`;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return normalized;
}

export function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_[\]{}()#+.!|>-])/g, "\\$1");
}

export function markdownTitle(content: string): string {
  const line = content.split(/\r?\n/, 1)[0]?.replace(/^#{1,7}\s+/, "").trim();
  return line?.slice(0, 100) || "无标题";
}

function normalizeClipboardHtml(content: string): string {
  const doc = new DOMParser().parseFromString(content, "text/html");
  const headingClasses = wordHeadingClasses(doc);
  for (const paragraph of Array.from(doc.body.querySelectorAll("p"))) {
    const level = wordHeadingLevel(paragraph, headingClasses);
    if (level) {
      const heading = doc.createElement(`h${level}`);
      heading.replaceChildren(...Array.from(paragraph.childNodes));
      paragraph.replaceWith(heading);
      stripExistingHeadingNumber(heading);
      continue;
    }
    normalizeWordListParagraph(paragraph);
  }
  normalizeInlineWordStyles(doc);
  doc.querySelectorAll("script, style, meta, link, xml, o\\:p").forEach((node) => node.remove());
  return doc.body.innerHTML;
}

function wordHeadingClasses(doc: Document): Map<string, number> {
  const classes = new Map<string, number>();
  const css = Array.from(doc.querySelectorAll("style"), (style) => style.textContent || "").join("\n");
  for (const match of css.matchAll(/\.([\w-]+)[^{]*\{([^}]+)\}/g)) {
    const name = match[1];
    const body = match[2];
    if (!name || !body) continue;
    const styleName = body.match(/mso-style-name\s*:\s*["']?(?:Heading|标题)\s*([1-7])/i);
    const outline = body.match(/mso-outline-level\s*:\s*([1-7])/i);
    const level = Number.parseInt(styleName?.[1] || outline?.[1] || "", 10);
    if (level >= 1 && level <= 7) classes.set(name.toLowerCase(), level);
  }
  return classes;
}

function wordHeadingLevel(paragraph: HTMLParagraphElement, headingClasses: Map<string, number>): number | null {
  for (const className of Array.from(paragraph.classList)) {
    const mapped = headingClasses.get(className.toLowerCase());
    if (mapped) return mapped;
    const direct = className.match(/(?:mso)?heading[-_ ]?([1-7])/i);
    if (direct?.[1]) return Number.parseInt(direct[1], 10);
  }
  const style = paragraph.getAttribute("style") || "";
  const outline = style.match(/mso-outline-level\s*:\s*([1-7])/i);
  if (outline?.[1]) return Number.parseInt(outline[1], 10);
  const ariaLevel = Number.parseInt(paragraph.getAttribute("aria-level") || "", 10);
  return ariaLevel >= 1 && ariaLevel <= 7 ? ariaLevel : null;
}

function normalizeWordListParagraph(paragraph: HTMLParagraphElement) {
  const style = paragraph.getAttribute("style") || "";
  const marker = Array.from(paragraph.querySelectorAll<HTMLElement>("span"))
    .find((span) => /mso-list\s*:\s*ignore/i.test(span.getAttribute("style") || ""));
  if (!marker && !/mso-list\s*:/i.test(style) && !/MsoListParagraph/i.test(paragraph.className)) return;
  const markerText = marker?.textContent?.replace(/\u00a0/g, " ").trim() || "";
  const ordered = /(?:\d+|[a-z]+|[ivxlcdm]+)[.)、]?$/i.test(markerText);
  paragraph.dataset.wordList = ordered ? "ordered" : "bullet";
  paragraph.dataset.wordListLevel = style.match(/\blevel(\d+)\b/i)?.[1] || "1";
  if (ordered) {
    const normalizedMarker = markerText.match(/(?:\d+|[a-z]+|[ivxlcdm]+)[.)、]?$/i)?.[0] || "1.";
    paragraph.dataset.wordListMarker = /[.)、]$/.test(normalizedMarker) ? normalizedMarker : `${normalizedMarker}.`;
  }
  marker?.remove();
}

function normalizeInlineWordStyles(doc: Document) {
  for (const span of Array.from(doc.body.querySelectorAll("span")).reverse()) {
    const style = span.getAttribute("style") || "";
    const bold = /(?:font-weight|mso-bidi-font-weight)\s*:\s*(?:bold|[6-9]00)/i.test(style);
    const italic = /(?:font-style|mso-bidi-font-style)\s*:\s*italic/i.test(style);
    const strike = /text-decoration[^;]*(?:line-through|strike)/i.test(style);
    if (!bold && !italic && !strike) continue;
    let wrapper: HTMLElement = span;
    if (bold) wrapper = wrapContents(doc, wrapper, "strong");
    if (italic) wrapper = wrapContents(doc, wrapper, "em");
    if (strike) wrapper = wrapContents(doc, wrapper, "del");
  }
}

function wrapContents(doc: Document, source: HTMLElement, tag: "strong" | "em" | "del"): HTMLElement {
  const wrapper = doc.createElement(tag);
  wrapper.replaceChildren(...Array.from(source.childNodes));
  source.replaceWith(wrapper);
  return wrapper;
}

function stripExistingHeadingNumber(heading: HTMLElement) {
  const prefix = (heading.textContent || "").match(/^\s*(?:\d+(?:\.\d+)*[.、]?|[一二三四五六七八九十百]+、)\s+/)?.[0];
  if (!prefix) return;
  let remaining = prefix.length;
  const walker = heading.ownerDocument.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
  while (remaining > 0) {
    const node = walker.nextNode() as Text | null;
    if (!node) break;
    const consumed = Math.min(remaining, node.data.length);
    node.data = node.data.slice(consumed);
    remaining -= consumed;
  }
}

function tableToMarkdown(table: HTMLTableElement): string {
  const rows = Array.from(table.rows, (row) => Array.from(row.cells, (cell) =>
    (cell.textContent || "").replace(/\s+/g, " ").trim().replace(/\|/g, "\\|")
  ));
  if (rows.length === 0) return "";
  const columns = Math.max(...rows.map((row) => row.length));
  const normalize = (row: string[]) => [...row, ...Array(Math.max(0, columns - row.length)).fill("")];
  const lines = [normalize(rows[0]!), Array(columns).fill("---"), ...rows.slice(1).map(normalize)];
  return `\n\n${lines.map((row) => `| ${row.join(" | ")} |`).join("\n")}\n\n`;
}
