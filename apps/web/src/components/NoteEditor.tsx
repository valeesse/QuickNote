import { useCallback, useEffect, useRef } from "react";
import { SharedNoteEditor } from "@ui/components/NoteEditor";
import type { Note, SaveStatus, TagSummary } from "@/types";
import { attachmentsApi, getBaseUrl, notesApi } from "@/api/client";
import type { NotePatchAck } from "@contracts";

interface NoteEditorProps {
  note: Note;
  onUpdate: (id: string, content: string) => void;
  onImportFile?: (id: string, baseVersion: number, file: File) => Promise<void>;
  saveStatus: SaveStatus;
  errorMessage: string | null;
  onOpenHistory?: () => void;
  onUpdateTags: (noteId: string, tags: string[]) => void;
  tags: TagSummary[];
  isSyncing?: boolean;
  onPatchSaved?: (id: string, ack: NotePatchAck) => void;
  onDocumentMounted?: (id: string) => void;
}

export function NoteEditor(props: NoteEditorProps) {
  const objectUrlsRef = useRef(new Map<string, string>());
  useEffect(() => () => {
    for (const url of objectUrlsRef.current.values()) URL.revokeObjectURL(url);
  }, []);
  return (
    <SharedNoteEditor
      {...props}
      onPatch={useCallback((id, baseVersion, patches) => notesApi.patch(id, baseVersion, patches), [])}
      websocketUrl={collaborationUrl(props.note.id)}
      saveImage={useCallback(async (file: File, dataUrl: string) => {
        const { bytes, mimeType } = decodeDataUrl(dataUrl);
        const id = await sha256(bytes);
        await attachmentsApi.upload(id, bytes, mimeType);
        return { src: `attachment://${id}`, alt: file.name, attachmentId: id };
      }, [])}
      resolveImageSrc={useCallback(
        (id: string) => resolveAttachment(id, objectUrlsRef.current),
        [],
      )}
      serializeContent={serializeAttachments}
      hydrateContent={useCallback(
        (content: string) => hydrateAttachments(content, objectUrlsRef.current),
        [],
      )}
    />
  );
}

async function resolveAttachment(id: string, objectUrls: Map<string, string>): Promise<string> {
  const cached = objectUrls.get(id);
  if (cached) {
    objectUrls.delete(id);
    objectUrls.set(id, cached);
    return cached;
  }
  const blob = await attachmentsApi.download(id);
  const url = URL.createObjectURL(blob);
  objectUrls.set(id, url);
  while (objectUrls.size > 32) {
    const oldest = objectUrls.entries().next().value as [string, string] | undefined;
    if (!oldest) break;
    objectUrls.delete(oldest[0]);
    URL.revokeObjectURL(oldest[1]);
  }
  return url;
}

function collaborationUrl(noteId: string): string {
  const base = getBaseUrl();
  const origin = base ? new URL(base, window.location.origin) : window.location;
  const protocol = origin.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${origin.host}/api/collab/notes/${encodeURIComponent(noteId)}/ws`;
}

function decodeDataUrl(dataUrl: string): { bytes: Uint8Array; mimeType: string } {
  const [header, payload] = dataUrl.split(",", 2);
  if (!header || !payload) throw new Error("Invalid image data");
  const bytes = Uint8Array.from(atob(payload), (character) => character.charCodeAt(0));
  return { bytes, mimeType: header.slice(5).split(";", 1)[0] || "application/octet-stream" };
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

function serializeAttachments(content: string): string {
  if (!content.includes("data-attachment-id")) return content;
  const doc = new DOMParser().parseFromString(content, "text/html");
  for (const image of doc.querySelectorAll<HTMLImageElement>("img[data-attachment-id]")) {
    const id = image.dataset.attachmentId;
    if (id) image.src = `attachment://${id}`;
  }
  return doc.body.innerHTML;
}

async function hydrateAttachments(content: string, objectUrls: Map<string, string>): Promise<string> {
  if (!content.includes("attachment://")) return content;
  const doc = new DOMParser().parseFromString(content, "text/html");
  const images = Array.from(doc.querySelectorAll<HTMLImageElement>("img[src^='attachment://']"));
  await Promise.all(images.map(async (image) => {
    const id = image.getAttribute("src")?.slice("attachment://".length);
    if (!id) return;
    image.src = await resolveAttachment(id, objectUrls);
    image.dataset.attachmentId = id;
  }));
  return doc.body.innerHTML;
}
