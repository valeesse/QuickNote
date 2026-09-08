import { getStoredUser } from "@/api/client";
import type { Note, NoteSummary, TagSummary } from "@/types";

const DATABASE = "quicknote-web-replica-v1";
const STORE = "records";

type ReplicaRecord =
  | { key: string; kind: "note"; value: Note; updatedAt: number }
  | { key: string; kind: "summaries"; value: NoteSummary[]; updatedAt: number }
  | { key: string; kind: "tags"; value: TagSummary[]; updatedAt: number };

export async function cacheNote(note: Note): Promise<void> {
  await put({ key: scoped(`note:${note.id}`), kind: "note", value: note, updatedAt: Date.now() });
}

export async function cachedNote(id: string): Promise<Note | null> {
  const record = await get(scoped(`note:${id}`));
  return record?.kind === "note" ? record.value : null;
}

export async function cacheSummaries(notes: NoteSummary[]): Promise<void> {
  await put({ key: scoped("summaries"), kind: "summaries", value: notes, updatedAt: Date.now() });
}

export async function cachedSummaries(): Promise<NoteSummary[]> {
  const record = await get(scoped("summaries"));
  return record?.kind === "summaries" ? record.value : [];
}

export async function cacheTags(tags: TagSummary[]): Promise<void> {
  await put({ key: scoped("tags"), kind: "tags", value: tags, updatedAt: Date.now() });
}

export async function cachedTags(): Promise<TagSummary[]> {
  const record = await get(scoped("tags"));
  return record?.kind === "tags" ? record.value : [];
}

function scoped(key: string): string {
  return `${getStoredUser()?.id ?? "anonymous"}:${key}`;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("无法打开离线副本"));
  });
}

async function put(record: ReplicaRecord): Promise<void> {
  const database = await openDatabase();
  try {
    await transactionRequest(database, "readwrite", (store) => store.put(record));
  } finally {
    database.close();
  }
}

async function get(key: string): Promise<ReplicaRecord | null> {
  const database = await openDatabase();
  try {
    return await transactionRequest(database, "readonly", (store) => store.get(key));
  } finally {
    database.close();
  }
}

function transactionRequest<T>(
  database: IDBDatabase,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE, mode);
    const request = action(transaction.objectStore(STORE));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("离线副本读写失败"));
    transaction.onerror = () => reject(transaction.error ?? new Error("离线副本事务失败"));
  });
}
