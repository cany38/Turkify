import { expect, test } from "@playwright/test";

import { nativePlaybackChanged, type NativePlaybackSnapshot } from "../src/lib/native-playback-report";

const playing: NativePlaybackSnapshot = {
  playing: true,
  title: "Alpha",
  artist: "Alpha Artist",
  cover: "alpha.jpg",
  coverUrl: null,
  position: 30,
  duration: 200,
  playbackRate: 1,
  liked: false,
};
const sent = { snapshot: playing, at: 10_000 };

test("the first report always goes out", () => {
  expect(nativePlaybackChanged(null, playing, 10_000)).toBe(true);
  expect(nativePlaybackChanged(null, null, 10_000)).toBe(false);
});

test("a song simply playing on is no change", () => {
  expect(nativePlaybackChanged(sent, { ...playing, position: 40 }, 20_000)).toBe(false);
  expect(nativePlaybackChanged(sent, { ...playing, position: 41.5 }, 20_000)).toBe(false);
});

test("the clock follows the speed it was told", () => {
  const fast = { snapshot: { ...playing, playbackRate: 1.5 }, at: 10_000 };
  expect(nativePlaybackChanged(fast, { ...playing, playbackRate: 1.5, position: 45 }, 20_000)).toBe(false);
  expect(nativePlaybackChanged(fast, { ...playing, playbackRate: 1.5, position: 40 }, 20_000)).toBe(true);
});

test("a seek, a stall or a restart is sent", () => {
  expect(nativePlaybackChanged(sent, { ...playing, position: 120 }, 20_000)).toBe(true);
  expect(nativePlaybackChanged(sent, { ...playing, position: 30 }, 20_000)).toBe(true);
  expect(nativePlaybackChanged(sent, { ...playing, position: 0 }, 12_000)).toBe(true);
});

test("a paused card's clock stands still", () => {
  const paused = { snapshot: { ...playing, playing: false }, at: 10_000 };
  expect(nativePlaybackChanged(paused, { ...playing, playing: false }, 60_000)).toBe(false);
  expect(nativePlaybackChanged(paused, { ...playing, playing: false, position: 90 }, 60_000)).toBe(true);
});

test("a new song, play/pause, like, cover or speed is sent", () => {
  const at = 10_500;
  expect(nativePlaybackChanged(sent, { ...playing, title: "Bravo" }, at)).toBe(true);
  expect(nativePlaybackChanged(sent, { ...playing, artist: "Other" }, at)).toBe(true);
  expect(nativePlaybackChanged(sent, { ...playing, playing: false }, at)).toBe(true);
  expect(nativePlaybackChanged(sent, { ...playing, liked: true }, at)).toBe(true);
  expect(nativePlaybackChanged(sent, { ...playing, cover: null, coverUrl: "https://i.example/a.jpg" }, at)).toBe(true);
  expect(nativePlaybackChanged(sent, { ...playing, playbackRate: 1.25 }, at)).toBe(true);
  expect(nativePlaybackChanged(sent, { ...playing, duration: 0 }, at)).toBe(true);
  // Metadata settling by a fraction of a second is not a new song.
  expect(nativePlaybackChanged(sent, { ...playing, duration: 200.4 }, at)).toBe(false);
});
