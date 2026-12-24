"use client";

/**
 * Offline document store: pinned / recently-opened PDFs in IndexedDB,
 * keyed per account (`${userId}:${storagePath}`). The signed URL used to
 * read online is never stored — the PDF bytes are downloaded through the
 * authenticated storage API and kept on this device only. Sign-out and
 * account switch delete the previous account's copies (see app-shell).
 */
import {
  MAX_AUTO_CACHE_BYTES,
  documentStoreErrorMessage,
  offlineDocumentKey,
  planDocumentStore,
  type OfflineDocumentMeta,
} from "./offline";
import type { StoredDocument } from "./course-library";

const DB_NAME = "colosseum-offline-documents";
const STORE = "documents";
const LIST_KEY_PREFIX = "colosseum.offline-document-list.v1";
export const OFFLINE_DOCUMENTS_EVENT = "colosseum:offline-documents";

type StoredRecord = OfflineDocumentMeta & { blob: Blob };

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB unavailable"));
  });
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        const request = run(transaction.objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
        transaction.oncomplete = () => db.close();
        transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
      }),
  );
}

function announce() {
  window.dispatchEvent(new CustomEvent(OFFLINE_DOCUMENTS_EVENT));
}

export async function listOfflineDocuments(userId: string): Promise<OfflineDocumentMeta[]> {
  if (typeof indexedDB === "undefined") return [];
  const all = await tx<StoredRecord[]>("readonly", (store) => store.getAll() as IDBRequest<StoredRecord[]>);
  return all
    .filter((doc) => doc.userId === userId)
    .map((record) => { const { blob: _blob, ...meta } = record; void _blob; return meta; })
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
}

export async function getOfflineDocument(
  userId: string,
  path: string,
): Promise<{ meta: OfflineDocumentMeta; blob: Blob } | null> {
  if (typeof indexedDB === "undefined") return null;
  const record = await tx<StoredRecord | undefined>(
    "readonly",
    (store) => store.get(offlineDocumentKey(userId, path)) as IDBRequest<StoredRecord | undefined>,
  );
  if (!record || record.userId !== userId) return null;
  const { blob, ...meta } = record;
  return { meta, blob };
}

export type StoreDocumentResult = { ok: true; evicted: number } | { ok: false; message: string };

/**
 * Store one PDF copy under the size/budget policy. Evictions follow
 * planDocumentStore (unpinned oldest first; pinned never silently dropped).
 * Quota failures are reported honestly, never as success.
 */
export async function storeOfflineDocument(input: {
  userId: string;
  path: string;
  displayName: string;
  course: string;
  blob: Blob;
  pinned: boolean;
}): Promise<StoreDocumentResult> {
  if (typeof indexedDB === "undefined") {
    return { ok: false, message: "This browser doesn't support offline document storage." };
  }
  const meta: OfflineDocumentMeta = {
    key: offlineDocumentKey(input.userId, input.path),
    userId: input.userId,
    path: input.path,
    displayName: input.displayName,
    course: input.course,
    size: input.blob.size,
    pinned: input.pinned,
    lastOpenedAt: Date.now(),
  };
  try {
    const all = await tx<StoredRecord[]>("readonly", (store) => store.getAll() as IDBRequest<StoredRecord[]>);
    const existingMeta = all.map((record) => { const { blob: _blob, ...rest } = record; void _blob; return rest; });
    const previous = existingMeta.find((doc) => doc.key === meta.key);
    // Re-opening a pinned document must not unpin it.
    if (previous?.pinned) meta.pinned = true;
    const plan = planDocumentStore(existingMeta, meta);
    if (!plan.ok) return { ok: false, message: documentStoreErrorMessage(plan.reason) };
    await tx("readwrite", (store) => {
      for (const key of plan.evictKeys) store.delete(key);
      return store.put({ ...meta, blob: input.blob });
    });
    announce();
    return { ok: true, evicted: plan.evictKeys.length };
  } catch (error) {
    const quota = error instanceof DOMException && error.name === "QuotaExceededError";
    return {
      ok: false,
      message: quota
        ? documentStoreErrorMessage("quota")
        : "This browser couldn't store the offline copy. The document still reads online.",
    };
  }
}

/** Mark an already-cached copy pinned/unpinned without re-downloading. */
export async function setOfflineDocumentPinned(
  userId: string,
  path: string,
  pinned: boolean,
): Promise<boolean> {
  const found = await getOfflineDocument(userId, path);
  if (!found) return false;
  try {
    await tx("readwrite", (store) =>
      store.put({ ...found.meta, pinned, lastOpenedAt: Date.now(), blob: found.blob }),
    );
    announce();
    return true;
  } catch {
    return false;
  }
}

export async function touchOfflineDocument(userId: string, path: string): Promise<void> {
  const found = await getOfflineDocument(userId, path);
  if (!found) return;
  try {
    await tx("readwrite", (store) =>
      store.put({ ...found.meta, lastOpenedAt: Date.now(), blob: found.blob }),
    );
  } catch {
    // Recency is best-effort; reading must not fail because of it.
  }
}

export async function removeOfflineDocument(userId: string, path: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  await tx("readwrite", (store) => store.delete(offlineDocumentKey(userId, path)));
  announce();
}

/** Delete every offline copy + cached document list for one account. */
export async function clearOfflineDocumentsForUser(userId: string): Promise<void> {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(`${LIST_KEY_PREFIX}.${encodeURIComponent(userId)}`);
  }
  if (typeof indexedDB === "undefined") return;
  const all = await tx<StoredRecord[]>("readonly", (store) => store.getAll() as IDBRequest<StoredRecord[]>);
  const keys = all.filter((doc) => doc.userId === userId).map((doc) => doc.key);
  if (!keys.length) return;
  await tx("readwrite", (store) => {
    let last: IDBRequest | undefined;
    for (const key of keys) last = store.delete(key);
    return last as IDBRequest<undefined>;
  });
  announce();
}

export function shouldAutoCache(sizeBytes: number): boolean {
  return sizeBytes > 0 && sizeBytes <= MAX_AUTO_CACHE_BYTES;
}

/* ------------------------------------------------------------------ */
/* Last-known document list (names/sizes only) so course shelves can   */
/* render offline; only pinned/recent copies are actually readable.    */
/* ------------------------------------------------------------------ */

export function saveDocumentListSnapshot(userId: string, documents: StoredDocument[]): void {
  try {
    window.localStorage.setItem(
      `${LIST_KEY_PREFIX}.${encodeURIComponent(userId)}`,
      JSON.stringify(documents.slice(0, 500)),
    );
  } catch {
    // Snapshot is a convenience; shelves still build from local study data.
  }
}

export function readDocumentListSnapshot(userId: string): StoredDocument[] {
  try {
    const raw = window.localStorage.getItem(`${LIST_KEY_PREFIX}.${encodeURIComponent(userId)}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoredDocument =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as StoredDocument).path === "string" &&
        (item as StoredDocument).path.startsWith(`${userId}/`) &&
        typeof (item as StoredDocument).name === "string",
    );
  } catch {
    return [];
  }
}
