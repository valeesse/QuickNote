import {
  Bold, Code, Copy, FileDown, FileUp, ImagePlus, Italic, List, ListOrdered,
  BookOpen, ListTree, Minus, Pencil, Quote, Search, Strikethrough, Table2,
} from "lucide-react";
import type { EditorView } from "@codemirror/view";
import { openSearchPanel } from "@codemirror/search";
import { insertTable, toggleHeading, toggleLinePrefix, wrapSelection } from "../incremental/editorCommands";
import { sanitizeFilename } from "../utils/format";
import { ToolbarButton, ToolbarDivider } from "./ToolbarPrimitives";

export function IncrementalToolbar({
  view,
  title,
  showTableOfContents,
  onToggleTableOfContents,
  onImport,
  onImportFile,
  onInsertImage,
  viewMode,
  onToggleViewMode,
}: {
  view: EditorView | null;
  title: string;
  showTableOfContents: boolean;
  onToggleTableOfContents: () => void;
  onImport: (markdown: string) => void;
  onImportFile?: (file: File) => Promise<void>;
  onInsertImage: () => void;
  viewMode: "source" | "preview";
  onToggleViewMode: () => void;
}) {
  const withView = (action: (active: EditorView) => void) => () => view && action(view);
  const importMarkdown = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".md,.markdown,text/markdown,text/plain";
    input.onchange = async (event) => {
      const file = (event.target as HTMLInputElement).files?.[0];
      if (!file) return;
      if (onImportFile) await onImportFile(file);
      else onImport(await file.text());
    };
    input.click();
  };
  const markdown = () => view?.state.doc.toString() ?? "";
  const copy = async () => navigator.clipboard.writeText(markdown());
  const exportFile = () => {
    const blob = new Blob([markdown()], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${sanitizeFilename(title || "QuickNote")}.md`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex flex-wrap items-center gap-1 border-b border-gray-100 px-8 py-2">
      {[1, 2, 3, 4].map((level) => (
        <ToolbarButton key={level} onClick={withView((active) => toggleHeading(active, level))} title={`标题 ${level}`}>
          H{level}
        </ToolbarButton>
      ))}
      <ToolbarDivider />
      <ToolbarButton onClick={withView((active) => wrapSelection(active, "**"))} title="粗体 (Ctrl+B)"><Bold className="h-4 w-4" /></ToolbarButton>
      <ToolbarButton onClick={withView((active) => wrapSelection(active, "*"))} title="斜体 (Ctrl+I)"><Italic className="h-4 w-4" /></ToolbarButton>
      <ToolbarButton onClick={withView((active) => wrapSelection(active, "~~"))} title="删除线"><Strikethrough className="h-4 w-4" /></ToolbarButton>
      <ToolbarButton onClick={withView((active) => wrapSelection(active, "`"))} title="行内代码"><Code className="h-4 w-4" /></ToolbarButton>
      <ToolbarDivider />
      <ToolbarButton onClick={withView((active) => toggleLinePrefix(active, "- "))} title="无序列表"><List className="h-4 w-4" /></ToolbarButton>
      <ToolbarButton onClick={withView((active) => toggleLinePrefix(active, "1. "))} title="有序列表"><ListOrdered className="h-4 w-4" /></ToolbarButton>
      <ToolbarButton onClick={withView((active) => toggleLinePrefix(active, "> "))} title="引用"><Quote className="h-4 w-4" /></ToolbarButton>
      <ToolbarButton onClick={withView((active) => active.dispatch(active.state.replaceSelection("\n---\n")))} title="分割线"><Minus className="h-4 w-4" /></ToolbarButton>
      <ToolbarDivider />
      <ToolbarButton onClick={onInsertImage} title="插入图片"><ImagePlus className="h-4 w-4" /></ToolbarButton>
      <ToolbarButton onClick={withView(insertTable)} title="插入表格"><Table2 className="h-4 w-4" /></ToolbarButton>
      <ToolbarDivider />
      <ToolbarButton onClick={importMarkdown} title="导入 Markdown"><FileUp className="h-4 w-4" /></ToolbarButton>
      <ToolbarButton onClick={() => void copy()} title="复制为 Markdown"><Copy className="h-4 w-4" /></ToolbarButton>
      <ToolbarButton onClick={exportFile} title="导出 Markdown"><FileDown className="h-4 w-4" /></ToolbarButton>
      <ToolbarButton onClick={onToggleTableOfContents} active={showTableOfContents} title={showTableOfContents ? "隐藏悬浮目录" : "显示悬浮目录"}>
        <ListTree className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton onClick={onToggleViewMode} active={viewMode === "preview"} title={viewMode === "source" ? "切换到阅读视图" : "切换到 Markdown 编辑"}>
        {viewMode === "source" ? <BookOpen className="h-4 w-4" /> : <Pencil className="h-4 w-4" />}
      </ToolbarButton>
      <ToolbarButton onClick={withView((active) => { openSearchPanel(active); active.focus(); })} title="查找替换 (Ctrl+F)"><Search className="h-4 w-4" /></ToolbarButton>
    </div>
  );
}
