import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ElementType } from "react";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type { HeadingEntry } from "../incremental/types";
import { flattenHeadings } from "../incremental/headingIndex";
import { indexMarkdownBlocks, type MarkdownBlock } from "../incremental/blockIndex";
import { measureHeadingNumberGutter } from "../incremental/headingLayout";

interface MarkdownPreviewProps {
  markdown: string;
  headings: HeadingEntry[];
  resolveImageSrc?: (attachmentId: string) => Promise<string>;
  onScrollTopChange?: (show: boolean) => void;
  registerScroller?: (element: HTMLDivElement | null) => void;
  jumpTarget?: { from: number; nonce: number } | null;
}

const OVERSCAN_PX = 900;

export function MarkdownPreview({
  markdown, headings, resolveImageSrc, onScrollTopChange, registerScroller, jumpTarget,
}: MarkdownPreviewProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const measuredRef = useRef(new Map<string, number>());
  const frameRef = useRef<number | null>(null);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [viewport, setViewport] = useState({ top: 0, height: 800 });
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());
  const allBlocks = useMemo(() => indexMarkdownBlocks(markdown, headings), [markdown, headings]);
  const cardTitleFrom = useMemo(() => {
    const firstHeading = flattenHeadings(headings)[0];
    return firstHeading?.level === 1 && !markdown.slice(0, firstHeading.from).trim()
      ? firstHeading.from
      : -1;
  }, [headings, markdown]);
  const headingGutter = useMemo(
    () => measureHeadingNumberGutter(headings, cardTitleFrom),
    [cardTitleFrom, headings],
  );
  useEffect(() => {
    measuredRef.current.clear();
    setMeasureVersion((version) => version + 1);
  }, [markdown]);
  const collapsedHeadings = useMemo(
    () => flattenHeadings(headings).filter((heading) => collapsed.has(heading.from)),
    [collapsed, headings],
  );
  const blocks = useMemo(() => collapsedHeadings.length
    ? allBlocks.filter((block) => !collapsedHeadings.some((heading) => block.from > heading.from && block.from < heading.sectionTo))
    : allBlocks,
  [allBlocks, collapsedHeadings]);
  const layout = useMemo(() => {
    const offsets = new Array<number>(blocks.length + 1).fill(0);
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]!;
      offsets[index + 1] = offsets[index]! + (measuredRef.current.get(block.id) ?? block.estimatedHeight);
    }
    return { offsets, total: offsets[offsets.length - 1] ?? 0 };
  }, [blocks, measureVersion]);
  const range = useMemo(() => {
    const start = lowerBound(layout.offsets, Math.max(0, viewport.top - OVERSCAN_PX));
    const end = Math.min(blocks.length, lowerBound(layout.offsets, viewport.top + viewport.height + OVERSCAN_PX) + 1);
    return { start: Math.max(0, start - 1), end };
  }, [blocks.length, layout.offsets, viewport]);

  useLayoutEffect(() => {
    const element = scrollerRef.current;
    if (!element) return;
    registerScroller?.(element);
    const update = () => {
      setViewport({ top: element.scrollTop, height: element.clientHeight });
      onScrollTopChange?.(element.scrollTop > 480);
    };
    const schedule = () => {
      if (frameRef.current !== null) return;
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        update();
      });
    };
    update();
    element.addEventListener("scroll", schedule, { passive: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(element);
    return () => {
      registerScroller?.(null);
      element.removeEventListener("scroll", schedule);
      resize.disconnect();
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    };
  }, [onScrollTopChange, registerScroller]);

  useEffect(() => {
    if (!jumpTarget || !scrollerRef.current) return;
    const index = blocks.findIndex((block) => block.from === jumpTarget.from);
    if (index >= 0) scrollerRef.current.scrollTop = layout.offsets[index] ?? 0;
  }, [blocks, jumpTarget, layout.offsets]);

  const recordHeight = useCallback((block: MarkdownBlock, height: number) => {
    if (Math.abs((measuredRef.current.get(block.id) ?? block.estimatedHeight) - height) < 0.5) return;
    measuredRef.current.set(block.id, height);
    setMeasureVersion((version) => version + 1);
  }, []);
  const toggle = (heading: HeadingEntry) => setCollapsed((current) => {
    const next = new Set(current);
    if (next.has(heading.from)) next.delete(heading.from); else next.add(heading.from);
    return next;
  });

  return (
    <div ref={scrollerRef} className="markdown-preview-scroller absolute inset-0 overflow-auto" data-testid="markdown-preview">
      <article className="markdown-preview" style={{
        minHeight: layout.total,
        "--md-heading-gutter": `${headingGutter}px`,
      } as CSSProperties}>
        <div aria-hidden="true" style={{ height: layout.offsets[range.start] ?? 0 }} />
        {blocks.slice(range.start, range.end).map((block) => (
          <PreviewBlock
            key={block.id}
            block={block}
            markdown={markdown}
            cardTitle={block.heading?.from === cardTitleFrom}
            collapsed={Boolean(block.heading && collapsed.has(block.heading.from))}
            onToggle={toggle}
            resolveImageSrc={resolveImageSrc}
            onHeight={recordHeight}
          />
        ))}
        <div aria-hidden="true" style={{ height: Math.max(0, layout.total - (layout.offsets[range.end] ?? layout.total)) }} />
      </article>
    </div>
  );
}

function PreviewBlock({
  block, markdown, cardTitle, collapsed, onToggle, resolveImageSrc, onHeight,
}: {
  block: MarkdownBlock;
  markdown: string;
  cardTitle: boolean;
  collapsed: boolean;
  onToggle: (heading: HeadingEntry) => void;
  resolveImageSrc?: (attachmentId: string) => Promise<string>;
  onHeight: (block: MarkdownBlock, height: number) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const source = markdown.slice(block.from, block.to);
  const html = useMemo(() => block.heading
    ? sanitizeInline(block.heading.text)
    : block.kind === "paragraphs"
      ? source.split("\n").map((line) => DOMPurify.sanitize(marked.parse(line, { gfm: true, breaks: false, async: false }) as string)).join("")
    : DOMPurify.sanitize(marked.parse(source, { gfm: true, breaks: false, async: false }) as string),
  [block.heading, block.kind, source]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => onHeight(block, element.getBoundingClientRect().height);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [block, onHeight]);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    for (const link of element.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
    if (!resolveImageSrc) return;
    for (const image of element.querySelectorAll<HTMLImageElement>('img[src^="attachment://"]')) {
      const id = image.getAttribute("src")?.slice("attachment://".length);
      if (id) void resolveImageSrc(id).then((url) => { if (image.isConnected) image.src = url; }).catch(() => { image.alt ||= "附件缺失"; });
    }
  }, [html, resolveImageSrc]);

  const heading = block.heading;
  if (heading) {
    const HeadingTag = `h${Math.min(6, heading.level)}` as ElementType;
    return (
      <div ref={ref} className={`markdown-preview-block markdown-preview-heading markdown-preview-heading-${heading.level}${cardTitle ? " markdown-preview-card-title" : ""}`} data-source-from={block.from}>
        <HeadingTag>
          {!cardTitle && <button
            type="button"
            className="markdown-preview-heading-number"
            onClick={() => onToggle(heading)}
            aria-label={`${collapsed ? "展开" : "折叠"}${heading.text}`}
            aria-expanded={!collapsed}
            title={`${collapsed ? "展开" : "折叠"}“${heading.text}”`}
            data-collapsed={collapsed}
          >{heading.number}</button>}
          <span dangerouslySetInnerHTML={{ __html: html }} />
        </HeadingTag>
      </div>
    );
  }
  if (block.kind === "empty") {
    return <div ref={ref} className="markdown-preview-block markdown-preview-empty-paragraph" data-source-from={block.from} aria-hidden="true" />;
  }
  return <div ref={ref} className="markdown-preview-block" data-source-from={block.from} dangerouslySetInnerHTML={{ __html: html }} />;
}

function sanitizeInline(source: string) {
  return DOMPurify.sanitize(marked.parseInline(source, { gfm: true, async: false }) as string);
}

function lowerBound(values: number[], target: number) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((values[middle] ?? 0) < target) low = middle + 1; else high = middle;
  }
  return low;
}
