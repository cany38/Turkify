import { expect, test } from "@playwright/test";

import {
  DEFAULT_AUDIO_FORMAT,
  buildFormatCacheKey,
  buildFormatSearchParams,
  getSpotDlFormat,
  getYtDlpSelector,
  isRequestedAudioFormatUnavailable,
  matchesAudioFormat,
  parseAudioFormat,
} from "../src/lib/audio-format";

test("missing codec defaults to Opus while malformed codecs are rejected", () => {
  expect(DEFAULT_AUDIO_FORMAT).toBe("opus");
  expect(parseAudioFormat(null)).toEqual({ ok: true, value: "opus" });
  expect(parseAudioFormat("")).toEqual({ ok: true, value: "opus" });
  expect(parseAudioFormat("opus")).toEqual({ ok: true, value: "opus" });
  expect(parseAudioFormat("mp3")).toEqual({ ok: false, value: null });
});

test("only a strict Opus selector miss becomes an AAC confirmation", () => {
  const output = "ERROR: [youtube] abc: Requested format is not available";
  expect(isRequestedAudioFormatUnavailable("opus", output)).toBe(true);
  expect(isRequestedAudioFormatUnavailable("aac", output)).toBe(false);
  expect(isRequestedAudioFormatUnavailable("opus", "ERROR: Sign in to confirm your age")).toBe(false);
});

test("codec selectors request strict native AAC and Opus", () => {
  expect(getYtDlpSelector("aac")).toBe("bestaudio[ext=m4a]");
  expect(getYtDlpSelector("opus")).toBe("bestaudio[acodec=opus]");
  expect(getSpotDlFormat("aac")).toBe("m4a");
  expect(getSpotDlFormat("opus")).toBe("opus");
});

test("downloaded codec validation rejects a codec that only matches the label", () => {
  expect(matchesAudioFormat("aac", "aac", ".m4a")).toBe(true);
  expect(matchesAudioFormat("aac", "mp4a.40.2", ".m4a")).toBe(true);
  expect(matchesAudioFormat("opus", "opus", ".webm")).toBe(true);
  expect(matchesAudioFormat("opus", "aac", ".m4a")).toBe(false);
  expect(matchesAudioFormat("aac", "opus", ".webm")).toBe(false);
});

test("AAC and Opus probes use separate request and cache keys", () => {
  const youtube = {
    id: "youtube-abc123",
    source: "youtube" as const,
    videoId: "abc123",
  };
  expect(buildFormatSearchParams("aac", youtube)).toBe("v=abc123&format=aac");
  expect(buildFormatSearchParams("opus", youtube)).toBe("v=abc123&format=opus");
  expect(buildFormatCacheKey("aac", youtube)).not.toBe(
    buildFormatCacheKey("opus", youtube),
  );

  const spotify = {
    id: "spotify-track",
    source: "spotify" as const,
    title: "A Song",
    artist: "An Artist",
    externalUrl: "https://open.spotify.com/track/abc123XYZ9",
  };
  expect(buildFormatSearchParams("opus", spotify)).toBe(
    "q=A+Song+An+Artist&title=A+Song&artist=An+Artist&format=opus",
  );
});
