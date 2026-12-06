import { expect, test } from "@playwright/test";

import fs from "node:fs";
import path from "node:path";

import {
  APP_INDEXED_DB_NAMES,
  DATA_DELETE_CHANNEL,
  DATA_DELETE_ROUTE,
  DATA_DELETE_STORAGE_KEY,
  PRESERVED_LOCAL_DATA_KEYS,
  clearLocalDataKeys,
  deleteMobileAppData,
  isDataDeleteNotice,
  nextDeleteStage,
  publishDataDeleted,
} from "../src/lib/data-delete";
import { MESSAGES } from "../src/lib/i18n";

class MemoryStorage {
  private values = new Map<string, string>();

  constructor(seed: Record<string, string>) {
    for (const [key, value] of Object.entries(seed)) this.values.set(key, value);
  }

  get length(): number {
    return this.values.size;
  }

  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null;
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

test("open shows the orange confirmation and cancel closes it", () => {
  expect(nextDeleteStage("closed", "open")).toBe("orange");
  expect(nextDeleteStage("orange", "cancel")).toBe("closed");
});

test("continue opens the red confirmation; confirm on orange is a mismatch", () => {
  expect(nextDeleteStage("orange", "continue")).toBe("red");
  expect(nextDeleteStage("orange", "confirm")).toBe("orange");
  expect(nextDeleteStage("red", "cancel")).toBe("closed");
});

test("red confirmation deletes only after Onayla", () => {
  expect(nextDeleteStage("red", "confirm")).toBe("done");
  expect(nextDeleteStage("red", "cancel")).toBe("closed");
});

test("local data clearing removes only Turkify keys and keeps security/UI keys", () => {
  const storage = new MemoryStorage({
    "turkify:library:v1": "{}",
    "turkify:listening-history:v1": "{}",
    "turkify:wrapped-yearly:v1": "{}",
    "turkify:access:v1": "fingerprint",
    "turkify:ui-unlocked:v1": "1",
    "unrelated:key": "keep",
  });

  const removed = clearLocalDataKeys(storage).sort();

  expect(removed).toEqual([
    "turkify:library:v1",
    "turkify:listening-history:v1",
    "turkify:wrapped-yearly:v1",
  ]);
  for (const key of PRESERVED_LOCAL_DATA_KEYS) {
    expect(storage.getItem(key)).not.toBeNull();
  }
  expect(storage.getItem("unrelated:key")).toBe("keep");
});

test("native deletion runs first, then local storage and IndexedDB are cleared", async () => {
  const calls: string[] = [];
  const storage = new MemoryStorage({
    "turkify:library:v1": "{}",
    "turkify:playback:v1": "{}",
  });
  const fetcher = async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push("native");
    expect(String(url)).toBe(DATA_DELETE_ROUTE);
    expect(init?.method).toBe("POST");
    return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
  };
  const indexedDb = {
    deleteDatabase(name: string) {
      calls.push(`db:${name}`);
      const request = {
        onsuccess: null as null | (() => void),
        onerror: null as null | (() => void),
        onblocked: null as null | (() => void),
      };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  } as unknown as IDBFactory;

  const result = await deleteMobileAppData({
    fetcher: fetcher as typeof fetch,
    storage,
    indexedDb,
    closeAudioDb: () => calls.push("close"),
  });

  expect(calls[0]).toBe("native");
  expect(calls).toContain("close");
  expect(result.removedKeys.sort()).toEqual([
    "turkify:library:v1",
    "turkify:playback:v1",
  ]);
  expect(result.deletedDatabases).toEqual([...APP_INDEXED_DB_NAMES]);
  expect(result.failedDatabases).toEqual([]);
  expect(storage.getItem("turkify:library:v1")).toBeNull();
});

test("a native failure leaves local data intact so the user can retry", async () => {
  const storage = new MemoryStorage({ "turkify:library:v1": "{}" });
  const fetcher = async () =>
    new Response(JSON.stringify({ error: "disk full" }), { status: 500 });

  let failure: unknown = null;
  try {
    await deleteMobileAppData({
      fetcher: fetcher as typeof fetch,
      storage,
      indexedDb: null,
    });
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain("disk full");
  expect(storage.getItem("turkify:library:v1")).toBe("{}");
});

test("destructive settings copy exists in TR, EN and AZ", () => {
  for (const locale of ["tr", "en", "az"] as const) {
    const settings = MESSAGES[locale].settings;
    expect(settings.dataDeleteTitle.length).toBeGreaterThan(0);
    expect(settings.dataDeleteDescription.length).toBeGreaterThan(0);
    expect(settings.dataDeleteOpen.length).toBeGreaterThan(0);
    expect(settings.dataDeleteDialogTitle.length).toBeGreaterThan(0);
    expect(settings.dataDeleteConfirmTitle.length).toBeGreaterThan(0);
    expect(settings.dataDeleteOrangeMessage.length).toBeGreaterThan(0);
    expect(settings.dataDeleteRedMessage.length).toBeGreaterThan(0);
    expect(settings.dataDeleteCancel.length).toBeGreaterThan(0);
    expect(settings.dataDeleteContinue.length).toBeGreaterThan(0);
    expect(settings.dataDeleteConfirm.length).toBeGreaterThan(0);
    expect(settings.dataDeleteDeleting.length).toBeGreaterThan(0);
    expect(settings.dataDeleteFailed({ error: "x" })).toContain("x");
  }
  expect(MESSAGES.tr.settings.dataDeleteTitle).toBe("Tehlikeli bölge");
  expect(MESSAGES.tr.settings.dataDeleteOpen).toBe("Verileri sil");
  expect(MESSAGES.tr.settings.dataDeleteConfirm).toBe("Onayla");
  expect(MESSAGES.en.settings.dataDeleteOpen).not.toBe(MESSAGES.tr.settings.dataDeleteOpen);
  expect(MESSAGES.az.settings.dataDeleteOpen).not.toBe(MESSAGES.tr.settings.dataDeleteOpen);
});

test("data delete broadcast uses the exact cross-tab contract", () => {
  const messages: unknown[] = [];
  const writes: [string, string][] = [];
  const notice = publishDataDeleted(123, {
    broadcast: (message) => messages.push(message),
    storage: { setItem: (key, value) => writes.push([key, value]) },
  });

  expect(DATA_DELETE_CHANNEL).toBe("turkify-data-delete");
  expect(DATA_DELETE_STORAGE_KEY).toBe("turkify:data-delete:v1");
  expect(notice).toEqual({ type: "data-deleted", at: 123 });
  expect(messages).toEqual([{ type: "data-deleted", at: 123 }]);
  expect(writes).toEqual([
    ["turkify:data-delete:v1", JSON.stringify({ at: 123 })],
  ]);
  expect(isDataDeleteNotice({ type: "data-deleted", at: 123 })).toBe(true);
  expect(isDataDeleteNotice({ type: "data-deleted" })).toBe(false);
  expect(isDataDeleteNotice({ type: "other", at: 123 })).toBe(false);
  expect(isDataDeleteNotice(null)).toBe(false);
});

test("data delete broadcast is best-effort when storage and channel fail", () => {
  const notice = publishDataDeleted(7, {
    storage: {
      setItem: () => {
        throw new Error("storage blocked");
      },
    },
    broadcast: () => {
      throw new Error("channel blocked");
    },
  });
  expect(notice).toEqual({ type: "data-deleted", at: 7 });
});

test("confirm flow publishes only after successful deletion and before reload", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "src/components/data-delete-settings.tsx"),
    "utf8",
  );
  const start = source.indexOf("const confirmDelete");
  const end = source.indexOf("return (", start);
  const block = source.slice(start, end);
  const deleteAt = block.indexOf("await deleteMobileAppData()");
  const guardAt = block.indexOf("if (result.failedDatabases.length > 0)");
  const publishAt = block.indexOf("publishDataDeleted(Date.now())");
  const reloadAt = block.indexOf("window.location.reload()");

  expect(deleteAt).toBeGreaterThanOrEqual(0);
  expect(guardAt).toBeGreaterThan(deleteAt);
  expect(publishAt).toBeGreaterThan(guardAt);
  expect(reloadAt).toBeGreaterThan(publishAt);
});