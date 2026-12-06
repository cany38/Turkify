const DB_NAME = "turkify_pwa_audio";
const DB_VERSION = 1;
const TRACK_STORE = "tracks";

export const PWA_MAX_AUDIO_BYTES = 1024 * 1024 * 1024;

export interface PwaTrackMeta {
  title: string;
  artist: string;
  album: string;
  duration: number;
  origin?: "spotify" | "youtube";
  externalId?: string;
  /** The computer's stable id; likes and playlists from there point at `download-<libraryId>`. */
  libraryId?: string;
  previousFileNames?: string[];
}

export interface PwaAudioRecord {
  id: string;
  fileName: string;
  blob: Blob;
  size: number;
  modifiedAt: number;
  /** Written by a computer transfer; a hand-imported file has none and derives everything from its name. */
  meta?: PwaTrackMeta;
  cover?: Blob;
  coverUpdatedAt?: number;
}

export interface PwaAudioRepository {
  list(): Promise<PwaAudioRecord[]>;
  save(fileName: string, blob: Blob): Promise<PwaAudioRecord>;
  delete(fileName: string): Promise<boolean>;
  put(record: PwaAudioRecord): Promise<void>;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

/** Reads index keys (file names) without pulling every audio blob into memory. */
function indexKeys(index: IDBIndex): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const keys: string[] = [];
    const request = index.openKeyCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(keys);
        return;
      }
      keys.push(String(cursor.key));
      cursor.continue();
    };
    request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/**
 * BUG #027: Requests persistent storage permission from the browser/WebKit.
 * Prevents Safari from evicting IndexedDB audio files under 7-day ITP or low-disk pressure.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.storage && typeof navigator.storage.persist === "function") {
    try {
      const isPersisted = await navigator.storage.persisted();
      if (isPersisted) return true;
      return await navigator.storage.persist();
    } catch {
      return false;
    }
  }
  return false;
}

function openPwaAudioDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable"));
  }

  // BUG #027: Guarantee storage persistence in PWA/Safari
  void requestPersistentStorage();

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(TRACK_STORE)) {
        const store = db.createObjectStore(TRACK_STORE, { keyPath: "id" });
        store.createIndex("fileName", "fileName", { unique: true });
        store.createIndex("modifiedAt", "modifiedAt");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB could not open"));
  });
}

export function createStableId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `pwa-${uuid}`;
  return `pwa-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function withCopySuffix(fileName: string, copy: number): string {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0) return `${fileName} (${copy})`;
  return `${fileName.slice(0, dot)} (${copy})${fileName.slice(dot)}`;
}

export async function listPwaTracks(): Promise<PwaAudioRecord[]> {
  const db = await openPwaAudioDb();
  try {
    const transaction = db.transaction(TRACK_STORE, "readonly");
    const records = await requestResult(
      transaction.objectStore(TRACK_STORE).getAll() as IDBRequest<PwaAudioRecord[]>,
    );
    await transactionDone(transaction);
    return records.sort((a, b) => b.modifiedAt - a.modifiedAt);
  } finally {
    db.close();
  }
}

function isConstraintError(error: unknown): boolean {
  if (error instanceof DOMException) return error.name === "ConstraintError";
  if (error instanceof Error) return error.name === "ConstraintError";
  return (error as { name?: unknown } | null)?.name === "ConstraintError";
}

export async function savePwaTrack(
  requestedName: string,
  blob: Blob,
): Promise<PwaAudioRecord> {
  if (blob.size > PWA_MAX_AUDIO_BYTES) {
    throw new RangeError("Audio file exceeds the 200 MiB PWA limit");
  }

  // The name snapshot and the insert must share one readwrite transaction.
  // A separate listPwaTracks() snapshot lets two tabs both see a
  // case-insensitive name as free; the unique fileName index is
  // case-sensitive, so both inserts would succeed. Overlapping readwrite
  // transactions are serialized, so the second one sees the first one's row.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const db = await openPwaAudioDb();
    try {
      const transaction = db.transaction(TRACK_STORE, "readwrite");
      const store = transaction.objectStore(TRACK_STORE);
      const existingNames = await indexKeys(store.index("fileName"));
      const names = new Set(
        existingNames.map((name) => name.toLocaleLowerCase("en-US")),
      );
      let fileName = requestedName;
      let copy = 2;
      while (names.has(fileName.toLocaleLowerCase("en-US"))) {
        fileName = withCopySuffix(requestedName, copy);
        copy += 1;
      }
      const record: PwaAudioRecord = {
        id: createStableId(),
        fileName,
        blob,
        size: blob.size,
        modifiedAt: Date.now(),
      };
      const request = store.add(record);
      const done = transactionDone(transaction);
      try {
        await requestResult(request);
        await done;
        return record;
      } catch (error) {
        await done.catch(() => undefined);
        throw error;
      }
    } catch (error) {
      if (!isConstraintError(error) || attempt >= 9) throw error;
      // The exact name was taken between attempts; retry from a fresh
      // transactional snapshot and take the next suffix.
    } finally {
      db.close();
    }
  }
  throw new Error("Could not save track: name is taken");
}

export async function deletePwaTrack(fileName: string): Promise<boolean> {
  const db = await openPwaAudioDb();
  try {
    const transaction = db.transaction(TRACK_STORE, "readwrite");
    const store = transaction.objectStore(TRACK_STORE);
    const index = store.index("fileName");
    const key = await requestResult(index.getKey(fileName));
    if (key === undefined) {
      transaction.abort();
      return false;
    }
    store.delete(key);
    await transactionDone(transaction);
    return true;
  } finally {
    db.close();
  }
}

/** Inserts or replaces a whole record; a repeated transfer import keeps the same id and file. */
export async function putPwaTrack(record: PwaAudioRecord): Promise<void> {
  if (record.size > PWA_MAX_AUDIO_BYTES) {
    throw new RangeError("Audio file exceeds the 200 MiB PWA limit");
  }
  const db = await openPwaAudioDb();
  try {
    const transaction = db.transaction(TRACK_STORE, "readwrite");
    transaction.objectStore(TRACK_STORE).put(record);
    await transactionDone(transaction);
  } finally {
    db.close();
  }
}

export const pwaAudioRepository: PwaAudioRepository = {
  list: listPwaTracks,
  save: savePwaTrack,
  delete: deletePwaTrack,
  put: putPwaTrack,
};
