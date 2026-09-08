import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ChangeSet, EditorState } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import type { Note, NotePatchAck, SaveStatus, TagSummary, TextPatch } from "@contracts";
import { createEditorExtensions, headingIndexField } from "../incremental/extensions";
import { normalizeStoredContent } from "../incremental/content";
import type { HeadingEntry } from "../incremental/types";
import type { InsertedEditorImage } from "../editor/types";
import { compressImageToDataUrl } from "../utils/image";
import { pickImageFile } from "../utils/file";
import { IncrementalToolbar } from "./IncrementalToolbar";
import { IncrementalTableOfContents } from "./IncrementalTableOfContents";
import { ArrowUp } from "lucide-react";
import { acknowledgeJournal, journalPatches, pendingJournal } from "../incremental/patchJournal";
import { hasDirtyMarkdownProjection, useYjsDoc, type YjsDocState } from "../editor/useYjsDoc";
import { bindMarkdownYText, type MarkdownYjsBinding } from "../incremental/markdownYjsBinding";
import { encodeStateVector } from "../editor/yjsProtocol";

export interface IncrementalNoteEditorProps {
  note: Note;
  tags: TagSummary[];
  saveStatus: SaveStatus;
  errorMessage: string | null;
  isSyncing?: boolean;
  websocketUrl?: string | null;
  onUpdate: (id: string, content: string) => void;
  onImportFile?: (id: string, baseVersion: number, file: File) => Promise<void>;
  onPatch?: (id: string, baseVersion: number, patches: TextPatch[]) => Promise<NotePatchAck>;
  onPatchSaved?: (id: string, ack: NotePatchAck) => void;
  onDocumentMounted?: (id: string) => void;
  onUpdateTags: (noteId: string, tags: string[]) => void;
  onOpenHistory?: () => void;
  saveImage: (file: File, dataUrl: string) => Promise<InsertedEditorImage>;
  resolveImageSrc: (attachmentId: string) => Promise<string>;
}

const TOC_STORAGE_KEY = "quicknote-show-table-of-contents";
const DRAFT_JOURNAL_KEY = "quicknote-draft-journal-v1";
const MAX_JOURNALED_CHARACTERS = 2 * 1024 * 1024;
const VIEW_MODE_STORAGE_KEY = "quicknote-markdown-view-mode";
const MarkdownPreview = lazy(() => import("./MarkdownPreview").then((module) => ({ default: module.MarkdownPreview })));

export function IncrementalNoteEditor({
  note, tags, saveStatus, errorMessage, isSyncing, websocketUrl, onUpdate, onImportFile, onPatch, onPatchSaved, onDocumentMounted, onUpdateTags, onOpenHistory, saveImage, resolveImageSrc,
}: IncrementalNoteEditorProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onUpdateRef = useRef(onUpdate);
  const noteIdRef = useRef(note.id);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const patchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingChangesRef = useRef<ChangeSet | null>(null);
  const versionRef = useRef(note.version);
  const patchQueueRef = useRef(Promise.resolve());
  const recoveredJournalKeysRef = useRef<number[]>([]);
  const [view, setView] = useState<EditorView | null>(null);
  const [headings, setHeadings] = useState<HeadingEntry[]>([]);
  const [showToc, setShowToc] = useState(() => localStorage.getItem(TOC_STORAGE_KEY) === "true");
  const [tagInput, setTagInput] = useState("");
  const [incrementalSaveStatus, setIncrementalSaveStatus] = useState<SaveStatus>("saved");
  const [incrementalError, setIncrementalError] = useState<string | null>(null);
  const [showScrollTop, setShowScrollTop] = useState(false);
  const [viewMode, setViewMode] = useState<"source" | "preview">(() => localStorage.getItem(VIEW_MODE_STORAGE_KEY) === "preview" ? "preview" : "source");
  // Keep the second full-text string only while the read projection is visible.
  // For a 45 MiB note this avoids retaining another ~90 MiB UTF-16 copy in
  // ordinary source editing.
  const [previewMarkdown, setPreviewMarkdown] = useState(() => viewMode === "preview" ? normalizeStoredContent(note.content || "") : "");
  const [previewJump, setPreviewJump] = useState<{ from: number; nonce: number } | null>(null);
  const previewScrollerRef = useRef<HTMLDivElement | null>(null);
  const bootstrapProjectionRef = useRef({ noteId: note.id, markdown: normalizeStoredContent(note.content || "") });
  if (bootstrapProjectionRef.current.noteId !== note.id || note.content) {
    bootstrapProjectionRef.current = { noteId: note.id, markdown: normalizeStoredContent(note.content || "") };
  }
  const bindingRef = useRef<MarkdownYjsBinding | null>(null);
  const collaborationRef = useRef<YjsDocState | null>(null);
  const projectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const collaborationChangesRef = useRef<ChangeSet | null>(null);
  const collaborationBaseVectorRef = useRef("");
  const collaborationNeedsFullProjectionRef = useRef(false);
  const viewModeRef = useRef(viewMode);
  const collaboration = useYjsDoc({
    noteId: note.id,
    state: note.yjs_state,
    stateVersion: note.yjs_state_version,
    websocketUrl,
    collaborative: Boolean(websocketUrl),
  });
  const editorReady = !websocketUrl || collaboration.isReady;

  useEffect(() => { onUpdateRef.current = onUpdate; }, [onUpdate]);
  useEffect(() => { noteIdRef.current = note.id; }, [note.id]);
  useEffect(() => { collaborationRef.current = collaboration; }, [collaboration]);
  useEffect(() => { viewModeRef.current = viewMode; }, [viewMode]);
  useEffect(() => {
    if (incrementalSaveStatus === "error" && saveStatus === "saved") {
      setIncrementalError(null);
      setIncrementalSaveStatus("saved");
      clearDraftJournal(note.id);
    }
  }, [incrementalSaveStatus, note.id, saveStatus]);

  useEffect(() => {
    if (!editorReady) return;
    const mount = mountRef.current;
    if (!mount) return;
    versionRef.current = note.version;
    pendingChangesRef.current = null;
    setIncrementalSaveStatus("saved");
    setIncrementalError(null);
    const collaborativeText = websocketUrl ? collaboration.doc.getText("markdown") : null;
    let initialContent: string | null = collaborativeText?.length
      ? collaborativeText.toString()
      : bootstrapProjectionRef.current.markdown;
    if (viewModeRef.current === "preview") setPreviewMarkdown(initialContent);
    else setPreviewMarkdown("");
    const flushPatches = () => {
      const changes = pendingChangesRef.current;
      if (!changes || !onPatch) return;
      pendingChangesRef.current = null;
      const patches: TextPatch[] = [];
      changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        patches.push({ from: fromA, to: toA, insert: inserted.toString() });
      });
      setIncrementalSaveStatus("saving");
      patchQueueRef.current = patchQueueRef.current.then(async () => {
        const journalKey = await journalPatches(noteIdRef.current, versionRef.current, patches);
        const saved = await onPatch(noteIdRef.current, versionRef.current, patches);
        await acknowledgeJournal(journalKey);
        const recoveredKeys = recoveredJournalKeysRef.current.splice(0);
        await Promise.all(recoveredKeys.map((key) => acknowledgeJournal(key)));
        versionRef.current = saved.version;
        onPatchSaved?.(noteIdRef.current, saved);
        setIncrementalError(null);
        setIncrementalSaveStatus(pendingChangesRef.current ? "saving" : "saved");
        if (!pendingChangesRef.current) clearDraftJournal(noteIdRef.current);
      }).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        setIncrementalError(message);
        setIncrementalSaveStatus("error");
        // A full save is the conflict-recovery path. It is deliberately rare;
        // normal editing always uses compact patches.
        onUpdateRef.current(noteIdRef.current, active.state.doc.toString());
      });
    };
    const flushCollaborativeProjection = () => {
      const changes = collaborationChangesRef.current;
      if (!changes) return;
      collaborationChangesRef.current = null;
      const baseStateVector = collaborationBaseVectorRef.current;
      collaborationBaseVectorRef.current = "";
      const needsFull = collaborationNeedsFullProjectionRef.current;
      collaborationNeedsFullProjectionRef.current = false;
      const currentMarkdown = () => (viewRef.current ?? active).state.doc.toString();
      if (needsFull || !baseStateVector) {
        collaborationRef.current?.sendMarkdownProjection(currentMarkdown());
        return;
      }
      const patches: TextPatch[] = [];
      changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        patches.push({ from: fromA, to: toA, insert: inserted.toString() });
      });
      collaborationRef.current?.sendMarkdownPatches(patches, baseStateVector, currentMarkdown);
    };
    const onChange = (update: ViewUpdate) => {
      if (update.docChanged) {
        const baseStateVector = websocketUrl ? encodeStateVector(collaboration.doc) : "";
        const isLocalCollaborativeChange = bindingRef.current?.push(update) ?? false;
        setHeadings(update.state.field(headingIndexField).headings);
        if (viewModeRef.current === "preview") setPreviewMarkdown(update.state.doc.toString());
        persistSmallDraft(noteIdRef.current, update.state.doc);
        if (websocketUrl) {
          if (!isLocalCollaborativeChange) {
            if (collaborationChangesRef.current) collaborationNeedsFullProjectionRef.current = true;
            return;
          }
          if (!collaborationNeedsFullProjectionRef.current) {
            if (!collaborationChangesRef.current) collaborationBaseVectorRef.current = baseStateVector;
            collaborationChangesRef.current = collaborationChangesRef.current
              ? collaborationChangesRef.current.compose(update.changes)
              : update.changes;
          }
          if (projectionTimerRef.current) clearTimeout(projectionTimerRef.current);
          projectionTimerRef.current = setTimeout(() => {
            projectionTimerRef.current = null;
            flushCollaborativeProjection();
          }, 700);
          return;
        }
        if (onPatch) {
          pendingChangesRef.current = pendingChangesRef.current
            ? pendingChangesRef.current.compose(update.changes)
            : update.changes;
          setIncrementalSaveStatus("saving");
          if (patchTimerRef.current) clearTimeout(patchTimerRef.current);
          patchTimerRef.current = setTimeout(flushPatches, 300);
        } else {
          if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
          saveTimerRef.current = setTimeout(() => {
            onUpdateRef.current(noteIdRef.current, update.view.state.doc.toString());
          }, 500);
        }
      }
    };
    const active = new EditorView({
      parent: mount,
      state: EditorState.create({ doc: initialContent, extensions: createEditorExtensions(onChange, resolveImageSrc) }),
    });
    initialContent = null;
    viewRef.current = active;
    Object.assign(mount, { editorView: active });
    setView(active);
    setHeadings(active.state.field(headingIndexField).headings);
    onDocumentMounted?.(note.id);
    void pendingJournal(note.id).then(async (entries) => {
      if (viewRef.current !== active) return;
      for (const entry of entries) {
        try {
          active.dispatch({ changes: entry.patches });
          if (entry.key !== undefined) recoveredJournalKeysRef.current.push(entry.key);
        } catch {
          break;
        }
      }
    });
    const scroller = active.scrollDOM;
    const trackScroll = () => setShowScrollTop(scroller.scrollTop > 480);
    scroller.addEventListener("scroll", trackScroll, { passive: true });
    return () => {
      if (patchTimerRef.current) clearTimeout(patchTimerRef.current);
      if (projectionTimerRef.current) {
        clearTimeout(projectionTimerRef.current);
        projectionTimerRef.current = null;
      }
      flushCollaborativeProjection();
      flushPatches();
      if (!onPatch && saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        onUpdateRef.current(noteIdRef.current, active.state.doc.toString());
      }
      viewRef.current = null;
      bindingRef.current?.destroy();
      bindingRef.current = null;
      scroller.removeEventListener("scroll", trackScroll);
      delete (mount as HTMLDivElement & { editorView?: EditorView }).editorView;
      active.destroy();
    };
  }, [note.id, websocketUrl, editorReady]);

  useEffect(() => {
    if (!websocketUrl || !collaboration.isReady || !view) return;
    const binding = bindMarkdownYText(
      view,
      collaboration.doc.getText("markdown"),
      bootstrapProjectionRef.current.markdown,
      collaboration.shouldBootstrap,
      note.yjs_state_version === 0,
    );
    bindingRef.current = binding;
    if (hasDirtyMarkdownProjection(note.id)) {
      collaboration.sendMarkdownProjection(view.state.doc.toString());
    }
    return () => {
      if (bindingRef.current === binding) bindingRef.current = null;
      binding.destroy();
    };
  }, [collaboration.doc, collaboration.isReady, collaboration.shouldBootstrap, note.id, view, websocketUrl]);

  const replaceDocument = useCallback((markdown: string) => {
    const active = viewRef.current;
    if (!active) return;
    active.dispatch({ changes: { from: 0, to: active.state.doc.length, insert: markdown } });
    if (viewModeRef.current === "preview") setPreviewMarkdown(markdown);
  }, []);

  const addImage = useCallback(() => pickImageFile(async (file) => {
    const active = viewRef.current;
    if (!active) return;
    const dataUrl = await compressImageToDataUrl(file);
    const image = await saveImage(file, dataUrl);
    const source = image.attachmentId ? `attachment://${image.attachmentId}` : image.src;
    const markdown = `![${image.alt || file.name}](${source})`;
    const selection = active.state.selection.main;
    const before = active.state.sliceDoc(0, selection.from);
    const after = active.state.sliceDoc(selection.to);
    const leading = !before ? "" : before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
    const trailing = !after ? "" : after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
    const insert = `${leading}${markdown}${trailing}`;
    active.dispatch({
      changes: { from: selection.from, to: selection.to, insert },
      selection: { anchor: selection.from + leading.length + markdown.length },
    });
    active.focus();
  }), [saveImage]);

  const toggleToc = () => setShowToc((current) => {
    const next = !current;
    localStorage.setItem(TOC_STORAGE_KEY, String(next));
    return next;
  });
  const toggleViewMode = useCallback(() => setViewMode((current) => {
    const next = current === "source" ? "preview" : "source";
    if (next === "preview" && viewRef.current) setPreviewMarkdown(viewRef.current.state.doc.toString());
    if (next === "source") setPreviewMarkdown("");
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, next);
    if (next === "source") requestAnimationFrame(() => viewRef.current?.requestMeasure());
    return next;
  }), []);
  const registerPreviewScroller = useCallback((element: HTMLDivElement | null) => {
    previewScrollerRef.current = element;
  }, []);
  const scrollToTop = useCallback(() => {
    if (viewMode === "preview") {
      previewScrollerRef.current?.scrollTo({ top: 0 });
      return;
    }
    const active = viewRef.current;
    if (!active) return;
    // Let CodeMirror resolve the target against its virtual document rather than
    // animating the native scroller while line heights are still being measured.
    active.dispatch({ effects: EditorView.scrollIntoView(0, { y: "start" }) });
    active.scrollDOM.scrollTop = 0;
    requestAnimationFrame(() => {
      if (viewRef.current === active) active.scrollDOM.scrollTop = 0;
    });
  }, [viewMode]);
  const noteTags = note.tags ?? [];
  const addTag = (raw = tagInput) => {
    const value = raw.trim().replace(/^#/, "").trim();
    if (!value || noteTags.some((tag) => tag.toLowerCase() === value.toLowerCase())) return;
    onUpdateTags(note.id, [...noteTags, value]);
    setTagInput("");
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col" aria-busy={isSyncing}>
      <IncrementalToolbar view={view} title={note.title} showTableOfContents={showToc} onToggleTableOfContents={toggleToc} onImport={replaceDocument} onImportFile={onImportFile ? (file) => onImportFile(note.id, versionRef.current, file) : undefined} onInsertImage={addImage} viewMode={viewMode} onToggleViewMode={toggleViewMode} />
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex min-h-11 flex-wrap items-center gap-2 px-8 py-2 text-xs">
          {noteTags.map((tag) => <button key={tag} type="button" onClick={() => onUpdateTags(note.id, noteTags.filter((item) => item !== tag))} className="rounded-md bg-blue-50 px-2 py-1 font-medium text-blue-700">#{tag}</button>)}
          <input value={tagInput} onChange={(event) => setTagInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); addTag(); } }} onBlur={() => addTag()} placeholder="# 标签" className="h-7 min-w-24 rounded-md bg-transparent px-1.5 text-xs outline-none" list="quicknote-tag-suggestions" />
          <datalist id="quicknote-tag-suggestions">{tags.map((tag) => <option key={tag.id} value={tag.name} />)}</datalist>
        </div>
        <div className="incremental-editor relative min-h-0 flex-1">
          <div ref={mountRef} className={`absolute inset-0 ${viewMode === "preview" ? "invisible pointer-events-none" : ""}`} />
          {viewMode === "preview" && <Suspense fallback={<div className="absolute inset-0 flex items-center justify-center text-sm text-gray-400">正在渲染 Markdown…</div>}><MarkdownPreview markdown={previewMarkdown} headings={headings} resolveImageSrc={resolveImageSrc} onScrollTopChange={setShowScrollTop} registerScroller={registerPreviewScroller} jumpTarget={previewJump} /></Suspense>}
          {showToc && <IncrementalTableOfContents headings={headings} view={view} onJump={viewMode === "preview" ? (heading) => setPreviewJump({ from: heading.from, nonce: Date.now() }) : undefined} />}
          {showScrollTop && <button type="button" className="absolute right-4 bottom-4 z-20 flex h-9 w-9 items-center justify-center rounded-full border border-gray-200 bg-white text-gray-500 shadow-md hover:text-blue-600" aria-label="返回顶部" onClick={scrollToTop}><ArrowUp className="h-4 w-4" /></button>}
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-gray-100 px-8 py-2 text-xs text-gray-400">
        <span>{new Date(note.updated_at).toLocaleString("zh-CN")}</span>
        <span className={(incrementalSaveStatus === "error" || saveStatus === "error" || collaboration.delivery === "error") ? "text-red-500" : ""}>{isSyncing ? "正在同步" : incrementalError || errorMessage || (websocketUrl ? collaborationStatus(collaboration) : statusText(onPatch ? incrementalSaveStatus : saveStatus))}</span>
        {onOpenHistory ? <button type="button" onClick={onOpenHistory} title="历史版本">历史版本</button> : <span>历史版本</span>}
      </div>
    </div>
  );
}

function persistSmallDraft(noteId: string, doc: EditorState["doc"]): void {
  if (doc.length > MAX_JOURNALED_CHARACTERS) return;
  try {
    localStorage.setItem(DRAFT_JOURNAL_KEY, JSON.stringify({
      schemaVersion: 1,
      drafts: { [noteId]: { content: doc.toString(), updatedAt: new Date().toISOString() } },
    }));
  } catch {
    // SQLite/API patch persistence remains authoritative when storage is unavailable.
  }
}

function clearDraftJournal(noteId: string): void {
  try {
    const raw = localStorage.getItem(DRAFT_JOURNAL_KEY);
    if (!raw) return;
    const journal = JSON.parse(raw) as { drafts?: Record<string, unknown> };
    if (!journal.drafts?.[noteId]) return;
    delete journal.drafts[noteId];
    if (Object.keys(journal.drafts).length) localStorage.setItem(DRAFT_JOURNAL_KEY, JSON.stringify(journal));
    else localStorage.removeItem(DRAFT_JOURNAL_KEY);
  } catch {
    // Ignore an invalid or inaccessible best-effort journal.
  }
}

function statusText(status: SaveStatus): string {
  return status === "saving" ? "保存中" : status === "retrying" ? "重试中" : status === "error" ? "保存失败" : "已保存";
}

function collaborationStatus(collaboration: YjsDocState): string {
  if (!collaboration.isReady || collaboration.connection === "connecting") return "正在连接";
  if (collaboration.connection === "offline") return "离线编辑";
  if (collaboration.delivery === "error") return "协同保存失败";
  if (collaboration.delivery === "saving" || collaboration.delivery === "retrying") return "同步中";
  return "已同步";
}
