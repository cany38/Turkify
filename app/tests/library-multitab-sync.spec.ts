import { expect, test } from "@playwright/test";

import { isLibraryResetMessage, isLibraryResetStorageEvent, mergeAdoptedLibraryState, storedLibraryUpdate } from "../src/hooks/use-library";
import { LIBRARY_RESET_CHANNEL, LIBRARY_RESET_KEY } from "../src/lib/storage";
import type { LibraryState } from "../src/lib/types";

function state(partial: Partial<LibraryState>): LibraryState {
  return { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [], ...partial };
}

/**
 * Another tab's write lands in this page only through the `storage` event.
 * These pin what the page adopts and, above all, what it refuses to adopt.
 */

test("a like made in another tab is taken over", () => {
  const current = state({ likedIds: ["a"] });
  const incoming = state({ likedIds: ["a", "b"] });
  expect(storedLibraryUpdate(incoming, current)).toEqual(incoming);
});

test("an identical record changes nothing", () => {
  const current = state({
    likedIds: ["a"],
    playlists: [{ id: "p", name: "P", trackIds: ["a"], createdAt: 1 }],
  });
  expect(storedLibraryUpdate(current, current)).toBeNull();
});

test("an empty record from a fresh tab never wipes content this page holds", () => {
  const current = state({ likedIds: ["a"] });
  expect(storedLibraryUpdate(state({}), current)).toBeNull();
});

test("a fresh tab takes over a full record another tab wrote", () => {
  const incoming = state({ likedIds: ["a"] });
  expect(storedLibraryUpdate(incoming, state({}))).toEqual(incoming);
});

test("no stored record at all is ignored", () => {
  expect(storedLibraryUpdate(null, state({ likedIds: ["a"] }))).toBeNull();
});

test("a dirty local edit is merged with another tab's snapshot", () => {
  const base = state({ likedIds: ["a"] });
  const current = state({ likedIds: ["a", "local"] });
  const incoming = state({ likedIds: ["a", "remote"] });
  const next = storedLibraryUpdate(incoming, current, base);
  expect(next?.likedIds).toEqual(["a", "remote", "local"]);
});

test("an explicit clear tombstone propagates through storage", () => {
  const current = state({ likedIds: ["stale"] });
  const incoming = state({ clearedAt: 123 });
  const next = storedLibraryUpdate(incoming, current, null);
  expect(next?.likedIds).toEqual([]);
  expect(next?.clearedAt).toBe(123);
});

test("null-base adoption keeps local edits but not an untouched stale local copy", () => {
  const local = state({ likedIds: ["local"] });
  const server = state({ likedIds: ["server"] });
  expect(mergeAdoptedLibraryState(local, server, null, true).likedIds).toEqual([
    "server",
    "local",
  ]);
  expect(mergeAdoptedLibraryState(local, server, null, false)).toEqual(server);
});

test("a valid empty server record counts as existing on adoption", () => {
  const local = state({ likedIds: ["stale"] });
  const server = state({ clearedAt: 50 });
  expect(mergeAdoptedLibraryState(local, server, null, false)).toEqual(server);
});

test("the data-delete cross-tab contract is exact", () => {
  expect(LIBRARY_RESET_CHANNEL).toBe("turkify-data-delete");
  expect(LIBRARY_RESET_KEY).toBe("turkify:data-delete:v1");
  expect(isLibraryResetStorageEvent("turkify:data-delete:v1", "123")).toBe(true);
  expect(isLibraryResetStorageEvent("turkify:data-delete:v1", null)).toBe(false);
  expect(isLibraryResetStorageEvent("turkify:library:v1", "123")).toBe(false);
  expect(isLibraryResetMessage({ type: "data-deleted", at: 123 })).toBe(true);
  expect(isLibraryResetMessage({ type: "other", at: 123 })).toBe(false);
  expect(isLibraryResetMessage("data-deleted")).toBe(false);
});
