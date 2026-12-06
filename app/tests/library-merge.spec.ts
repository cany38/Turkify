import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { mergeLibraryChanges, purgeTracksFromLibrary, remapServerBase, sameLibraryState, stripOversizedCovers } from "../src/lib/library-merge";
import { remapLibraryState } from "../src/lib/library-identity";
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

/**
 * The hook's `remapTrackIds` renames ids on this page and then moves the
 * server base with them. These two tests pin the merge that follows, and the
 * loss the old base handling caused.
 */
test("a rename moves the server base, so a merge after another device keeps this page's like", () => {
  // This page last saw one like on the server, then renamed that file and
  // liked a second song; neither change is saved yet.
  const serverBase = state({ likedIds: ["disk-1"] });
  const mapping = { "disk-1": "disk-1.mp3" };
  const mine = remapLibraryState(state({ likedIds: ["disk-1", "disk-2"] }), mapping);
  // Another device saved meanwhile.
  const theirs = state({ likedIds: ["disk-1", "disk-3"] });

  const merged = mergeLibraryChanges(remapServerBase(serverBase, mapping), mine, theirs);
  expect(merged.likedIds).toContain("disk-2");
});

test("merging against this page's own state instead of the server base loses the unsaved like", () => {
  const mapping = { "disk-1": "disk-1.mp3" };
  const mine = remapLibraryState(state({ likedIds: ["disk-1", "disk-2"] }), mapping);
  const theirs = state({ likedIds: ["disk-1", "disk-3"] });

  // The old bug: the base was overwritten with the local state, so the merge
  // saw no change of this page's own and dropped the new like.
  expect(mergeLibraryChanges(mine, mine, theirs).likedIds).not.toContain("disk-2");
});

test("a cover over the per-cover cap is dropped even when the body would fit", () => {
  const over = state({ playlists: [list("a", [], { cover: "x".repeat(3 * 1024 * 1024) })] });
  const { state: stripped, dropped } = stripOversizedCovers(over, {
    maxCoverLength: 2 * 1024 * 1024,
    maxBodyBytes: 8 * 1024 * 1024,
    measureBody: (s) => JSON.stringify(s).length,
  });
  expect(dropped).toBe(true);
  expect(stripped.playlists[0]?.cover).toBeUndefined();
});

test("covers come off largest-first until the whole body fits the server limit", () => {
  const cover = (bytes: number): string => "c".repeat(bytes);
  const big = state({
    playlists: [
      list("a", [], { cover: cover(2_000_000) }),
      list("b", [], { cover: cover(1_900_000) }),
      list("c", [], { cover: cover(1_800_000) }),
      list("d", [], { cover: cover(1_700_000) }),
      list("e", [], { cover: cover(1_600_000) }),
      list("f", [], { cover: cover(1_500_000) }),
    ],
  });
  const MAX_BODY = 8 * 1024 * 1024;
  const measure = (s: LibraryState): number => JSON.stringify(s).length;

  const { state: stripped, dropped } = stripOversizedCovers(big, {
    maxCoverLength: 2 * 1024 * 1024,
    maxBodyBytes: MAX_BODY,
    measureBody: measure,
  });

  expect(dropped).toBe(true);
  expect(measure(stripped)).toBeLessThanOrEqual(MAX_BODY);
  // The two longest covers went; the rest stayed.
  expect(stripped.playlists.filter((p) => p.cover !== undefined).map((p) => p.id)).toEqual([
    "c",
    "d",
    "e",
    "f",
  ]);
});

test("a save that already fits is left untouched", () => {
  const ok = state({ playlists: [list("a", [], { cover: "x".repeat(1_000) })] });
  const result = stripOversizedCovers(ok, {
    maxCoverLength: 2 * 1024 * 1024,
    maxBodyBytes: 8 * 1024 * 1024,
    measureBody: (s) => JSON.stringify(s).length,
  });
  expect(result.dropped).toBe(false);
  expect(result.state).toBe(ok);
});

test("a local reorder never resurrects an id the other side removed", () => {
  const base = state({ likedIds: ["a", "b", "c"] });
  const mine = state({ likedIds: ["b", "a", "c"] });
  const theirs = state({ likedIds: ["a", "c"] });
  expect(mergeLibraryChanges(base, mine, theirs).likedIds).toEqual(["a", "c"]);

  const playlistBase = state({
    playlists: [list("p", ["a", "b", "c"])],
  });
  const playlistMine = state({
    playlists: [list("p", ["b", "a", "c"])],
  });
  const playlistTheirs = state({
    playlists: [list("p", ["a", "c"])],
  });
  expect(mergeLibraryChanges(playlistBase, playlistMine, playlistTheirs).playlists[0]?.trackIds).toEqual([
    "a",
    "c",
  ]);
});

test("an explicit clear tombstone beats a stale null-base copy", () => {
  const stale = state({ likedIds: ["a"], playlists: [list("p", ["a"])] });
  const cleared = state({ clearedAt: 123 });
  expect(mergeLibraryChanges(null, cleared, stale).likedIds).toEqual([]);
  expect(mergeLibraryChanges(null, cleared, stale).playlists).toEqual([]);
  expect(mergeLibraryChanges(null, stale, cleared).likedIds).toEqual([]);
  expect(mergeLibraryChanges(null, stale, cleared).playlists).toEqual([]);
});

test("edits made after the same clear marker still merge", () => {
  const mine = state({ likedIds: ["local"], clearedAt: 123 });
  const theirs = state({ likedIds: ["remote"], clearedAt: 123 });
  const merged = mergeLibraryChanges(null, mine, theirs);
  expect(merged.likedIds).toEqual(["remote", "local"]);
  expect(merged.clearedAt).toBe(123);
});

test("purgeTracksFromLibrary removes ids and aliases from every library surface", () => {
  const youtube = {
    id: "track-1",
    source: "youtube" as const,
    title: "Track",
    artist: "Artist",
    album: "Album",
    duration: 1,
    cover: "",
    videoId: "video-1",
    externalUrl: "https://www.youtube.com/watch?v=video-1",
  };
  const externalKeep = {
    id: "external-keep",
    source: "spotify" as const,
    title: "Keep",
    artist: "Artist",
    album: "Album",
    duration: 1,
    cover: "",
    externalUrl: "https://open.spotify.com/track/keep",
    previewUrl: null,
  };
  const importedKeep = {
    id: "imported-keep",
    source: "spotify" as const,
    title: "Keep",
    artist: "Artist",
    album: "Album",
    duration: 1,
    cover: "",
  };
  const base = state({
    likedIds: ["track-1", "alias-1", "keep-liked"],
    externalTracks: [youtube, externalKeep],
    playlists: [
      {
        id: "p1",
        name: "First",
        trackIds: ["track-1", "alias-1", "keep-track"],
        importedTracks: [
          { ...importedKeep, id: "imported-remove", localTrackId: "track-1" },
          importedKeep,
        ],
        createdAt: 1,
      },
      {
        id: "p2",
        name: "Untouched",
        trackIds: ["keep-track"],
        importedTracks: [{ ...importedKeep, id: "imported-other", localTrackId: "other" }],
        createdAt: 1,
      },
    ],
    removedTrackIds: ["existing"],
  });

  const next = purgeTracksFromLibrary(base, ["track-1", "alias-1"]);
  expect(next.likedIds).toEqual(["keep-liked"]);
  expect(next.externalTracks.map((track) => track.id)).toEqual(["external-keep"]);
  expect(next.playlists[0].trackIds).toEqual(["keep-track"]);
  expect(next.playlists[0].importedTracks?.map((track) => track.id)).toEqual([
    "imported-keep",
  ]);
  expect(next.playlists[1]).toEqual(base.playlists[1]);
  expect(next.removedTrackIds).toEqual(["existing", "track-1", "alias-1"]);
  // The input is not mutated.
  expect(base.likedIds).toEqual(["track-1", "alias-1", "keep-liked"]);
});
