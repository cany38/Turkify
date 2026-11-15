import { expect, test } from "@playwright/test";

import { storedLibraryUpdate } from "../src/hooks/use-library";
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
