"use client";

/**
 * Offline document store: pinned / recently-opened PDFs in IndexedDB,
 * keyed per account (`${userId}:${storagePath}`). The signed URL used to
 * read online is never stored — the PDF bytes are downloaded through the
 * authenticated storage API and kept on this device only. Sign-out and
 * account switch delete the previous account's copies (see app-shell).
 *
 * Stage 6: metadata lives in its own store (DB v2). Listing, eviction
 * planning, pin/touch and per-account clearing read metadata/keys
 * only — previously every one loaded every PDF blob into memory.
 * Blobs are read by exact key, only when a document is opened.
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
const META_STORE = "document-meta";
const DB_VERSION = 2;
const LIST_KEY_PREFIX = "colosseum.offline-document-list.v1";
export const OFFLINE_DOCUMENTS_EVENT = "colosseum:offline-documents";

type StoredRecord = OfflineDocumentMeta & { blob: Blob };

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "key" });
      if (!db.objectStoreNames.contains(META_STORE)) {
        const meta = db.createObjectStore(META_STORE, { keyPath: "key" });
        // v1 -> v2 migration: copy metadata out of blob records once.
        // This one-time pass reads existing records; every later
        // list/plan/clear touches metadata only.
        const cursorRequest = request.transaction?.objectStore(STORE).openCursor();
        if (cursorRequest) {
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            const { blob: _blob, ...recordMeta } = cursor.value as StoredRecord;
            void _blob;
            meta.put(recordMeta);
            cursor.continue();
          };
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB unavailable"));
  });
}

function tx<T>(
  mode: IDBTransactionMode,
  stores: string[],
  run: (get: (name: string) => IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(stores, mode);
        const request = run((name) => transaction.objectStore(name));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
        transaction.oncomplete = () => db.close();
        transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
      }),
  );
}

/** Key range covering exactly one account's `${userId}:...` keys. */
function userKeyRange(userId: string): IDBKeyRange {
  const prefix = `${userId}:`;
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
}

async function listMeta(userId: string): Promise<OfflineDocumentMeta[]> {
  return tx<OfflineDocumentMeta[]>("readonly", [META_STORE], (get) =>
    get(META_STORE).getAll(userKeyRange(userId)) as IDBRequest<OfflineDocumentMeta[]>,
  );
}

function announce() {
  window.dispatchEvent(new CustomEvent(OFFLINE_DOCUMENTS_EVENT));
}

export async function listOfflineDocuments(userId: string): Promise<OfflineDocumentMeta[]> {
  if (typeof indexedDB === "undefined") return [];
  const all = await listMeta(userId);
  return all
    .filter((doc) => doc.userId === userId)
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
}

export async function getOfflineDocument(
  userId: string,
  path: string,
): Promise<{ meta: OfflineDocumentMeta; blob: Blob } | null> {
  if (typeof indexedDB === "undefined") return null;
  const record = await tx<StoredRecord | undefined>(
    "readonly",
    [STORE],
    (get) => get(STORE).get(offlineDocumentKey(userId, path)) as IDBRequest<StoredRecord | undefined>,
  );
  if (!record || record.userId !== userId) return null;
  const { blob, ...recordMeta } = record;
  // Metadata store is authoritative (pin/touch update it alone).
  const meta = await tx<OfflineDocumentMeta | undefined>("readonly", [META_STORE], (get) =>
    get(META_STORE).get(record.key) as IDBRequest<OfflineDocumentMeta | undefined>,
  );
  return { meta: meta && meta.userId === userId ? meta : recordMeta, blob };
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
    // Eviction planning reads metadata only, never the blobs.
    const existingMeta = await tx<OfflineDocumentMeta[]>("readonly", [META_STORE], (get) =>
      get(META_STORE).getAll() as IDBRequest<OfflineDocumentMeta[]>,
    );
    const previous = existingMeta.find((doc) => doc.key === meta.key);
    // Re-opening a pinned document must not unpin it.
    if (previous?.pinned) meta.pinned = true;
    const plan = planDocumentStore(existingMeta, meta);
    if (!plan.ok) return { ok: false, message: documentStoreErrorMessage(plan.reason) };
    await tx("readwrite", [STORE, META_STORE], (get) => {
      for (const key of plan.evictKeys) {
        get(STORE).delete(key);
        get(META_STORE).delete(key);
      }
      get(META_STORE).put(meta);
      return get(STORE).put({ ...meta, blob: input.blob });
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

/** Mark an already-cached copy pinned/unpinned (metadata only). */
export async function setOfflineDocumentPinned(
  userId: string,
  path: string,
  pinned: boolean,
): Promise<boolean> {
  if (typeof indexedDB === "undefined") return false;
  const key = offlineDocumentKey(userId, path);
  const meta = await tx<OfflineDocumentMeta | undefined>("readonly", [META_STORE], (get) =>
    get(META_STORE).get(key) as IDBRequest<OfflineDocumentMeta | undefined>,
  );
  if (!meta || meta.userId !== userId) return false;
  try {
    await tx("readwrite", [META_STORE], (get) =>
      get(META_STORE).put({ ...meta, pinned, lastOpenedAt: Date.now() }),
    );
    announce();
    return true;
  } catch {
    return false;
  }
}

export async function touchOfflineDocument(userId: string, path: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const key = offlineDocumentKey(userId, path);
  try {
    const meta = await tx<OfflineDocumentMeta | undefined>("readonly", [META_STORE], (get) =>
      get(META_STORE).get(key) as IDBRequest<OfflineDocumentMeta | undefined>,
    );
    if (!meta || meta.userId !== userId) return;
    await tx("readwrite", [META_STORE], (get) =>
      get(META_STORE).put({ ...meta, lastOpenedAt: Date.now() }),
    );
  } catch {
    // Recency is best-effort; reading must not fail because of it.
  }
}

export async function removeOfflineDocument(userId: string, path: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const key = offlineDocumentKey(userId, path);
  await tx("readwrite", [STORE, META_STORE], (get) => {
    get(META_STORE).delete(key);
    return get(STORE).delete(key);
  });
  announce();
}

/** Delete every offline copy + cached document list for one account. */
export async function clearOfflineDocumentsForUser(userId: string): Promise<void> {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(`${LIST_KEY_PREFIX}.${encodeURIComponent(userId)}`);
  }
  if (typeof indexedDB === "undefined") return;
  // Keys only, scoped by the account prefix — no blob is loaded to
  // clear an account's offline copies.
  const keys = await tx<IDBValidKey[]>("readonly", [META_STORE], (get) =>
    get(META_STORE).getAllKeys(userKeyRange(userId)),
  );
  if (!keys.length) return;
  await tx("readwrite", [STORE, META_STORE], (get) => {
    let last: IDBRequest | undefined;
    for (const key of keys) {
      get(META_STORE).delete(key);
      last = get(STORE).delete(key);
    }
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
