import { expect, test } from "@playwright/test";

import {
  DEFAULT_AUDIO_FORMAT,
  getSpotDlFormat,
  getYtDlpSelector,
  matchesAudioFormat,
  parseAudioFormat,
} from "../src/lib/audio-format";

test("missing codec defaults to AAC while malformed codecs are rejected", () => {
  expect(DEFAULT_AUDIO_FORMAT).toBe("aac");
  expect(parseAudioFormat(null)).toEqual({ ok: true, value: "aac" });
  expect(parseAudioFormat("")).toEqual({ ok: true, value: "aac" });
  expect(parseAudioFormat("opus")).toEqual({ ok: true, value: "opus" });
  expect(parseAudioFormat("mp3")).toEqual({ ok: false, value: null });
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
