import { expect, test } from "@playwright/test";

import { buildShuffledContext, interleaveSuggestions, refillSuggestion } from "../src/lib/smart-queue";
import type { LocalTrack } from "../src/lib/types";

function makeTrack(id: string): LocalTrack {
  return {
    id,
    title: `Title ${id}`,
    artist: `Artist ${id}`,
    album: `Album ${id}`,
    duration: 200,
    cover: "/covers/demo-01.svg",
    source: "local",
    objectUrl: `/api/media?f=${id}.m4a`,
  };
}

test("smart shuffle shuffles playlist tracks before inserting suggestions", () => {
  const context = ["a", "b", "c", "d", "e", "f"].map(makeTrack);
  const shuffled = buildShuffledContext(context, "a", {}, 1, () => 0, 0);
  const built = interleaveSuggestions(shuffled, [makeTrack("s1"), makeTrack("s2")]);

  expect(shuffled.map((track) => track.id)).toEqual(["a", "c", "d", "e", "f", "b"]);
  expect(built.queue.map((track) => track.id)).toEqual(["a", "c", "s1", "d", "e", "s2", "f", "b"]);
});

test("smart shuffle keeps the shuffled playlist moving when no suggestion is available", () => {
  const context = ["a", "b", "c", "d"].map(makeTrack);
  const shuffled = buildShuffledContext(context, "a", {}, 1, () => 0, 0);
  expect(interleaveSuggestions(shuffled, []).queue.map((track) => track.id))
    .toEqual(shuffled.map((track) => track.id));
});

test("a suggestion already played is not suggested again under another id", () => {
  // The same song re-uploaded by another channel has a different id; the
  // refill memory must match the song, not only the id.
  const queue = ["a", "b", "c"].map(makeTrack);
  const first = refillSuggestion(
    queue,
    new Set<string>(),
    [{ ...makeTrack("s1"), title: "Ayni Sarki", artist: "Sanatci" }],
    [],
    new Set<string>(),
  );
  expect(first?.id).toBe("s1");

  const next = refillSuggestion(
    queue,
    new Set<string>(),
    [{ ...makeTrack("s2"), title: "Ayni Sarki (Radio Edit)", artist: "Sanatci" }],
    [],
    new Set(["s1"]),
  );
  expect(next).toBeUndefined();
});