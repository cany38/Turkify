import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { mergeLibraryStates, sourceLibraryIdSet, alignTrackIds } from "../src/lib/transfer";
import { readTrackMeta, saveTrackMetaEntry } from "../src/lib/track-meta";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) =>
      fs.rm(dir, { recursive: true, force: true }).catch(() => undefined),
    ),
  );
});

/**
 * What a transfer does to likes and playlists.
 *
 * Until this existed, pulling from a phone brought songs and nothing else:
 * everything that makes a library a library stayed on the phone. The rules
 * mirror the Android puller, which had them all along.
 */

test("likes are a union and this device's order comes first", () => {
  const merged = mergeLibraryStates(
    { likedIds: ["download-a", "download-b"] },
    { likedIds: ["download-b", "download-c"] },
    null,
    new Set(),
  );
  expect(merged.likedIds).toEqual(["download-a", "download-b", "download-c"]);
});

test("a like on a song both sides have follows this device's renaming", () => {
  // The song was here first under its own id; the transfer adopted the
  // source's id for it, so this device's like has to move with it.
  const merged = mergeLibraryStates(
    { likedIds: ["disk-Song.webm", "download-keep"] },
    { likedIds: ["download-source"] },
    { "disk-Song.webm": "download-source" },
    new Set(),
  );
  expect(merged.likedIds).toEqual(["download-source", "download-keep"]);
});

test("a list on both sides keeps this device's order and gains what it missed", () => {
  const merged = mergeLibraryStates(
    {
      playlists: [
        { id: "p1", name: "Gym", createdAt: 1, trackIds: ["t1", "t2"] },
        { id: "p2", name: "Only here", createdAt: 2, trackIds: ["t9"] },
      ],
    },
    {
      playlists: [
        { id: "other-id", name: "Gym", createdAt: 3, trackIds: ["t2", "t3"] },
        { id: "p3", name: "Only there", createdAt: 4, trackIds: ["t7"] },
      ],
    },
    null,
    new Set(),
  );
  const playlists = merged.playlists as Record<string, unknown>[];
  expect(playlists).toHaveLength(3);
  // Matched by name even though the ids differ, and t3 joined at the end.
  expect(playlists[0].trackIds).toEqual(["t1", "t2", "t3"]);
  // This device's own list is untouched, and the source's is adopted whole.
  expect(playlists[1].name).toBe("Only here");
  expect(playlists[2].name).toBe("Only there");
});

test("imported stream entries in a shared list are merged, not dropped", () => {
  const merged = mergeLibraryStates(
    {
      playlists: [
        {
          id: "p1",
          name: "Mix",
          createdAt: 1,
          trackIds: [],
          importedTracks: [{ id: "spotify-1", title: "Mine" }],
        },
      ],
    },
    {
      playlists: [
        {
          id: "p1",
          name: "Mix",
          createdAt: 1,
          trackIds: [],
          importedTracks: [
            { id: "spotify-1", title: "Theirs, same song" },
            { id: "spotify-2", title: "Theirs only" },
          ],
        },
      ],
    },
    null,
    new Set(),
  );
  const imported = (merged.playlists as Record<string, unknown>[])[0].importedTracks as {
    id: string;
    title: string;
  }[];
  expect(imported.map((item) => item.id)).toEqual(["spotify-1", "spotify-2"]);
  // Same id on both sides: this device's copy is the one that stays.
  expect(imported[0].title).toBe("Mine");
});

test("the source decides what stays hidden among its own songs", () => {
  const merged = mergeLibraryStates(
    // This device hides one of the source's songs and one of its own.
    { removedTrackIds: ["download-theirs", "download-mine"] },
    // The source hides a different one of its songs, and no longer hides the
    // one this device was hiding.
    { removedTrackIds: ["download-theirs2"] },
    null,
    // Both "theirs" ids belong to the source.
    new Set(["theirs", "theirs2"]),
  );
  // The stale hide is gone, this device's own hide stays, the source's joins.
  expect(merged.removedTrackIds).toEqual(["download-mine", "download-theirs2"]);
});

test("a missing or broken remote state leaves this device's library alone", () => {
  const local = {
    likedIds: ["download-a"],
    playlists: [{ id: "p", name: "Keep", createdAt: 1, trackIds: ["t"] }],
    removedTrackIds: ["download-x"],
    externalTracks: [{ id: "spotify-9" }],
  };
  const merged = mergeLibraryStates(local, null, null, new Set());
  expect(merged.likedIds).toEqual(["download-a"]);
  expect((merged.playlists as unknown[])).toHaveLength(1);
  expect(merged.removedTrackIds).toEqual(["download-x"]);
  expect((merged.externalTracks as { id: string }[])[0].id).toBe("spotify-9");
});

test("songs already here take the source's id, and report the change", async () => {
  const dir = await makeTempDir("turkify-align-");

  // One song here with its own id, one with no record at all.
  await saveTrackMetaEntry(
    "Shared.webm",
    { title: "Shared", artist: "A", album: "", libraryId: "local-id", updatedAt: 1 },
    dir,
  );
  await saveTrackMetaEntry(
    "NoId.webm",
    { title: "NoId", artist: "B", album: "", updatedAt: 1 },
    dir,
  );

  const mapping = await alignTrackIds(
    [
      { fileName: "Shared.webm", libraryId: "source-id" },
      { fileName: "NoId.webm", libraryId: "source-id-2" },
      // Not here yet: the copy pass owns it, so it is not remapped.
      { fileName: "Absent.webm", libraryId: "source-id-3" },
    ],
    dir,
  );

  expect(mapping).toEqual({
    "download-local-id": "download-source-id",
    "disk-NoId.webm": "download-source-id-2",
  });

  // The records really carry the source's ids now, titles untouched.
  const meta = await readTrackMeta(dir);
  expect(meta["Shared.webm"]?.libraryId).toBe("source-id");
  expect(meta["Shared.webm"]?.title).toBe("Shared");
  expect(meta["NoId.webm"]?.libraryId).toBe("source-id-2");
});

test("songs with different file names but same externalId take the source id", async () => {
  const dir = await makeTempDir("turkify-align-ext-");
  await saveTrackMetaEntry(
    "9f3a.m4a",
    { title: "Dudu", artist: "Tarkan", album: "", libraryId: "local-id", externalId: "youtube-xyz", updatedAt: 1 },
    dir,
  );

  const mapping = await alignTrackIds(
    [{ fileName: "Tarkan - Dudu.m4a", libraryId: "source-id", externalId: "youtube-xyz" }],
    dir,
  );

  expect(mapping).toEqual({ "download-local-id": "download-source-id" });
  const meta = await readTrackMeta(dir);
  expect(meta["9f3a.m4a"]?.libraryId).toBe("source-id");
});

test("a song that takes the source's id remembers the ids it had", async () => {
  // The page keeps song remixes and play counts under the old id; with no
  // trace of it on the record a transfer left them behind for good.
  const dir = await makeTempDir("turkify-align-prev-");
  await saveTrackMetaEntry(
    "Song.m4a",
    { title: "Song", artist: "A", album: "", libraryId: "first", updatedAt: 1 },
    dir,
  );

  await alignTrackIds([{ fileName: "Song.m4a", libraryId: "second" }], dir);
  await alignTrackIds([{ fileName: "Song.m4a", libraryId: "third" }], dir);

  const meta = await readTrackMeta(dir);
  expect(meta["Song.m4a"]?.libraryId).toBe("third");
  expect(meta["Song.m4a"]?.previousLibraryIds).toEqual(["first", "second"]);
});

test("the source's tracked ids are what removal ownership is judged on", () => {
  const ids = sourceLibraryIdSet([
    { fileName: "a.webm", libraryId: "one" },
    { fileName: "b.webm" },
    { fileName: "c.webm", libraryId: "two" },
  ]);
  expect([...ids].sort()).toEqual(["one", "two"]);
});
