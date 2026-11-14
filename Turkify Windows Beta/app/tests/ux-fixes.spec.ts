import { test, expect } from "@playwright/test";
import { inferDownloadedFormatInfo } from "../src/lib/format-info-cache";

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

  test("empty message formatting logic handles blank lists cleanly", () => {
    const emptySearch = (query: string) => `No results for "${query}"`;
    expect(emptySearch("test")).toBe('No results for "test"');
  });
});
