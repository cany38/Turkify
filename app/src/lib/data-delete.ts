import { ACCESS_STORAGE_KEY, UI_UNLOCK_STORAGE_KEY } from "./access-gate";
import { closeAudioDbConnections } from "./audio-db";

/** Cross-tab contract: the same channel and storage key in every tab. */
export const DATA_DELETE_CHANNEL = "turkify-data-delete";
export const DATA_DELETE_STORAGE_KEY = "turkify:data-delete:v1";

export interface DataDeleteNotice {
  type: "data-deleted";
  at: number;
}

export function isDataDeleteNotice(value: unknown): value is DataDeleteNotice {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.type === "data-deleted" &&
    typeof record.at === "number" &&
    Number.isFinite(record.at)
  );
}

export interface DataDeleteBroadcastTarget {
  /** Test seam; defaults to `window.localStorage`. */
  storage?: { setItem(key: string, value: string): void };
  /** Test seam; defaults to a short-lived BroadcastChannel. */
  broadcast?: (message: DataDeleteNotice) => void;
}

/**
 * Announces a completed profile deletion to every other tab.
 *
 * The BroadcastChannel message and the storage payload are intentionally the
 * same contract: `{ type: "data-deleted", at }` on the channel and `{ at }` in
 * `turkify:data-delete:v1`. Listeners must stop writes/playback and reload.
 */
export function publishDataDeleted(
  at: number,
  target: DataDeleteBroadcastTarget = {},
): DataDeleteNotice {
  const stamp = Number.isFinite(at) ? at : Date.now();
  const message: DataDeleteNotice = { type: "data-deleted", at: stamp };
  const payload = JSON.stringify({ at: stamp });

  if (target.storage) {
    try {
      target.storage.setItem(DATA_DELETE_STORAGE_KEY, payload);
    } catch {
      // Storage can be blocked; BroadcastChannel may still reach other tabs.
    }
  } else if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(DATA_DELETE_STORAGE_KEY, payload);
    } catch {
      // Storage can be blocked; BroadcastChannel may still reach other tabs.
    }
  }

  if (target.broadcast) {
    try {
      target.broadcast(message);
    } catch {
      // The storage event remains as fallback.
    }
  } else if (typeof BroadcastChannel !== "undefined") {
    try {
      const channel = new BroadcastChannel(DATA_DELETE_CHANNEL);
      channel.postMessage(message);
      channel.close();
    } catch {
      // The storage event remains as fallback.
    }
  }
  return message;
}

export type DataDeleteStage = "closed" | "orange" | "red" | "done";
export type DataDeleteAction = "open" | "cancel" | "continue" | "confirm";

/** Two explicit confirmations: orange "Devam et" then red "Onayla". */
export function nextDeleteStage(
  stage: DataDeleteStage,
  action: DataDeleteAction,
): DataDeleteStage {
  if (action === "cancel") return "closed";
  if (action === "open") return stage === "closed" ? "orange" : stage;
  if (action === "continue") return stage === "orange" ? "red" : stage;
  if (action === "confirm") return stage === "red" ? "done" : stage;
  return stage;
}

export const DATA_DELETE_ROUTE = "/api/data/delete";
export const APP_STORAGE_PREFIX = "turkify:";
/** Access/UI unlock state is not user content; keep the app usable. */
export const PRESERVED_LOCAL_DATA_KEYS: readonly string[] = [
  ACCESS_STORAGE_KEY,
  UI_UNLOCK_STORAGE_KEY,
];
/** IndexedDB databases created by the mobile app. */
export const APP_INDEXED_DB_NAMES: readonly string[] = [
  "turkify_db",
  "turkify_pwa_audio",
];

export interface KeyValueStorage {
  readonly length: number;
  key(index: number): string | null;
  removeItem(key: string): void;
}

export interface MobileDataDeleteResult {
  removedKeys: string[];
  deletedDatabases: string[];
  failedDatabases: string[];
}

export interface MobileDataDeleteOptions {
  fetcher?: typeof fetch;
  storage?: KeyValueStorage | null;
  indexedDb?: IDBFactory | null;
  closeAudioDb?: () => void;
}

/** Removes only Turkify-owned keys and leaves the security/UI unlock keys. */
export function clearLocalDataKeys(
  storage: KeyValueStorage,
  preserved: readonly string[] = PRESERVED_LOCAL_DATA_KEYS,
): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (
      key &&
      key.startsWith(APP_STORAGE_PREFIX) &&
      !preserved.includes(key)
    ) {
      keys.push(key);
    }
  }
  for (const key of keys) storage.removeItem(key);
  return keys;
}

export function deleteIndexedDb(
  name: string,
  factory: IDBFactory,
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const request = factory.deleteDatabase(name);
      request.onsuccess = () => resolve(true);
      request.onerror = () => resolve(false);
      request.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function clearIndexedDbDatabases(
  factory: IDBFactory,
  names: readonly string[] = APP_INDEXED_DB_NAMES,
): Promise<{ deleted: string[]; failed: string[] }> {
  const deleted: string[] = [];
  const failed: string[] = [];
  for (const name of names) {
    if (await deleteIndexedDb(name, factory)) deleted.push(name);
    else failed.push(name);
  }
  return { deleted, failed };
}

/** Throws with the native route's own message when deletion fails. */
export async function requestNativeDataDelete(
  fetcher: typeof fetch,
): Promise<void> {
  const response = await fetcher(DATA_DELETE_ROUTE, { method: "POST" });
  if (response.ok) return;
  let detail = "";
  try {
    const text = await response.text();
    if (text) {
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === "string") detail = parsed.error;
      } catch {
        detail = text;
      }
    }
  } catch {
    // The status below is the useful part when the body is unreadable.
  }
  throw new Error(detail || `HTTP ${response.status}`);
}

function defaultStorage(): KeyValueStorage | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function defaultIndexedDb(): IDBFactory | null {
  try {
    if (typeof window === "undefined" || !("indexedDB" in window)) return null;
    return window.indexedDB;
  } catch {
    return null;
  }
}

/**
 * Deletes native app data first, then browser-side data. If the native call
 * fails the local data is left alone, so the user can retry without ending up
 * with a half-cleared app that still claims to hold their library.
 */
export async function deleteMobileAppData(
  options: MobileDataDeleteOptions = {},
): Promise<MobileDataDeleteResult> {
  const fetcher = options.fetcher ?? globalThis.fetch?.bind(globalThis);
  if (!fetcher) throw new Error("fetch is not available");
  await requestNativeDataDelete(fetcher);

  const storage =
    options.storage !== undefined ? options.storage : defaultStorage();
  const removedKeys = storage ? clearLocalDataKeys(storage) : [];

  const indexedDb =
    options.indexedDb !== undefined ? options.indexedDb : defaultIndexedDb();
  let deletedDatabases: string[] = [];
  let failedDatabases: string[] = [];
  if (indexedDb) {
    try {
      (options.closeAudioDb ?? closeAudioDbConnections)();
    } catch {
      // A stale connection must not stop the rest of the deletion.
    }
    const result = await clearIndexedDbDatabases(indexedDb);
    deletedDatabases = result.deleted;
    failedDatabases = result.failed;
  }

  // Playback/session effects can write while IndexedDB is closing. Sweep the
  // keys once more so the reload does not restore a just-deleted session.
  const finalKeys = storage ? clearLocalDataKeys(storage) : [];
  for (const key of finalKeys) {
    if (!removedKeys.includes(key)) removedKeys.push(key);
  }

  return { removedKeys, deletedDatabases, failedDatabases };
}