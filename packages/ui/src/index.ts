// Shared UI components
export { ClipboardPanel, ClipboardCard } from "./components/ClipboardPanel";
export { EmptyState } from "./components/EmptyState";
export { EditorSkeleton } from "./components/EditorSkeleton";
export { NoteCard, NoteSectionLabel } from "./components/NoteCard";
export type { NoteCardProps } from "./components/NoteCard";
export { TrashPanel } from "./components/TrashPanel";
export { HistoryPanel } from "./components/HistoryPanel";
export { Sidebar } from "./components/Sidebar";
export { FindReplacePanel } from "./components/FindReplacePanel";
export type { SidebarProps, SidebarSyncStatus } from "./components/Sidebar";
export { useFindReplace } from "./hooks/useFindReplace";
export type { FindReplaceControls, TextMatch } from "./hooks/useFindReplace";
export type { InsertedEditorImage } from "./editor/types";
export { useYjsDoc } from "./editor/useYjsDoc";
export type { YjsDocState } from "./editor/useYjsDoc";
export { streamMarkdownDocument } from "./incremental/documentImport";
export type { DocumentImportBlock, DocumentImportManifest } from "./incremental/documentImport";
export { SharedNoteEditor } from "./components/NoteEditor";
export type { SharedNoteEditorProps } from "./components/NoteEditor";

// Utility functions
export { compressImageToDataUrl } from "./utils/image";
export { pickImageFile } from "./utils/file";
export { formatSaveStatus, sanitizeFilename, formatRelativeTime } from "./utils/format";
export { stripHtml, stripMarkdown } from "./utils/html";
export { clipboardItemToNoteContent, escapeHtml } from "./utils/clipboard";
