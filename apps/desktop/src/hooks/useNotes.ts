import { useState, useCallback, useEffect, useRef } from "react";
import type { Dispatch, SetStateAction } from "react";
import { invoke, isTauri } from "@/utils/tauri";
import type { Note, NoteSummary, NoteVersion, SaveStatus, TagSummary } from "@/types";
import type { NotePatchAck } from "@contracts";

import { loadDraftJournal, getErrorMessage, type DraftState } from "./draftJournal";
import { useDraftManager } from "./useDraftManager";
import { useCoreNoteActions } from "./useCoreNoteActions";
import { useArchiveNoteActions } from "./useArchiveNoteActions";

export function useNotes() {
  const activeNoteIdRef = useRef<string | null>(null);
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [activeNote, setActiveNoteState] = useState<Note | null>(null);
  const setActiveNote: Dispatch<SetStateAction<Note | null>> = useCallback((next) => {
    if (typeof next !== "function") activeNoteIdRef.current = next?.id ?? null;
    setActiveNoteState((current) => {
      const resolved = typeof next === "function" ? next(current) : next;
      activeNoteIdRef.current = resolved?.id ?? null;
      return resolved;
    });
  }, []);
  const [isLoading, setIsLoading] = useState(false);
  const [deletedNotes, setDeletedNotes] = useState<NoteSummary[]>([]);
  const [tags, setTags] = useState<TagSummary[]>([]);
  const [selectedTag, setSelectedTagState] = useState<string | null>(null);
  const [versions, setVersions] = useState<NoteVersion[]>([]);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const onPatchSaved = useCallback((id: string, ack: NotePatchAck) => {
    setActiveNote((current) => current?.id === id
      ? { ...current, version: ack.version, title: ack.title, updated_at: ack.updated_at }
      : current);
    setNotes((current) => current.map((note) => note.id === id
      ? { ...note, title: ack.title, preview: ack.preview, updated_at: ack.updated_at }
      : note));
  }, [setActiveNote]);
  const onDocumentMounted = useCallback((id: string) => {
    setActiveNote((current) => current?.id === id && current.content
      ? { ...current, content: "" }
      : current);
  }, [setActiveNote]);
  const [searchQuery, setSearchQuery] = useState("");
  const [initialDrafts] = useState(loadDraftJournal);
  const draftsRef = useRef<Map<string, DraftState>>(initialDrafts);
  const lastDeletedIdRef = useRef<string | null>(null);
  const loadRequestRef = useRef(0);
  const selectRequestRef = useRef(0);
  const flushAllDraftsRef = useRef<() => Promise<boolean>>(async () => true);
  const draftRecoveryRef = useRef<Promise<void> | null>(null);

  const setSelectedTag = useCallback((tag: string | null) => {
    setSearchQuery("");
    setSelectedTagState(tag);
  }, []);

  const alignActiveNoteWithTag = useCallback(async (
    results: NoteSummary[],
    requestId: number,
  ) => {
    const currentId = activeNoteIdRef.current;
    if (currentId && results.some((note) => note.id === currentId)) return;
    const selectionRequestId = selectRequestRef.current;
    if (
      !(await flushAllDraftsRef.current()) ||
      requestId !== loadRequestRef.current ||
      selectionRequestId !== selectRequestRef.current
    ) return;

    const nextId = results[0]?.id;
    if (!nextId) {
      activeNoteIdRef.current = null;
      setActiveNote(null);
      setSaveStatus("idle");
      return;
    }

    const selectRequestId = ++selectRequestRef.current;
    const note = await invoke<Note | null>("get_note", { id: nextId });
    if (
      requestId !== loadRequestRef.current ||
      selectRequestId !== selectRequestRef.current
    ) return;
    activeNoteIdRef.current = note?.id ?? null;
    setActiveNote(note);
    setSaveStatus("idle");
  }, []);

  const loadNotes = useCallback(async () => {
    const requestId = ++loadRequestRef.current;
    try {
      setIsLoading(true);
      setErrorMessage(null);
      if (selectedTag) {
        const results = await invoke<NoteSummary[]>("list_notes_by_tag", {
          tag: selectedTag,
        });
        if (requestId === loadRequestRef.current) {
          setNotes(results);
          await alignActiveNoteWithTag(results, requestId);
        }
      } else if (searchQuery.trim()) {
        const results = await invoke<NoteSummary[]>("search_notes", {
          query: searchQuery,
        });
        if (requestId === loadRequestRef.current) setNotes(results);
      } else {
        const results = await invoke<NoteSummary[]>("list_notes");
        if (requestId === loadRequestRef.current) setNotes(results);
      }
      const tagResults = await invoke<TagSummary[]>("list_tags");
      if (requestId === loadRequestRef.current) setTags(tagResults);
    } catch (err) {
      console.error("Failed to load notes:", err);
      setErrorMessage(getErrorMessage(err));
    } finally {
      if (requestId === loadRequestRef.current) setIsLoading(false);
    }
  }, [alignActiveNoteWithTag, searchQuery, selectedTag]);

  const draftActions = useDraftManager({ activeNoteIdRef, draftRecoveryRef, draftsRef,
    flushAllDraftsRef, setActiveNote, setErrorMessage, setNotes, setSaveStatus }, loadNotes);
  const { flushAllDrafts, refreshAfterSync } = draftActions;
  const coreActions = useCoreNoteActions({ activeNote, activeNoteIdRef, draftsRef,
    lastDeletedIdRef, selectRequestRef, setActiveNote, setErrorMessage, setNotes,
    setSaveStatus }, loadNotes, draftActions);
  const archiveActions = useArchiveNoteActions({ activeNoteIdRef, deletedNotes, draftsRef,
    lastDeletedIdRef, setActiveNote, setDeletedNotes, setErrorMessage, setVersions }, loadNotes);
  const { createNote, deleteNote, reorderNotes, selectNote, togglePin, updateNote,
    updateNoteTags } = coreActions;
  const { clearVersions, deleteVersion, loadDeletedNotes, loadVersions, purgeAllNotes,
    purgeNote, resolveAttachment, restoreNote, restoreVersion, saveAttachment,
    toggleVersionPin, undoDelete } = archiveActions;
  const importDocument = useCallback(async (id: string, _baseVersion: number, file: File) => {
    try {
      setSaveStatus("saving");
      setErrorMessage(null);
      if (!(await draftActions.flushDraft(id))) throw new Error("现有草稿尚未保存，已取消导入");
      const content = await file.text();
      const updated = await invoke<Note | null>("update_note", { id, content });
      if (!updated) throw new Error("便签已不存在或已被删除");
      draftsRef.current.delete(id);
      setActiveNote(updated);
      setEditorEpoch((current) => current + 1);
      setSaveStatus("saved");
      window.dispatchEvent(new Event("quicknote:sync-needed"));
      await loadNotes();
    } catch (error) {
      setErrorMessage(getErrorMessage(error));
      setSaveStatus("error");
      throw error;
    }
  }, [draftActions.flushDraft, loadNotes, setActiveNote]);
  useEffect(() => {
    const timer = setTimeout(() => void loadNotes(), searchQuery.trim() ? 200 : 0);
    return () => clearTimeout(timer);
  }, [loadNotes]);

  useEffect(() => {
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") void flushAllDraftsRef.current();
    };
    const retryWhenOnline = () => void flushAllDraftsRef.current();
    document.addEventListener("visibilitychange", flushWhenHidden);
    window.addEventListener("online", retryWhenOnline);
    return () => {
      document.removeEventListener("visibilitychange", flushWhenHidden);
      window.removeEventListener("online", retryWhenOnline);
    };
  }, []);

  useEffect(() => {
    if (!isTauri() || !(window as any).__TAURI_INTERNALS__?.metadata?.currentWindow) return;

    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      if (disposed) return;
      const windowHandle = getCurrentWindow();
      unlisten = await windowHandle.onCloseRequested(async (event) => {
        event.preventDefault();
        const saved = await flushAllDraftsRef.current();
        if (saved) await windowHandle.destroy();
      });
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  return {
    notes,
    tags,
    selectedTag,
    setSelectedTag,
    activeNote,
    isLoading,
    deletedNotes,
    versions,
    saveStatus,
    errorMessage,
    searchQuery,
    setSearchQuery,
    createNote,
    selectNote,
    updateNote,
    importDocument,
    editorEpoch,
    deleteNote,
    togglePin,
    updateNoteTags,
    reorderNotes,
    loadNotes,
    loadDeletedNotes,
    restoreNote,
    undoDelete,
    purgeNote,
    purgeAllNotes,
    loadVersions,
    restoreVersion,
    toggleVersionPin,
    deleteVersion,
    clearVersions,
    saveAttachment,
    resolveAttachment,
    flushAllDrafts,
    refreshAfterSync,
    onPatchSaved,
    onDocumentMounted,
  };
}
