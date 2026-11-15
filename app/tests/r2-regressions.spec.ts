import { expect, test } from "@playwright/test";

import { buildDiscoverBlocks } from "../src/lib/discover";
import { isVideoTrack } from "../src/lib/podcast";
import { sanitizePlaylistName } from "../src/lib/playlist-name";
import type { ExternalTrack } from "../src/lib/types";
import { loadVideoHistory, recordVideoWatch, VIDEO_HISTORY_KEY } from "../src/lib/video-history";
import { isYoutubeBotCheck } from "../src/lib/youtube-cooldown";

/**
 * Round-2 regression guards for fixes the mobile copies carried no test for.
 * Kept in one file so the same checks can be copied to every copy.
 */

function tracks(prefix: string, count: number): ExternalTrack[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    title: `${prefix} ${index}`,
    artist: `Artist ${prefix} ${index}`,
    album: "",
    duration: 200,
    cover: "",
    source: "youtube",
    videoId: `${prefix}${index}`,
    externalUrl: "",
  }));
}

test("a byte count or a duration that merely contains 429 is not a bot check", () => {
  // The bug: "429.0KiB/s" and "Received 429 bytes" locked YouTube badges for
  // 30 minutes. Only an HTTP/status/error context may count.
  expect(isYoutubeBotCheck("429.0KiB/s")).toBe(false);
  expect(isYoutubeBotCheck("Received 429 bytes")).toBe(false);

  // A real rate limit still counts.
  expect(isYoutubeBotCheck("HTTP Error 429")).toBe(true);
  expect(isYoutubeBotCheck("status code 429")).toBe(true);
  expect(isYoutubeBotCheck("HTTP Error 429: Too Many Requests")).toBe(true);
});

test("an empty feed stays empty instead of drawing a phantom row", () => {
  expect(buildDiscoverBlocks([], [], 4, 6, true)).toEqual([]);
});

test("a feed too short to fill a row still shows what it has", () => {
  // One video and one song: neither fills a row, but an empty screen is worse.
  const both = buildDiscoverBlocks(tracks("v", 1), tracks("s", 1), 4, 6, true);
  expect(both.map((block) => block.kind)).toEqual(["videos", "songs"]);
  expect(both.map((block) => block.items.length)).toEqual([1, 1]);

  const videoOnly = buildDiscoverBlocks(tracks("v", 1), [], 4, 6, true);
  expect(videoOnly.map((block) => block.kind)).toEqual(["videos"]);
  expect(videoOnly.map((block) => block.items.length)).toEqual([1]);
});

test("once the feed is finished, the long side's leftover rows are drawn", () => {
  // 10 videos and 30 songs at 4/6 a row: one whole round fits, then the songs
  // still have three whole rows left and none of them may be held back.
  const blocks = buildDiscoverBlocks(tracks("v", 10), tracks("s", 30), 4, 6, true);
  expect(blocks.map((block) => block.kind)).toEqual(["videos", "songs", "songs", "songs"]);
  expect(blocks.map((block) => block.items.length)).toEqual([8, 12, 12, 6]);
});

test("while more can arrive, the leftover row waits for the next page", () => {
  const blocks = buildDiscoverBlocks(tracks("v", 10), tracks("s", 100), 4, 6, false);
  expect(blocks.map((block) => block.kind)).toEqual(["videos", "songs"]);
  expect(blocks.map((block) => block.items.length)).toEqual([8, 12]);
});

test("a playlist name made only of forbidden characters is refused", () => {
  expect(sanitizePlaylistName("///")).toBe("Çalma Listesi");
  expect(sanitizePlaylistName("///", "Yedek")).toBe("Yedek");
  expect(sanitizePlaylistName("Rock///Metal")).toBe("Rock Metal");
});

test("a plain audio file is not a video track, so it never becomes a watch", () => {
  // isWatchedVideo (use-audio-player.ts) returns false for anything that is
  // not a local video track, so an mp3/m4a song never reaches recordVideoWatch.
  expect(isVideoTrack({ fileName: "song.mp3" })).toBe(false);
  expect(isVideoTrack({ fileName: "song.m4a" })).toBe(false);
  expect(isVideoTrack({ fileName: "song.opus" })).toBe(false);
  expect(isVideoTrack(null)).toBe(false);

  // The shapes that do carry a picture are still recognised.
  expect(isVideoTrack({ podcast: true })).toBe(true);
  expect(isVideoTrack({ hasVideo: true })).toBe(true);
  expect(isVideoTrack({ videoHeight: 720 })).toBe(true);
  expect(isVideoTrack({ fileName: "clip.mp4" })).toBe(true);
});

interface FakeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}

/** The watch history lives in localStorage; a Node test has no window. */
function installFakeWindow(): { store: Map<string, string>; restore: () => void } {
  const store = new Map<string, string>();
  const localStorage: FakeStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => store.clear(),
  };
  const holder = globalThis as unknown as { window?: unknown };
  const previous = holder.window;
  holder.window = { localStorage };
  return {
    store,
    restore: () => {
      holder.window = previous;
    },
  };
}

test("the watch history keeps only well-formed, newest-first, unique entries", () => {
  const { store, restore } = installFakeWindow();
  try {
    const good = (id: string, at: number) => ({ id, title: `T ${id}`, artist: "A", cover: "", duration: 10, at });
    store.set(
      VIDEO_HISTORY_KEY,
      JSON.stringify([
        good("a", 100),
        good("b", 300),
        { id: "no-title", artist: "A", cover: "", duration: 1, at: 200 },
        good("a", 50), // a repeated id must not appear twice
        { ...good("huge", 400), id: "x".repeat(201) },
      ]),
    );
    expect(loadVideoHistory().map((item) => item.id)).toEqual(["b", "a"]);
  } finally {
    restore();
  }
});

test("recording a watch moves an already-known video back to the top", () => {
  const { restore } = installFakeWindow();
  try {
    recordVideoWatch({ id: "one", title: "One", artist: "A" });
    recordVideoWatch({ id: "two", title: "Two", artist: "B" });
    recordVideoWatch({ id: "one", title: "One again", artist: "A" });
    const history = loadVideoHistory();
    expect(history.map((item) => item.id)).toEqual(["one", "two"]);
    expect(history[0].title).toBe("One again");
  } finally {
    restore();
  }
});

test("a watch with no id or title is not stored", () => {
  const { store, restore } = installFakeWindow();
  try {
    recordVideoWatch({ id: "  ", title: "Nameless", artist: "A" });
    recordVideoWatch({ id: "id", title: "   ", artist: "A" });
    expect(store.has(VIDEO_HISTORY_KEY)).toBe(false);
    expect(loadVideoHistory()).toEqual([]);
  } finally {
    restore();
  }
});
