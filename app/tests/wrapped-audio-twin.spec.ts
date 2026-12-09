import { expect, test } from "@playwright/test";

import type { WrappedStats } from "../src/lib/wrapped";
import {
  audioTwinCacheKey,
  audioTwinGiftTrack,
  buildAudioTwinRequest,
  formatTwinHour,
  isAudioTwinResult,
} from "../src/lib/wrapped-audio-twin";

const stats = {
  year: 2026,
  peakHour: 22,
  topArtists: [{ name: "Rick Astley", plays: 12, seconds: 2400 }],
  topTracks: [{ title: "Owned", artist: "Artist" }],
} as unknown as WrappedStats;

test("the Wrapped request contains only real artist and listening values", () => {
  const request = buildAudioTwinRequest(stats, []);
  expect(request.year).toBe(2026);
  expect(request.userPeakHour).toBe(22);
  expect(request.topArtists).toEqual([{ name: "Rick Astley", playCount: 12, totalSeconds: 2400 }]);
  expect(request.ownedTrackKeys).toEqual(["owned|artist"]);
});

test("unavailable or empty results never produce a slide", () => {
  expect(isAudioTwinResult({ available: false })).toBe(false);
  expect(isAudioTwinResult({ available: true, sharedArtists: [] })).toBe(false);
  expect(isAudioTwinResult({ available: true, sharedArtists: ["Rick Astley"] })).toBe(true);
});

test("cache identity follows the real artist ranking", () => {
  const artists = [{ name: "Rick Astley", playCount: 12, totalSeconds: 2400 }];
  expect(audioTwinCacheKey(2026, artists)).toBe(audioTwinCacheKey(2026, artists));
  expect(audioTwinCacheKey(2026, artists)).not.toBe(audioTwinCacheKey(2025, artists));
});

test("the gift preview uses the existing stream resolver", () => {
  const track = audioTwinGiftTrack({ trackName: "Gift Song", artistName: "Real Artist", releaseName: "Album" });
  expect(track.url).toContain("/api/stream?");
  expect(track.url).toContain("title=Gift+Song");
  expect(track.url).toContain("artist=Real+Artist");
  expect(formatTwinHour(1)).toBe("01:00");
});
