import { test, expect } from "@playwright/test";
import {
  knownFormatKeys,
  mergeFormatInfo,
  shouldProbeFormatKey,
  type FormatInfo,
} from "../src/lib/format-info-cache";

const key = "opus:youtube-VHXsXcqwOCk";
const codecOnly: FormatInfo = { codec: "opus", bitrate: null, ext: "webm", sampleRate: 48000 };
const measured: FormatInfo = { codec: "opus", bitrate: 138, ext: "webm", sampleRate: 48000 };

test("a pasted YouTube link retries a codec-only cached result and keeps the measured bitrate", () => {
  const previous = { [key]: codecOnly };

  expect(knownFormatKeys(previous)).not.toContain(key);
  expect(shouldProbeFormatKey(key, new Set(), codecOnly)).toBe(true);

  const answered = mergeFormatInfo(previous, key, measured);
  expect(answered[key]).toEqual(measured);
  expect(shouldProbeFormatKey(key, new Set([key]), measured)).toBe(false);
});

test("a failed refresh does not erase a measured bitrate", () => {
  const previous = { [key]: measured };
  expect(mergeFormatInfo(previous, key, null)).toBe(previous);
});
