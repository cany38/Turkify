import { test, expect } from "@playwright/test";
import { parseProbeFormatLine } from "../src/lib/format-probe";

test("uses tbr when yt-dlp reports abr as NA", () => {
  expect(parseProbeFormatLine("opus|NA|138.094|webm|48000|NA|NA|199")).toEqual({
    codec: "opus",
    bitrate: 138,
    ext: "webm",
    sampleRate: 48000,
  });
});

test("uses filesize and duration when abr and tbr are NA", () => {
  expect(parseProbeFormatLine("opus|NA|NA|webm|48000|3440641|3440629|199")).toEqual({
    codec: "opus",
    bitrate: 138,
    ext: "webm",
    sampleRate: 48000,
  });
});

test("keeps bitrate unknown and codec invalid results out of persistent storage", () => {
  expect(parseProbeFormatLine("opus|NA|NA|webm|48000|NA|NA|NA")?.bitrate).toBeNull();
  expect(parseProbeFormatLine("NA|NA|NA|webm|48000|3440641|3440629|199")).toBeNull();
});
