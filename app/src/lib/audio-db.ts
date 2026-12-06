// Kept only for migrating old records; no new audio blobs are stored.

const DB_NAME = "turkify_db";
const DB_VERSION = 1;
const STORE_NAME = "tracks";

const openConnections = new Set<IDBDatabase>();

/**
 * Closes the idle migration connections so a later deleteDatabase call is not
 * blocked by a connection the one-time migration left open.
 */
export function closeAudioDbConnections(): void {
  for (const db of openConnections) {
    try {
      db.close();
    } catch {
      // Already closed.
    }
  }
  openConnections.clear();
}

export interface StoredAudioTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  cover: string;
  fileName?: string;
  /**
   * Whether the file was written to the `Musics` folder. Missing on old
   * records; synced and flagged once at startup.
   */
  savedToDisk?: boolean;
  /** Service it was downloaded from; missing on old records, so no badge shows. */
  origin?: "spotify" | "youtube";
  blob: Blob;
  createdAt: number;
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined" || !("indexedDB" in window)) {
      reject(new Error("IndexedDB is not supported"));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      openConnections.add(db);
      db.onclose = () => openConnections.delete(db);
      resolve(db);
    };

    request.onerror = () => {
      reject(request.error);
    };
  });
}

/**
 * During migration, the old id -> file name mapping comes from here.
 *
 * A failed read must stay distinguishable from a genuinely empty database:
 * the caller only writes its completion flag after this resolves. Swallowing
 * an IndexedDB error as `[]` made the migration look successful and skipped
 * it forever, leaving old library ids pointing at nothing.
 */
export async function getAllTracksFromDB(): Promise<StoredAudioTrack[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => {
      resolve(req.result || []);
    };
    req.onerror = () => reject(req.error);
    tx.onabort = () => reject(tx.error ?? req.error);
  });
}
