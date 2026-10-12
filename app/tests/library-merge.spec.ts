import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { mergeLibraryChanges, sameLibraryState } from "../src/lib/library-merge";
import { readLibraryRecord, writeLibraryFile } from "../src/lib/library-store";
import type { LibraryState, Playlist } from "../src/lib/types";

/**
 * Two pages saving one library file: each used to overwrite the other's whole
 * copy, so a like made on the phone vanished the moment the computer saved.
 */

function list(id: string, trackIds: string[], extra: Partial<Playlist> = {}): Playlist {
  return { id, name: id, trackIds, createdAt: 1, ...extra };
}

function state(partial: Partial<LibraryState>): LibraryState {
  return { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [], ...partial };
}

test("a like made on each side survives, and so does an unlike", () => {
  const base = state({ likedIds: ["a", "b"] });
  const mine = state({ likedIds: ["a", "b", "mine"] });
  const theirs = state({ likedIds: ["b", "theirs"] });
  expect(mergeLibraryChanges(base, mine, theirs).likedIds).toEqual(["b", "theirs", "mine"]);
});

test("this side's unlike holds even when the other side kept the song", () => {
  const base = state({ likedIds: ["a", "b"] });
  const mine = state({ likedIds: ["b"] });
  const theirs = state({ likedIds: ["a", "b", "c"] });
  expect(mergeLibraryChanges(base, mine, theirs).likedIds).toEqual(["b", "c"]);
});

test("lists: deleted here goes, created on either side joins, tracks merge inside", () => {
  const base = state({ playlists: [list("keep", ["1", "2"]), list("drop", ["x"])] });
  const mine = state({ playlists: [list("keep", ["1", "2", "3"]), list("new-here", ["n"])] });
  const theirs = state({
    playlists: [list("keep", ["2", "4"]), list("drop", ["x"]), list("new-there", ["t"])],
  });
  const merged = mergeLibraryChanges(base, mine, theirs);
  expect(merged.playlists.map((p) => p.id)).toEqual(["keep", "new-there", "new-here"]);
  expect(merged.playlists[0]?.trackIds).toEqual(["2", "4", "3"]);
});

test("a renamed list keeps this side's name only where this side changed it", () => {
  const base = state({ playlists: [list("l", [], { name: "Old", cover: "c1" })] });
  const mine = state({ playlists: [list("l", [], { name: "Mine", cover: "c1" })] });
  const theirs = state({ playlists: [list("l", [], { name: "Old", cover: "c2" })] });
  const merged = mergeLibraryChanges(base, mine, theirs).playlists[0];
  expect(merged?.name).toBe("Mine");
  expect(merged?.cover).toBe("c2");
});

test("with no known base nothing is removed: both sides are joined", () => {
  const mine = state({ likedIds: ["a"] });
  const theirs = state({ likedIds: ["b"] });
  expect(mergeLibraryChanges(null, mine, theirs).likedIds).toEqual(["b", "a"]);
});

test("same content reads as same, a changed list does not", () => {
  const a = state({ likedIds: ["x"], playlists: [list("l", ["1"])] });
  expect(sameLibraryState(a, state({ likedIds: ["x"], playlists: [list("l", ["1"])] }))).toBe(true);
  expect(sameLibraryState(a, state({ likedIds: ["x"], playlists: [list("l", ["1", "2"])] }))).toBe(false);
});

test("every write moves the stored revision on by one", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-library-rev-"));
  try {
    expect((await readLibraryRecord(dir)).revision).toBe(0);
    await writeLibraryFile(state({ likedIds: ["a"] }), dir);
    await writeLibraryFile(state({ likedIds: ["a", "b"] }), dir);
    const record = await readLibraryRecord(dir);
    expect(record.revision).toBe(2);
    expect(record.state?.likedIds).toEqual(["a", "b"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
