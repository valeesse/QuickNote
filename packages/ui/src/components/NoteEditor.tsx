import type { Note, SaveStatus, TagSummary } from "@contracts";
import type { NotePatchAck, TextPatch } from "@contracts";
import type { InsertedEditorImage } from "../editor/types";
import { IncrementalNoteEditor } from "./IncrementalNoteEditor";

export interface SharedNoteEditorProps {
  note: Note;
  tags: TagSummary[];
  saveStatus: SaveStatus;
  errorMessage: string | null;
  isSyncing?: boolean;
  websocketUrl?: string | null;
  onUpdate: (id: string, content: string, yjsState?: number[]) => void;
  onImportFile?: (id: string, baseVersion: number, file: File) => Promise<void>;
  onPatch?: (id: string, baseVersion: number, patches: TextPatch[]) => Promise<NotePatchAck>;
  onPatchSaved?: (id: string, ack: NotePatchAck) => void;
  onDocumentMounted?: (id: string) => void;
  onUpdateTags: (noteId: string, tags: string[]) => void;
  onOpenHistory?: () => void;
  saveImage: (file: File, dataUrl: string) => Promise<InsertedEditorImage>;
  resolveImageSrc: (attachmentId: string) => Promise<string>;
  serializeContent: (content: string) => string;
  hydrateContent: (content: string) => Promise<string>;
  shouldMigrateContent?: (note: Note) => boolean;
  migrateContent?: (content: string) => Promise<string>;
}

/** Shared desktop/web editor built on one incremental Rope-backed document. */
export function SharedNoteEditor(props: SharedNoteEditorProps) {
  return <IncrementalNoteEditor {...props} />;
}
