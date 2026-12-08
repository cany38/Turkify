import { expect, test } from "@playwright/test";

import {
  buildStandaloneContext,
  buildShuffledContext,
  canAppendSmartSuggestion,
  contextRepeatTarget,
  effectiveShuffleForContext,
  interleaveSuggestions,
  isListContextKey,
  libraryIdAliases,
  onlyExternalSmartIds,
} from "../src/lib/smart-queue";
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

test("smart mode keeps the two normal plus one suggestion rhythm", () => {
  const context = [makeTrack("a"), makeTrack("b"), makeTrack("c"), makeTrack("d")];
  const built = interleaveSuggestions(context, [makeTrack("s1"), makeTrack("s2")]);
  expect(built.queue.map((track) => track.id)).toEqual(["a", "b", "s1", "c", "d", "s2"]);
  expect(built.smartIds).toEqual(["s1", "s2"]);
});

test("smart mode shuffles playlist tracks before inserting suggestions", () => {
  const context = [
    makeTrack("a"),
    makeTrack("b"),
    makeTrack("c"),
    makeTrack("d"),
    makeTrack("e"),
    makeTrack("f"),
  ];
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

test("overflow suggestions do not break the rhythm", () => {
  const built = interleaveSuggestions(
    [makeTrack("a"), makeTrack("b")],
    [makeTrack("s1"), makeTrack("s2")],
  );
  expect(built.queue.map((track) => track.id)).toEqual(["a", "b", "s1"]);
});

test("standalone playback stays selected-first and repeat keeps the current song", () => {
  const selected = makeTrack("selected");
  const other = makeTrack("other");
  expect(buildStandaloneContext(selected, [other, selected, other]).map((track) => track.id))
    .toEqual(["selected", "other"]);
  expect(contextRepeatTarget([selected], selected.id, true)?.id).toBe("selected");
  expect(contextRepeatTarget([selected, other], selected.id, false)?.id).toBe("other");
});

test("smart shuffle covers playlists, Liked, All Songs and Search radio", () => {
  expect(isListContextKey("playlist:abc")).toBe(true);
  expect(isListContextKey("liked")).toBe(true);
  expect(isListContextKey("all")).toBe(true);
  expect(isListContextKey("home:liked")).toBe(true);
  expect(isListContextKey("local")).toBe(false);
  expect(isListContextKey("featured")).toBe(false);
  expect(isListContextKey("search:queen")).toBe(false);
  expect(isListContextKey("search:external:spotify-abc")).toBe(false);
  expect(isListContextKey("stream:spotify-abc")).toBe(false);
  expect(isListContextKey("fallback")).toBe(false);
  expect(isListContextKey("default")).toBe(false);

  expect(effectiveShuffleForContext("smart", "playlist:abc", false)).toBe("smart");
  expect(effectiveShuffleForContext("smart", "liked", false)).toBe("smart");
  expect(effectiveShuffleForContext("smart", "search:queen", true)).toBe("smart");
  expect(effectiveShuffleForContext("smart", "search:queen", false)).toBe("smart");
  expect(effectiveShuffleForContext("smart", "fallback", false)).toBe("on");
  expect(effectiveShuffleForContext("on", "search:queen", true)).toBe("on");
  expect(effectiveShuffleForContext("off", "playlist:abc", false)).toBe("off");
});

test("smart refill waits for two consecutive normal songs", () => {
  const suggestion = makeTrack("suggestion");
  expect(canAppendSmartSuggestion([makeTrack("a"), makeTrack("b")], new Set())).toBe(true);
  expect(canAppendSmartSuggestion(
    [makeTrack("a"), makeTrack("b"), suggestion, makeTrack("c")],
    new Set([suggestion.id]),
  )).toBe(false);
});

test("libraryIdAliases covers a track's id and its external id", () => {
  const owned = { ...makeTrack("disk-song.m4a"), externalId: "youtube-owned123" };
  const plain = makeTrack("disk-plain.m4a");
  const ids = libraryIdAliases([owned, plain]);
  expect(ids.has("disk-song.m4a")).toBe(true);
  expect(ids.has("youtube-owned123")).toBe(true);
  expect(ids.has("disk-plain.m4a")).toBe(true);
  expect(ids.has("youtube-missing")).toBe(false);
});

test("onlyExternalSmartIds keeps suggestions that are outside the library", () => {
  const owned = { ...makeTrack("disk-owned.m4a"), externalId: "spotify-owned" };
  const filtered = onlyExternalSmartIds(
    ["youtube-ext1", "disk-owned.m4a", "spotify-owned", "spotify-ext2"],
    [owned],
  );
  expect(filtered).toEqual(["youtube-ext1", "spotify-ext2"]);
  // An empty library filters nothing: every id is "external" by definition.
  expect(onlyExternalSmartIds(["a", "b"], [])).toEqual(["a", "b"]);
});