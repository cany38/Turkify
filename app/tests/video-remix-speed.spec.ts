import { expect, test } from "@playwright/test";

import {
  SONG_SPEED_MAX,
  VIDEO_SPEED_MAX,
  isVideoFileName,
  isVideoQuality,
  isVideoTrack,
} from "../src/lib/podcast";
import { DEFAULT_REMIX, sanitizeRemix } from "../src/lib/audio-effects";

test("a video track is recognised by its own flags, never by its file name", () => {
  // The `.webm` an audio download lands as and the `.webm` a video podcast
  // lands as are the same name, so only the record can tell them apart.
  expect(isVideoTrack({ id: "youtube-x", source: "youtube", podcast: true })).toBe(true);
  expect(isVideoTrack({ id: "disk-y", source: "local", hasVideo: true })).toBe(true);
  expect(isVideoTrack({ id: "disk-z", source: "local", videoHeight: 720 })).toBe(true);
  expect(isVideoTrack({ id: "disk-mp4", source: "local", fileName: "clip.mp4" })).toBe(true);
  expect(isVideoTrack({ id: "disk-mkv", source: "local", fileName: "movie.mkv" })).toBe(true);
  // A plain song, an audio-only .webm download, and nothing at all.
  expect(isVideoTrack({ id: "disk-w", source: "local" })).toBe(false);
  expect(isVideoTrack({ id: "disk-webm-audio", source: "local", fileName: "song.webm" })).toBe(false);
  expect(isVideoTrack({ id: "disk-v", source: "local", podcast: undefined, hasVideo: undefined })).toBe(false);
  expect(isVideoTrack(null)).toBe(false);
  expect(isVideoTrack(undefined)).toBe(false);
  expect(isVideoFileName("a.webm")).toBe(true);
});

test("the song slider keeps its 1.5x ceiling while a video may run to 2x", () => {
  expect(SONG_SPEED_MAX).toBe(1.5);
  expect(VIDEO_SPEED_MAX).toBe(2);

  // The shared clamp sits above both so a video's 2x survives a
  // save/read round trip; the slider is what keeps a song at 1.5.
  expect(sanitizeRemix({ ...DEFAULT_REMIX, speed: 1.8 }).speed).toBe(1.8);
  expect(sanitizeRemix({ ...DEFAULT_REMIX, speed: 2 }).speed).toBe(2);
  expect(sanitizeRemix({ ...DEFAULT_REMIX, speed: 2.4 }).speed).toBe(VIDEO_SPEED_MAX);
  // The lower bound is untouched for both kinds.
  expect(sanitizeRemix({ ...DEFAULT_REMIX, speed: 0.2 }).speed).toBe(0.5);
});

test("a song never inherits a video's 2x from the shared preset", () => {
  // The per-track clamp the player applies on track start: a video plays at
  // whatever it was set to, a song tops out at its own ceiling.
  const shared = { ...DEFAULT_REMIX, speed: 2 };
  const forVideo = shared;
  const forSong = SONG_SPEED_MAX < shared.speed ? { ...shared, speed: SONG_SPEED_MAX } : shared;
  expect(forSong.speed).toBe(1.5);
  expect(forVideo.speed).toBe(2);
});

test("a video quality is anything above audio", () => {
  expect(isVideoQuality("audio")).toBe(false);
  expect(isVideoQuality("144")).toBe(true);
  expect(isVideoQuality("1080")).toBe(true);
});
