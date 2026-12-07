import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

import {
  SONG_SPEED_MAX,
  VIDEO_SPEED_MAX,
  capSongPlaybackSpeed,
  isVideoFileName,
  isVideoQuality,
  isVideoTrack,
} from "../src/lib/podcast";
import { DEFAULT_REMIX, sanitizeRemix } from "../src/lib/audio-effects";
import { timeStretchPreservePitch } from "../src/lib/remix-export";

/** Uygulamadan yukari yuruyup kardes platformlari barindiran calisma alani kokunu bulur. */
function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 8; i++) {
    if (
      fs.existsSync(path.join(dir, "turkify android")) ||
      fs.existsSync(path.join(dir, "Turkify windows"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`workspace root not found above ${start}`);
}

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
  const forVideo = capSongPlaybackSpeed(shared, { podcast: true });
  const forSong = capSongPlaybackSpeed(shared, { source: "local" });
  expect(forSong.speed).toBe(1.5);
  expect(forVideo.speed).toBe(2);
});

test("a video quality is anything above audio", () => {
  expect(isVideoQuality("audio")).toBe(false);
  expect(isVideoQuality("144")).toBe(true);
  expect(isVideoQuality("1080")).toBe(true);
});

test("all 5 platform players preserve pitch dynamically for video tracks and disable AAC fallback on video downloads", () => {
  const repoRoot = findRepoRoot(process.cwd());
  const platforms = [
    path.join(repoRoot, "Turkify windows", "app"),
    path.join(repoRoot, "turkify android", "app"),
    path.join(repoRoot, "turkify ios", "app"),
    path.join(repoRoot, "turkify linux", "app"),
    path.join(repoRoot, "turkify mac", "app"),
  ];

  for (const appDir of platforms) {
    const playerSource = fs.readFileSync(path.join(appDir, "src", "hooks", "use-audio-player.ts"), "utf8");
    expect(playerSource).not.toContain("target.preservesPitch = false;");
    expect(playerSource).toContain("target.preservesPitch = preservePitch;");
    expect(playerSource).toContain("ensureAudioGraph(isVideoTrack(track))");

    const dlPath = path.join(appDir, "src", "hooks", "use-download.ts");
    const dlSource = fs.readFileSync(dlPath, "utf8");
    expect(dlSource).toContain('const allowAacFallback = !videoMode && requestedFormat === "opus";');
  }
});

test("video speed export keeps the pitch while changing the duration", () => {
  const sampleRate = 44100;
  const input = new Float32Array(sampleRate);
  for (let i = 0; i < input.length; i += 1) {
    input[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }
  for (const speed of [0.8, 1.25, 1.5, 2]) {
    const output = timeStretchPreservePitch(input, speed);
    expect(output.length).toBe(Math.ceil(input.length / speed));
    let risingCrossings = 0;
    for (let i = 1; i < output.length; i += 1) {
      if (output[i - 1] < 0 && output[i] >= 0) risingCrossings += 1;
    }
    const heardHz = risingCrossings / (output.length / sampleRate);
    expect(heardHz).toBeGreaterThan(425);
    expect(heardHz).toBeLessThan(455);
  }
});

test("remix export passes the video pitch flag and leaves speed-only audio off the effect path", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "src", "lib", "remix-export.ts"), "utf8");
  expect(source).toContain("preservePitch = false");
  expect(source).toContain("timeStretchPreservePitch(decoded.getChannelData(ch), config.speed)");
  expect(source).toContain("needsAudioGraph(config, storedEq ?? DEFAULT_EQ)");

  const hook = fs.readFileSync(path.join(process.cwd(), "src", "hooks", "use-remix-export.ts"), "utf8");
  expect(hook).toContain("renderRemix(audioData, settings, isVideoTrack(track))");
});

test("audio-only .webm stays audio while real video containers stay video", () => {
  const audioWebm = { id: "disk-audio-webm", source: "local", fileName: "song.webm" };
  expect(isVideoTrack(audioWebm)).toBe(false);
  expect(isVideoTrack({ ...audioWebm, hasVideo: false })).toBe(false);
  expect(isVideoTrack({ ...audioWebm, podcast: false })).toBe(false);

  // A real video .webm is recognised by its metadata, not by the ambiguous
  // container alone.
  expect(isVideoTrack({ id: "disk-video-webm", source: "local", fileName: "movie.webm", hasVideo: true })).toBe(true);
  expect(isVideoTrack({ id: "disk-video-webm-meta", source: "local", fileName: "movie.webm", videoHeight: 720 })).toBe(true);
  expect(isVideoTrack({ id: "disk-mp4", source: "local", fileName: "movie.mp4" })).toBe(true);
  expect(isVideoTrack({ id: "disk-mkv", source: "local", fileName: "movie.mkv" })).toBe(true);
  expect(isVideoTrack({ id: "disk-mov", source: "local", fileName: "movie.mov" })).toBe(true);

  // Explicit audio-only metadata wins even over a video-only container.
  expect(isVideoTrack({ id: "disk-audio-mp4", source: "local", fileName: "sound.mp4", hasVideo: false })).toBe(false);
  expect(isVideoTrack({ id: "catalog-mp4", source: "library", fileName: "sound.mp4" })).toBe(false);
});
