import { expect, test } from "@playwright/test";

import { contextRepeatTarget, isExpandableContextKey, restoreQueueForContext } from "../src/lib/smart-queue";
import { playlistHistoryKey } from "../src/lib/listening-history";
import type { ImportedPlaylistTrack, Playlist, Track } from "../src/lib/types";

const track = (id: string): Track => ({
  id,
  title: id,
  artist: "Fixture Artist",
  album: "Fixture Album",
  duration: 180,
  cover: "/covers/demo-01.svg",
  source: "library",
  url: `/api/media?f=${id}.mp3`,
});

const gym: Playlist = {
  id: "mix-1",
  name: "Gym",
  trackIds: ["a", "b", "c"],
  createdAt: 1,
};

const pool = [track("a"), track("b"), track("c"), track("outsider")];

test("a session restored inside a list comes back with the whole list", () => {
  // Without this the queue was [b] alone: the track ended, the queue was
  // empty, playback dropped into the library fallback and the context key
  // stopped being the list - so the list never got credited again.
  const queue = restoreQueueForContext(
    track("b"),
    playlistHistoryKey(gym.id),
    pool,
    [gym],
  );

  expect(queue.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
});

test("the restored track itself is kept, not the pool copy", () => {
  const restored = { ...track("b"), url: "/api/media?f=resolved.mp3" };

  const queue = restoreQueueForContext(
    restored,
    playlistHistoryKey(gym.id),
    pool,
    [gym],
  );

  expect(queue.find((entry) => entry.id === "b")).toBe(restored);
});

test("list entries missing from the pool are skipped, order kept", () => {
  const sparse: Playlist = { ...gym, trackIds: ["a", "gone", "c"] };

  const queue = restoreQueueForContext(track("a"), playlistHistoryKey(sparse.id), pool, [
    sparse,
  ]);

  expect(queue.map((entry) => entry.id)).toEqual(["a", "c"]);
});

test("outside a list nothing changes: the single track stays the queue", () => {
  for (const contextKey of ["featured", "fallback", "search:abc", "stream:xyz", "local:file"]) {
    const queue = restoreQueueForContext(track("a"), contextKey, pool, [gym]);
    expect(queue.map((entry) => entry.id)).toEqual(["a"]);
  }
});

test("a list that no longer exists falls back to the single track", () => {
  const queue = restoreQueueForContext(
    track("a"),
    playlistHistoryKey("deleted"),
    pool,
    [gym],
  );

  expect(queue.map((entry) => entry.id)).toEqual(["a"]);
});

test("a track no longer in its list keeps playing on its own", () => {
  const queue = restoreQueueForContext(
    track("outsider"),
    playlistHistoryKey(gym.id),
    pool,
    [gym],
  );

  expect(queue.map((entry) => entry.id)).toEqual(["outsider"]);
});

const localTrack = (id: string, fileName: string, externalId?: string): Track => ({
  ...track(id),
  source: "local",
  fileName,
  externalId,
  objectUrl: `/api/media?f=${encodeURIComponent(fileName)}`,
});

const imported = (id: string, localTrackId: string): ImportedPlaylistTrack => ({
  ...track(id),
  source: "spotify",
  spotifyId: id,
  localTrackId,
  cover: "/covers/demo-07.jpg",
  duration: 210,
});

test("imported playlist rows restore their downloaded tracks in order", () => {
  const one = localTrack("download-a", "a.opus", "spotify-a");
  const two = localTrack("download-b", "b.opus", "spotify-b");
  const three = localTrack("download-c", "c.opus", "spotify-c");
  const importedPlaylist: Playlist = {
    id: "imported",
    name: "Imported",
    trackIds: [],
    importedTracks: [imported("spotify-a", "download-a"), imported("spotify-b", "download-b"), imported("spotify-c", "download-c")],
    createdAt: 1,
  };

  const queue = restoreQueueForContext(two, playlistHistoryKey(importedPlaylist.id), [one, two, three], [importedPlaylist]);

  expect(queue.map((entry) => entry.id)).toEqual(["download-a", "download-b", "download-c"]);
  expect(queue[1]).toBe(two);
});

test("catalog ids downloaded to disk keep the full playlist after restore", () => {
  const one = localTrack("download-a", "a.opus", "spotify-a");
  const two = localTrack("download-b", "b.opus", "spotify-b");
  const three = localTrack("download-c", "c.opus", "spotify-c");
  const catalogPlaylist: Playlist = {
    id: "catalog",
    name: "Catalog",
    trackIds: ["spotify-a", "spotify-b", "spotify-c"],
    createdAt: 1,
  };

  const queue = restoreQueueForContext(two, playlistHistoryKey(catalogPlaylist.id), [one, two, three], [catalogPlaylist]);

  expect(queue.map((entry) => entry.id)).toEqual(["download-a", "download-b", "download-c"]);
  expect(queue[1]).toBe(two);
});

test("legacy disk ids resolve through the id mapping", () => {
  const one = localTrack("download-a", "a.opus", "spotify-a");
  const two = localTrack("download-b", "b.opus", "spotify-b");
  const legacyPlaylist: Playlist = {
    id: "legacy",
    name: "Legacy",
    trackIds: ["disk-a", "disk-b"],
    createdAt: 1,
  };

  const queue = restoreQueueForContext(two, playlistHistoryKey(legacyPlaylist.id), [one, two], [legacyPlaylist], {
    idMapping: { "disk-a": "download-a", "disk-b": "download-b" },
  });

  expect(queue.map((entry) => entry.id)).toEqual(["download-a", "download-b"]);
  expect(queue[1]).toBe(two);
});

test("a missing playlist id does not pull in the restored local track", () => {
  const one = localTrack("download-a", "a.opus", "spotify-a");
  const two = localTrack("download-b", "b.opus", "spotify-b");
  const brokenPlaylist: Playlist = {
    id: "broken",
    name: "Broken",
    trackIds: ["download-a", "missing-id", "download-b"],
    createdAt: 1,
  };

  const queue = restoreQueueForContext(two, playlistHistoryKey(brokenPlaylist.id), [one, two], [brokenPlaylist]);

  expect(queue.map((entry) => entry.id)).toEqual(["download-a", "download-b"]);
  expect(queue[1]).toBe(two);
});

test("a missing id before the list cannot move the restored track forward", () => {
  const one = localTrack("download-a", "a.opus", "spotify-a");
  const two = localTrack("download-b", "b.opus", "spotify-b");
  const brokenPlaylist: Playlist = {
    id: "broken-front",
    name: "Broken front",
    trackIds: ["missing-id", "download-a", "download-b"],
    createdAt: 1,
  };

  const queue = restoreQueueForContext(two, playlistHistoryKey(brokenPlaylist.id), [one, two], [brokenPlaylist]);

  expect(queue.map((entry) => entry.id)).toEqual(["download-a", "download-b"]);
  expect(queue[1]).toBe(two);
});

test("a legacy restored id replaces its mapped playlist slot", () => {
  const one = localTrack("download-a", "a.opus", "spotify-a");
  const two = localTrack("download-b", "b.opus", "spotify-b");
  const legacyPlaylist: Playlist = {
    id: "legacy-slot",
    name: "Legacy slot",
    trackIds: ["disk-a", "disk-b"],
    createdAt: 1,
  };
  const restored = track("disk-b");

  const queue = restoreQueueForContext(restored, playlistHistoryKey(legacyPlaylist.id), [one, two], [legacyPlaylist], {
    idMapping: { "disk-a": "download-a", "disk-b": "download-b" },
  });

  expect(queue.map((entry) => entry.id)).toEqual(["download-a", "disk-b"]);
  expect(queue[1]).toBe(restored);
});

test("a late playlist re-resolves the queue after an empty first restore", () => {
  const first = restoreQueueForContext(track("b"), playlistHistoryKey(gym.id), pool, []);
  expect(first.map((entry) => entry.id)).toEqual(["b"]);

  const late = restoreQueueForContext(track("b"), playlistHistoryKey(gym.id), pool, [gym]);
  expect(late.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
});

test("liked, all and local contexts restore their full lists", () => {
  const liked = restoreQueueForContext(track("b"), "liked", pool, [gym], {
    likedIds: ["a", "b", "c"],
  });
  expect(liked.map((entry) => entry.id)).toEqual(["a", "b", "c"]);

  const all = restoreQueueForContext(track("b"), "all", pool, [gym]);
  expect(all.map((entry) => entry.id)).toEqual(["a", "b", "c", "outsider"]);

  const localPool = [track("library"), localTrack("disk-a", "a.opus"), localTrack("disk-b", "b.opus")];
  const local = restoreQueueForContext(localTrack("disk-b", "b.opus"), "local", localPool, [gym]);
  expect(local.map((entry) => entry.id)).toEqual(["disk-a", "disk-b"]);
});

test("an app resolver wins and keeps the restored track in its true slot", () => {
  const queue = restoreQueueForContext(track("b"), playlistHistoryKey(gym.id), pool, [gym], {
    resolveContextTracks: () => [track("a"), track("b"), track("c")],
  });

  expect(queue.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
});

test("an app resolver does not prepend a track removed from the playlist", () => {
  const queue = restoreQueueForContext(track("outsider"), playlistHistoryKey(gym.id), pool, [gym], {
    resolveContextTracks: () => [track("a"), track("b"), track("c")],
  });

  expect(queue.map((entry) => entry.id)).toEqual(["outsider"]);
});

test("a genuine one-song playlist still wraps onto itself", () => {
  const single: Playlist = { ...gym, trackIds: ["a"] };
  const queue = restoreQueueForContext(track("a"), playlistHistoryKey(single.id), pool, [single]);

  expect(queue.map((entry) => entry.id)).toEqual(["a"]);
  expect(contextRepeatTarget(queue, "a", false)?.id).toBe("a");
  expect(contextRepeatTarget([track("a"), track("b")], "a", false)?.id).toBe("b");
});

test("only list and library contexts expand; standalone contexts do not", () => {
  for (const key of ["playlist:x", "liked", "home:liked", "all", "local"]) {
    expect(isExpandableContextKey(key), key).toBe(true);
  }
  for (const key of ["search:x", "stream:x", "local:file", "featured", "fallback"]) {
    expect(isExpandableContextKey(key), key).toBe(false);
  }
});
