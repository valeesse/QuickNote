import { ChevronDown, ChevronRight, ListTree } from "lucide-react";
import { useState } from "react";
import type { EditorView } from "@codemirror/view";
import type { HeadingEntry } from "../incremental/types";

export function IncrementalTableOfContents({ headings, view, onJump }: { headings: HeadingEntry[]; view: EditorView | null; onJump?: (heading: HeadingEntry) => void }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const toggle = (id: string) => setCollapsed((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const jump = (heading: HeadingEntry) => {
    if (onJump) return onJump(heading);
    if (!view) return;
    view.dispatch({ selection: { anchor: heading.from }, scrollIntoView: true });
    view.focus();
  };
  const branch = (items: HeadingEntry[]) => (
    <ul className="mt-1">
      {items.map((heading) => {
        const closed = collapsed.has(heading.id);
        return <li key={heading.id}>
          <div className="flex min-w-0 items-center rounded hover:bg-blue-50">
            {heading.children.length ? (
              <button type="button" className="flex h-6 w-6 shrink-0 items-center justify-center text-gray-400" onClick={() => toggle(heading.id)} aria-label={`${closed ? "展开" : "折叠"}${heading.text}`}>
                {closed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>
            ) : <span className="w-6 shrink-0" />}
            <button type="button" className="min-w-0 flex-1 truncate py-1 pr-2 text-left text-gray-600 hover:text-blue-700" onClick={() => jump(heading)} aria-label={`${heading.number} ${heading.text}`}>
              <span className="mr-1 text-gray-400">{heading.number}</span>{heading.text}
            </button>
          </div>
          {!closed && heading.children.length > 0 && <div className="ml-3 border-l border-gray-100 pl-1">{branch(heading.children)}</div>}
        </li>;
      })}
    </ul>
  );
  return (
    <div className="pointer-events-none absolute right-3 top-3 z-30">
      <nav className="pointer-events-auto max-h-96 w-64 overflow-y-auto rounded-lg border border-gray-200/90 bg-white/95 p-2 text-xs shadow-lg backdrop-blur" aria-label="文档目录">
        <div className="flex items-center gap-1.5 border-b border-gray-100 px-1.5 pb-2 font-semibold text-gray-700"><ListTree className="h-4 w-4 text-blue-600" />目录</div>
        {headings.length ? branch(headings) : <p className="px-2 py-3 text-center text-gray-400">暂无标题</p>}
      </nav>
    </div>
  );
}
