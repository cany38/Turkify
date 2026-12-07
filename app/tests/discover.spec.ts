import { expect, test } from "@playwright/test";

import { buildDiscoverBlocks, dedupeBySong, hasUsableItems, hasUsableYoutubeTracks, needsSongSeedSearch, selectDiscoverShortSide } from "../src/lib/discover";
import type { ExternalTrack } from "../src/lib/types";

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

const kinds = (blocks: ReturnType<typeof buildDiscoverBlocks>) => blocks.map((block) => block.kind);

test("while more can come, only whole rounds of two video rows and two song rows are laid out", () => {
  // PC: 4 videos and 6 songs a row, so a round is 8 videos and 12 songs.
  const blocks = buildDiscoverBlocks(tracks("v", 20), tracks("s", 100), 4, 6, false);
  expect(kinds(blocks)).toEqual(["videos", "songs", "videos", "songs"]);
  expect(blocks.map((block) => block.items.length)).toEqual([8, 12, 8, 12]);
});

test("a finished feed lays out the rest in whole rows, so nothing is lost", () => {
  const blocks = buildDiscoverBlocks(tracks("v", 20), tracks("s", 100), 4, 6, true);
  // Two whole rounds, then the last 4 videos (one whole row) and the remaining
  // 76 songs in six whole rows; the 4 songs left over do not fill a row.
  expect(kinds(blocks)).toEqual(["videos", "songs", "videos", "songs", "videos", "songs", "songs", "songs", "songs", "songs", "songs"]);
  expect(blocks.map((block) => block.items.length)).toEqual([8, 12, 8, 12, 4, 12, 12, 12, 12, 12, 12]);
});

test("a finished feed drops a half row instead of drawing it", () => {
  // Phone: 2 videos and 3 songs a row.
  // One round, then 1 video and 2 songs left: neither fills a row, so neither is drawn.
  const blocks = buildDiscoverBlocks(tracks("v", 5), tracks("s", 8), 2, 3, true);
  expect(kinds(blocks)).toEqual(["videos", "songs"]);
  expect(blocks.map((block) => block.items.length)).toEqual([4, 6]);
});

test("with one side switched off, the other side is laid out alone in whole rows", () => {
  // 16 songs at 6 a row: two whole rows, the 4 left over are not drawn.
  const blocks = buildDiscoverBlocks([], tracks("s", 16), 4, 6, true);
  expect(kinds(blocks)).toEqual(["songs"]);
  expect(blocks.map((block) => block.items.length)).toEqual([12]);
});

test("the Spotify and YouTube copies of one song are offered once", () => {
  const spotify: ExternalTrack = {
    id: "spotify-gel",
    title: "Gel",
    artist: "Umur Doma, Hande Ünsal",
    album: "",
    duration: 200,
    cover: "",
    source: "spotify",
    externalUrl: "",
    previewUrl: null,
  };
  const youtube = { ...tracks("y", 1)[0], title: "Umur Doma - Gel (Official Video)", artist: "Umur Doma" };
  expect(dedupeBySong([spotify, youtube]).map((track) => track.id)).toEqual([spotify.id]);
});

test("an enabled but empty side gets the next page before the non-empty side", () => {
  expect(selectDiscoverShortSide([], [1, 2], { videos: true, songs: true })).toBe("videos");
  expect(selectDiscoverShortSide([1, 2], [], { videos: true, songs: true })).toBe("songs");
  expect(selectDiscoverShortSide([], [1, 2], { videos: false, songs: true })).toBe("songs");
});

test("an empty or failed provider answer never counts as a usable seed search", () => {
  expect(hasUsableItems({ status: "fulfilled", value: [] })).toBe(false);
  expect(hasUsableItems({ status: "rejected", reason: new Error("no") })).toBe(false);
  expect(hasUsableItems({ status: "fulfilled", value: [tracks("one", 1)[0]] })).toBe(true);
  expect(hasUsableYoutubeTracks({ status: "fulfilled", value: { tracks: [] } })).toBe(false);
  const podcast = { ...tracks("pod", 1)[0], podcast: true };
  expect(hasUsableYoutubeTracks({ status: "fulfilled", value: { tracks: [podcast] } }, (track) => !track.podcast)).toBe(false);
  expect(hasUsableYoutubeTracks({ status: "fulfilled", value: { tracks: [tracks("song", 1)[0]] } }, (track) => !track.podcast)).toBe(true);
});

test("a song seed stays retryable until every wanted provider covered it", () => {
  const both = { spotify: true, youtube: true };
  expect(needsSongSeedSearch("artist", both, { spotify: new Set(["artist"]), youtube: new Set(["artist"]) })).toBe(false);
  expect(needsSongSeedSearch("artist", both, { spotify: new Set(["artist"]), youtube: new Set() })).toBe(true);
  expect(needsSongSeedSearch("artist", both, { spotify: new Set(), youtube: new Set(["artist"]) })).toBe(true);
  expect(needsSongSeedSearch("artist", { spotify: true, youtube: false }, { spotify: new Set(["artist"]), youtube: new Set() })).toBe(false);
});
