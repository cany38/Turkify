import { expect, test } from "@playwright/test";

import { mergeProviderWarnings } from "../src/lib/search-warnings";

test("page warnings keep the other provider's earlier warning", () => {
  expect(mergeProviderWarnings(["Spotify failed"], ["YouTube failed"])).toEqual([
    "Spotify failed",
    "YouTube failed",
  ]);
});

test("a fresh warning replaces the same provider's older line", () => {
  expect(mergeProviderWarnings(["Spotify old", "YouTube failed"], ["Spotify new"])).toEqual([
    "Spotify new",
    "YouTube failed",
  ]);
});

test("the same warning is not repeated across pages", () => {
  expect(mergeProviderWarnings(["Spotify failed"], ["Spotify failed"])).toEqual(["Spotify failed"]);
});
