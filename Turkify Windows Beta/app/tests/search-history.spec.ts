import { expect, test } from "@playwright/test";

import {
  addSearchHistoryEntry,
  buildSearchSuggestionItems,
  parseSearchHistory,
  removeSearchHistoryEntry,
} from "../src/lib/search-history";

test("stored search history is no longer truncated to the ten visible suggestions", () => {
  const stored = Array.from({ length: 12 }, (_, index) => `search ${index + 1}`);

  expect(parseSearchHistory(JSON.stringify(stored), "en")).toEqual(stored);
  expect(buildSearchSuggestionItems(stored, [], [], "", "en")).toHaveLength(10);
});

test("repeating a search moves one case-insensitive entry to the front", () => {
  const result = addSearchHistoryEntry(
    ["older", "Shape of You", "oldest"],
    ["shape of you"],
    "shape OF you",
    "en",
  );

  expect(result).toEqual({
    history: ["shape OF you", "older", "oldest"],
    dismissed: [],
  });
});

test("typed suggestions put matching history first, remove duplicates, and show at most ten", () => {
  const items = buildSearchSuggestionItems(
    ["Shape of You", "Shivers", "Yesterday"],
    ["shape OF you", "Shallow", "Shake It Off", "She", "Shine", "Shout", "Show Me", "Shadow", "Sugar", "Superstar"],
    [],
    "sh",
    "en",
  );

  expect(items).toEqual([
    { value: "Shape of You", fromHistory: true },
    { value: "Shivers", fromHistory: true },
    { value: "Shallow", fromHistory: false },
    { value: "Shake It Off", fromHistory: false },
    { value: "She", fromHistory: false },
    { value: "Shine", fromHistory: false },
    { value: "Shout", fromHistory: false },
    { value: "Show Me", fromHistory: false },
    { value: "Shadow", fromHistory: false },
    { value: "Sugar", fromHistory: false },
  ]);
});

test("keeps typo-corrected provider suggestions from Google Suggest", () => {
  expect(buildSearchSuggestionItems(
    [],
    ["trakel", "trakela", "trakella"],
    [],
    "Trakella",
    "tr",
  )).toEqual([
    { value: "trakel", fromHistory: false },
    { value: "trakela", fromHistory: false },
    { value: "trakella", fromHistory: false },
  ]);
});

test("folds Turkish characters and ranks prefix history before substrings", () => {
  expect(buildSearchSuggestionItems(
    ["En İyi Şarkı", "Şarkılarım", "Güneş"],
    ["şarkı"],
    [],
    "sarki",
    "tr",
  )).toEqual([
    { value: "Şarkılarım", fromHistory: true },
    { value: "En İyi Şarkı", fromHistory: true },
    { value: "şarkı", fromHistory: false },
  ]);
});

test("matches mid-string history terms after prefix matches", () => {
  expect(buildSearchSuggestionItems(
    ["Sezen Aksu", "Aksu Live", "Tarkan"],
    [],
    [],
    "aksu",
    "tr",
  )).toEqual([
    { value: "Aksu Live", fromHistory: true },
    { value: "Sezen Aksu", fromHistory: true },
  ]);
});

test("removing a history suggestion also hides the same provider suggestion until searched again", () => {
  const removed = removeSearchHistoryEntry(
    ["Shape of You", "Shivers"],
    [],
    "Shape of You",
    "en",
  );

  expect(removed).toEqual({
    history: ["Shivers"],
    dismissed: ["Shape of You"],
  });
  expect(buildSearchSuggestionItems(
    removed.history,
    ["Shape of You", "Shallow"],
    removed.dismissed,
    "sh",
    "en",
  )).toEqual([
    { value: "Shivers", fromHistory: true },
    { value: "Shallow", fromHistory: false },
  ]);
});
