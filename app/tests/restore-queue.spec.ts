import { expect, test } from "@playwright/test";

import { restoreQueueForContext } from "../src/lib/smart-queue";
import { playlistHistoryKey } from "../src/lib/listening-history";
import type { Playlist, Track } from "../src/lib/types";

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
  // stopped being the list — so the list never got credited again.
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
  for (const contextKey of ["all", "featured", "fallback", "search:abc", "liked"]) {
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
