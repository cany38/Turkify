import { test, expect } from "@playwright/test";
import { inferDownloadedFormatInfo } from "../src/lib/format-info-cache";
import { MESSAGES } from "../src/lib/i18n";

test.describe("UX and Frontend fixes verification", () => {
  test("inferDownloadedFormatInfo resolves opus and aac correctly", () => {
    const opus = inferDownloadedFormatInfo("song.opus", 3000000, 200);
    expect(opus).not.toBeNull();
    expect(opus?.codec).toBe("opus");
    expect(opus?.ext).toBe("opus");

    const m4a = inferDownloadedFormatInfo("song.m4a", 4000000, 200);
    expect(m4a).not.toBeNull();
    expect(m4a?.codec).toBe("aac");
    expect(m4a?.ext).toBe("m4a");
  });

  test("the search empty message comes from the real i18n table", () => {
    // This test used to build its own string and compare it to itself, so it
    // passed whatever the app did. Call the message the UI actually shows.
    expect(MESSAGES.en.search.noResults({ query: "test" })).toBe(
      "No results for “test”. Try another song or artist.",
    );
    expect(MESSAGES.tr.search.noResults({ query: "test" })).toContain("test");
  });
});
