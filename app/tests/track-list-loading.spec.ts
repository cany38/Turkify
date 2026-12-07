import { readFileSync } from "node:fs";

import { expect, test } from "@playwright/test";

const source = readFileSync("src/components/track-list.tsx", "utf8");

test("TrackList exposes the loading prop and a busy skeleton", () => {
  expect(source).toMatch(/isLoading\?: boolean/);
  expect(source).toContain("isLoading = false");
  expect(source).toContain('aria-busy="true"');
  expect(source).toContain("animate-pulse");
  // The skeleton replaces, rather than accompanies, the empty state.
  expect(source.indexOf("if (isLoading)")).toBeLessThan(
    source.indexOf("if (tracks.length === 0)"),
  );
});