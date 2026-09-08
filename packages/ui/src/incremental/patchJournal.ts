import type { TextPatch } from "@contracts";

export interface JournalEntry { key?: number; noteId: string; baseVersion: number; patches: TextPatch[]; createdAt: number }
const DB_NAME = "quicknote-editor-journal";
const STORE = "patches";
const MAX_JOURNALED_INSERT_CHARACTERS = 2 * 1024 * 1024;

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE, { keyPath: "key", autoIncrement: true });
      store.createIndex("note", "noteId", { unique: false });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function journalPatches(noteId: string, baseVersion: number, patches: TextPatch[]): Promise<number | null> {
  // IndexedDB uses a structured clone. Journaling a large import would create a
  // second full document copy before the block store receives it. Small edits
  // retain crash recovery; large imports go directly to the transactional
  // backend and can be retried from their source file.
  if (patches.reduce((sum, patch) => sum + patch.insert.length, 0) > MAX_JOURNALED_INSERT_CHARACTERS) return null;
  try {
    const db = await database();
    return await new Promise<number>((resolve, reject) => {
      const request = db.transaction(STORE, "readwrite").objectStore(STORE).add({ noteId, baseVersion, patches, createdAt: Date.now() } satisfies JournalEntry);
      request.onsuccess = () => resolve(request.result as number);
      request.onerror = () => reject(request.error);
    });
  } catch { return null; }
}

export async function acknowledgeJournal(key: number | null): Promise<void> {
  if (key === null) return;
  try {
    const db = await database();
    db.transaction(STORE, "readwrite").objectStore(STORE).delete(key);
  } catch { /* Backend persistence remains authoritative. */ }
}

export async function pendingJournal(noteId: string): Promise<JournalEntry[]> {
  try {
    const db = await database();
    return await new Promise((resolve, reject) => {
      const request = db.transaction(STORE).objectStore(STORE).index("note").getAll(noteId);
      request.onsuccess = () => resolve((request.result as JournalEntry[]).sort((a,b) => (a.key ?? 0) - (b.key ?? 0)));
      request.onerror = () => reject(request.error);
    });
  } catch { return []; }
}
