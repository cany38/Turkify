import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

import {
  playlistHistoryKey,
  rankFeaturedItems,
  rankListenedTracks,
  remapListeningHistoryKeys,
  type ListeningHistory,
} from "../src/lib/listening-history";
import {
  applyPlaylistHistoryTombstones,
  mergeListeningHistorySnapshots,
  PLAYLIST_HISTORY_TOMBSTONES_KEY,
} from "../src/hooks/use-audio-player";

const track = (id: string) => ({ id });
const playlist = (id: string) => ({ id });

test("a song merely started never enters Most Listened", () => {
  // Playback writes a `count: 0` record the moment a song starts, so smart
  // shuffle knows when it was last touched. Most Listened must ignore it.
  const history: ListeningHistory = {
    "real-listen": { count: 3, lastPlayed: 1_000 },
    "just-started": { count: 0, lastPlayed: 9_999 },
  };

  const items = rankFeaturedItems(
    [track("real-listen"), track("just-started")],
    [],
    history,
  );

  expect(items).toEqual([{ kind: "track", track: { id: "real-listen" } }]);
  expect(rankListenedTracks([track("real-listen"), track("just-started")], history))
    .toEqual([{ id: "real-listen" }]);
});

test("a list only opened never enters Most Listened either", () => {
  const history: ListeningHistory = {
    [playlistHistoryKey("opened")]: { count: 0, lastPlayed: 9_999 },
    [playlistHistoryKey("played")]: { count: 2, lastPlayed: 5 },
  };

  const items = rankFeaturedItems([], [playlist("opened"), playlist("played")], history);

  expect(items).toEqual([{ kind: "playlist", playlist: { id: "played" } }]);
});

test("songs and lists rank on one scale, most listened first", () => {
  const history: ListeningHistory = {
    song: { count: 4, lastPlayed: 10 },
    [playlistHistoryKey("mix")]: { count: 9, lastPlayed: 10 },
  };

  const items = rankFeaturedItems([track("song")], [playlist("mix")], history);

  expect(items).toEqual([
    { kind: "playlist", playlist: { id: "mix" } },
    { kind: "track", track: { id: "song" } },
  ]);
});

test("the same song reaching the ranking twice is listed once", () => {
  const history: ListeningHistory = { song: { count: 4, lastPlayed: 10 } };

  const items = rankFeaturedItems([track("song"), track("song")], [], history);

  expect(items).toHaveLength(1);
});

test("listening counts follow a track id rename", () => {
  const next = remapListeningHistoryKeys(
    {
      "disk-song.m4a": { count: 5, lastPlayed: 100 },
      "library-demo": { count: 1, lastPlayed: 50 },
    },
    { "disk-song.m4a": "download-copy-123" },
  );

  expect(next).toEqual({
    "download-copy-123": { count: 5, lastPlayed: 100 },
    "library-demo": { count: 1, lastPlayed: 50 },
  });
});

test("records meeting under the new id add up instead of one winning", () => {
  const next = remapListeningHistoryKeys(
    {
      "disk-song.mp3": { count: 2, lastPlayed: 100 },
      "download-copy-123": { count: 3, lastPlayed: 40 },
    },
    { "disk-song.mp3": "download-copy-123" },
  );

  expect(next).toEqual({ "download-copy-123": { count: 5, lastPlayed: 100 } });
});

test("a mapping that moves nothing reports no change", () => {
  expect(
    remapListeningHistoryKeys(
      { "library-demo": { count: 1, lastPlayed: 50 } },
      { "disk-gone.mp3": "download-copy-123" },
    ),
  ).toBeNull();
});

test("cross-tab merge keeps the higher count and the later timestamp", () => {
  const merged = mergeListeningHistorySnapshots(
    {
      song: { count: 2, lastPlayed: 100 },
      "playlist:mix": { count: 1, lastPlayed: 50 },
    },
    {
      song: { count: 5, lastPlayed: 80 },
      other: { count: 1, lastPlayed: 200 },
    },
    {
      song: { count: 3, lastPlayed: 150 },
    },
  );

  expect(merged).toEqual({
    song: { count: 5, lastPlayed: 150 },
    "playlist:mix": { count: 1, lastPlayed: 50 },
    other: { count: 1, lastPlayed: 200 },
  });
});

test("cross-tab merge ignores malformed entries", () => {
  const merged = mergeListeningHistorySnapshots({
    bad: null,
    negative: { count: -1, lastPlayed: 5 },
    good: { count: 1, lastPlayed: 1 },
  } as unknown as ListeningHistory);

  expect(merged).toEqual({ good: { count: 1, lastPlayed: 1 } });
});

test("a playlist tombstone removes the key and leaves songs alone", () => {
  const history: ListeningHistory = {
    song: { count: 4, lastPlayed: 10 },
    "playlist:mix": { count: 9, lastPlayed: 20 },
  };

  const next = applyPlaylistHistoryTombstones(history, { "playlist:mix": 30 });
  expect(next).toEqual({ song: { count: 4, lastPlayed: 10 } });
  expect(next).not.toBe(history);

  expect(applyPlaylistHistoryTombstones(history, {})).toBe(history);
  expect(applyPlaylistHistoryTombstones(history, { song: 30 })).toBe(history);
});

test("the player listens for cross-tab history and tombstone updates", () => {
  expect(PLAYLIST_HISTORY_TOMBSTONES_KEY).toContain("tombstone");
  const source = fs.readFileSync(
    path.join(process.cwd(), "src", "hooks", "use-audio-player.ts"),
    "utf8",
  );
  expect(source).toContain('window.addEventListener("storage", handleStorage)');
  expect(source).toContain("mergeListeningHistorySnapshots(");
  expect(source).toContain("persistListeningHistory(next);");
  expect(source).toContain("writePlaylistHistoryTombstones(tombstones)");
  expect(source).toContain("readPlaylistHistoryTombstones()");
});
