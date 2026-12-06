import { expect, test } from "@playwright/test";

import { mergeLibraryStates } from "../src/lib/transfer";

test("merge keeps legitimate track ids longer than 200 characters", () => {
  const longId = `disk-${"a".repeat(220)}`;
  const merged = mergeLibraryStates({ likedIds: [longId] }, { likedIds: [] }, null, new Set());
  expect(merged.likedIds).toEqual([longId]);
});

test("merge applies the id mapping before validating id length", () => {
  const longId = `disk-${"a".repeat(600)}`;
  const merged = mergeLibraryStates(
    { likedIds: [longId] },
    { likedIds: [] },
    { [longId]: "download-short" },
    new Set(),
  );
  expect(merged.likedIds).toEqual(["download-short"]);
});

test("merge drops unmapped ids beyond the library-store cap", () => {
  const tooLong = `disk-${"a".repeat(600)}`;
  const merged = mergeLibraryStates({ likedIds: [tooLong] }, { likedIds: [] }, null, new Set());
  expect(merged.likedIds).toEqual([]);
});

test("a stale hide is judged after mapping to the source-owned id", () => {
  const merged = mergeLibraryStates(
    { removedTrackIds: ["download-old", "download-mine"] },
    { removedTrackIds: [] },
    { "download-old": "download-new" },
    new Set(["new"]),
  );
  // The source owns the mapped id and no longer hides it, so the local hide
  // must not come back under the new id.
  expect(merged.removedTrackIds).toEqual(["download-mine"]);
});