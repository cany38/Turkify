import { expect, test } from "@playwright/test";

import { getAllTracksFromDB } from "../src/lib/audio-db";
import {
  DISK_ID_MIGRATION_KEY,
  LIBRARY_STORAGE_KEY,
  migrateLocalIdsToDisk,
} from "../src/lib/storage";

interface FakeWindowOptions {
  openError?: boolean;
  readError?: boolean;
  tracks?: Array<{ id: string; fileName?: string }>;
}

function installFakeWindow(options: FakeWindowOptions = {}) {
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => (values.has(key) ? values.get(key)! : null),
    setItem: (key: string, value: string) => {
      values.set(key, String(value));
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const indexedDB = {
    open() {
      const request: {
        result?: unknown;
        error?: Error;
        onsuccess?: () => void;
        onerror?: () => void;
        onupgradeneeded?: () => void;
      } = {};
      queueMicrotask(() => {
        if (options.openError) {
          request.error = new Error("indexedDB is blocked");
          request.onerror?.();
          return;
        }
        request.result = {
          transaction() {
            const tx: { error?: Error; onabort?: () => void } = {};
            return {
              objectStore() {
                return {
                  getAll() {
                    const getAllRequest: {
                      result?: unknown;
                      error?: Error;
                      onsuccess?: () => void;
                      onerror?: () => void;
                    } = {};
                    queueMicrotask(() => {
                      if (options.readError) {
                        getAllRequest.error = new Error("read failed");
                        getAllRequest.onerror?.();
                        return;
                      }
                      getAllRequest.result = options.tracks ?? [];
                      getAllRequest.onsuccess?.();
                    });
                    return getAllRequest;
                  },
                };
              },
              get error() {
                return tx.error;
              },
              set onabort(handler: (() => void) | undefined) {
                tx.onabort = handler;
              },
            };
          },
        };
        request.onsuccess?.();
      });
      return request;
    },
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage, indexedDB },
  });
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: indexedDB,
  });
  return { values, localStorage };
}

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

test.afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  if (originalIndexedDB) Object.defineProperty(globalThis, "indexedDB", originalIndexedDB);
  else Reflect.deleteProperty(globalThis, "indexedDB");
});

test("an IndexedDB read failure is not reported as an empty database", async () => {
  installFakeWindow({ openError: true });
  await expect(getAllTracksFromDB()).rejects.toThrow("indexedDB is blocked");
});

test("a failed read leaves the migration flag unset and a later read retries", async () => {
  const first = installFakeWindow({ readError: true });
  first.values.set(
    LIBRARY_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      likedIds: ["local-1"],
      playlists: [],
      removedTrackIds: [],
      externalTracks: [],
    }),
  );
  await migrateLocalIdsToDisk();
  expect(first.values.has(DISK_ID_MIGRATION_KEY)).toBe(false);

  const second = installFakeWindow({ tracks: [{ id: "local-1", fileName: "song.mp3" }] });
  second.values.set(
    LIBRARY_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      likedIds: ["local-1"],
      playlists: [],
      removedTrackIds: [],
      externalTracks: [],
    }),
  );
  await migrateLocalIdsToDisk();

  expect(second.values.get(DISK_ID_MIGRATION_KEY)).toBe("1");
  const saved = JSON.parse(second.values.get(LIBRARY_STORAGE_KEY)!);
  expect(saved.likedIds).toEqual(["disk-song.mp3"]);
});

test("a genuinely empty successful read completes the migration", async () => {
  const env = installFakeWindow({ tracks: [] });
  await migrateLocalIdsToDisk();
  expect(env.values.get(DISK_ID_MIGRATION_KEY)).toBe("1");
});