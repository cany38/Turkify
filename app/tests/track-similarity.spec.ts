import { expect, test } from "@playwright/test";

import {
  MIN_LOCAL_SIMILARITY_SCORE,
  cleanSeedArtistAndTitle,
  extractStyleTokens,
  rankSimilarOwnedTracks,
  sameSong,
  scoreLocalTrackSimilarity,
} from "../src/lib/track-similarity";
import {
  buildSearchRadioQueue,
  contextRepeatTarget,
  effectiveShuffleForContext,
  interleaveSuggestions,
  isListContextKey,
  isSearchRadioContextKey,
  refillSearchRadio,
  smartShuffleNotices,
} from "../src/lib/smart-queue";
import type { LocalTrack, Playlist } from "../src/lib/types";
import type { WrappedMetaCache } from "../src/lib/wrapped-meta";
import { wrappedMetaKey } from "../src/lib/wrapped-meta";

function track(id: string, title: string, artist: string, extra: Partial<LocalTrack> = {}): LocalTrack {
  return {
    id,
    title,
    artist,
    album: "Album",
    duration: 200,
    cover: "/covers/demo-01.svg",
    source: "local",
    objectUrl: `/api/media?f=${id}.m4a`,
    ...extra,
  };
}

function playlist(id: string, trackIds: string[]): Playlist {
  return { id, name: id, trackIds, createdAt: 0 };
}

test("clean seed drops Topic/VEVO/Official/Records channel decoration", () => {
  expect(cleanSeedArtistAndTitle(track("a", "Song", "Artist - Topic")).artist).toBe("Artist");
  expect(cleanSeedArtistAndTitle(track("a", "Song", "ArtistVEVO")).artist).toBe("Artist");
  expect(cleanSeedArtistAndTitle(track("a", "Song", "Artist Official")).artist).toBe("Artist");
  expect(cleanSeedArtistAndTitle(track("a", "Song", "Artist Records")).artist).toBe("Artist");
});

test("a YouTube channel upload names the real artist and clean title", () => {
  const cleaned = cleanSeedArtistAndTitle(
    track("yt", "playboi carti - cathedral (prod. yngcloud) (Reversed intro + slowed)", "JohnnysEgo", { origin: "youtube" }),
  );
  expect(cleaned.artist).toBe("playboi carti");
  expect(cleaned.title).toBe("cathedral (Reversed intro + slowed)");
});

test("style tokens catch slowed, super slowed, reverb and genre decoration", () => {
  const tokens = extractStyleTokens(track("a", "X (SUPER SLOWED + REVERB) PHONK", "A"));
  expect(tokens.has("super slowed")).toBe(true);
  expect(tokens.has("slowed")).toBe(true);
  expect(tokens.has("reverb")).toBe(true);
  expect(tokens.has("phonk")).toBe(true);
});

test("a non-YouTube hyphenated title is not mistaken for a channel upload", () => {
  const cleaned = cleanSeedArtistAndTitle(
    track("local", "Earth, Wind & Fire - September", "Covers"),
  );
  expect(cleaned.artist).toBe("Covers");
  expect(cleaned.title).toBe("Earth, Wind & Fire - September");
});

test("same song recognises another id and a version, but not a different artist", () => {
  const seed = track("a", "Cathedral (Slowed + Reverb)", "Playboi Carti");
  expect(sameSong(seed, track("b", "Cathedral", "playboi carti"))).toBe(true);
  expect(sameSong(seed, track("b", "Cathedral", "Another Artist"))).toBe(false);
});

test("score uses related artists, playlist co-occurrence and Wrapped metadata", () => {
  const seed = track("seed", "Song", "Seed Artist");
  const related = track("r", "Other", "Related Artist");
  const co = track("c", "Third", "Third Artist");
  const meta = track("m", "Fourth", "Fourth Artist");
  const cache: WrappedMetaCache = {
    version: 1,
    entries: {
      [wrappedMetaKey("Seed Artist", "Song")]: {
        meta: { genre: "Phonk", album: "Album X", releaseYear: 2020 },
        fetchedAt: 1,
      },
      [wrappedMetaKey("Fourth Artist", "Fourth")]: {
        meta: { genre: "Phonk", album: "Album X", releaseYear: 2024 },
        fetchedAt: 1,
      },
    },
  };
  expect(scoreLocalTrackSimilarity(seed, related, { relatedArtists: ["Related Artist"] })).toBe(54);
  expect(scoreLocalTrackSimilarity(seed, co, { playlists: [playlist("p", ["seed", "c"])] })).toBe(42);
  expect(scoreLocalTrackSimilarity(seed, meta, { wrappedMetaCache: cache })).toBe(54);
  expect(MIN_LOCAL_SIMILARITY_SCORE).toBe(12);
});

test("video/podcast and same-song candidates are excluded", () => {
  const seed = track("seed", "Song", "Artist");
  expect(scoreLocalTrackSimilarity(seed, track("v", "Other", "Artist", { podcast: true }))).toBe(Number.NEGATIVE_INFINITY);
  expect(scoreLocalTrackSimilarity(seed, track("same", "Song (Slowed)", "Artist"))).toBe(Number.NEGATIVE_INFINITY);
});

test("rank keeps similar owned tracks and avoids consecutive same artists", () => {
  const seed = track("seed", "Seed", "Seed Artist");
  const library = [
    track("a1", "A1", "Same Artist"),
    track("a2", "A2", "Same Artist"),
    track("b1", "B1", "Other Artist"),
    track("b2", "B2", "Other Artist"),
  ];
  const ranked = rankSimilarOwnedTracks(seed, library, { relatedArtists: ["Same Artist", "Other Artist"] });
  expect(ranked.map((entry) => entry.id)).toEqual(["a1", "b1", "a2", "b2"]);
});

test("radio contexts are smart in search and Most Played, not plain list-only", () => {
  expect(isSearchRadioContextKey("search:queen")).toBe(true);
  expect(isSearchRadioContextKey("search:external:youtube-1")).toBe(true);
  expect(isSearchRadioContextKey("featured:track:abc")).toBe(true);
  expect(isListContextKey("liked")).toBe(true);
  expect(isListContextKey("home:liked")).toBe(true);
  expect(isListContextKey("all")).toBe(true);
  expect(effectiveShuffleForContext("smart", "search:queen", true)).toBe("smart");
  expect(effectiveShuffleForContext("smart", "featured:track:abc", true)).toBe("smart");
  expect(smartShuffleNotices("smart", "search:queen", true, "off")).toEqual([]);
  expect(smartShuffleNotices("smart", "liked", false, "one")).toEqual(["repeat-one"]);
});

test("repeat context advances every search-radio seed instead of looping it", () => {
  const queue = [track("a", "A", "A"), track("b", "B", "B")];
  const keys = [
    "search:q",
    "search:link:youtube-dQw4w9WgXcQ",
    "search:recent:youtube-dQw4w9WgXcQ",
  ];
  for (const key of keys) {
    expect(contextRepeatTarget(queue, "a", true, key)?.id).toBe("b");
    expect(contextRepeatTarget(queue, "b", true, key)?.id).toBe("a");
    expect(contextRepeatTarget([queue[0]!], "a", true, key)).toBeUndefined();
  }
});

test("YouTube Link and search-recents seeds keep smart radio enabled while standalone", () => {
  const keys = [
    "search:link:youtube-dQw4w9WgXcQ",
    "search:recent:spotify-recent",
  ];
  for (const key of keys) {
    expect(isSearchRadioContextKey(key)).toBe(true);
    expect(effectiveShuffleForContext("smart", key, true)).toBe("smart");
    expect(smartShuffleNotices("smart", key, true, "off")).toEqual([]);
  }
});

test("smart radio alternates external and similar owned songs after the seed", () => {
  const seed = track("seed", "Seed", "Seed Artist");
  const library = [track("own", "Owned", "Seed Artist")];
  const external = [track("ext1", "External 1", "X"), track("ext2", "External 2", "Y")];
  const built = buildSearchRadioQueue(seed, library, external, "smart", {}, { limit: 4 });
  expect(built.queue.map((entry) => entry.id)).toEqual(["seed", "ext1", "own", "ext2"]);
  expect(built.smartIds).toEqual(["ext1", "ext2"]);
});

test("smart-off radio plays only owned songs then announces a general fallback", () => {
  const seed = track("seed", "シード", "アーティスト");
  const library = [
    track("own", "自分の曲", "アーティスト"),
    track("general", "General", "Unrelated"),
  ];
  const built = buildSearchRadioQueue(seed, library, [track("ext", "External", "X")], "off", {}, {
    limit: 3,
    rand: () => 0,
  });
  expect(built.queue.map((entry) => entry.id)).toEqual(["seed", "own", "general"]);
  expect(built.smartIds).toEqual([]);
  expect(built.usedGeneralFallback).toBe(true);
  expect(built.fallbackStartIndex).toBe(2);
});

test("smart radio uses a tier-2 library song instead of a run of external suggestions", () => {
  const seed = track("seed", "シード", "アーティスト");
  const external = [track("ext1", "External 1", "X"), track("ext2", "External 2", "Y")];
  const built = buildSearchRadioQueue(seed, [track("unrelated", "Other", "Nobody")], external, "smart", {}, { limit: 3 });
  expect(built.queue.map((entry) => entry.id)).toEqual(["seed", "ext1", "unrelated"]);
  expect(built.smartIds).toEqual(["ext1"]);
  expect(built.ownedExhausted).toBe(true);
});

test("owned ids never become radio suggestion badges, even when passed as external", () => {
  const seed = track("seed", "Seed", "Seed Artist");
  const owned = track("owned", "Owned", "Local Artist");
  const external = [owned, track("ext", "External", "X")];
  const built = buildSearchRadioQueue(seed, [owned], external, "smart", {}, { limit: 3 });
  expect(built.queue.map((entry) => entry.id)).toEqual(["seed", "ext", "owned"]);
  expect(built.smartIds).toEqual(["ext"]);
});

test("tier-2 fallback keeps the 1:1 rhythm without reusing recently played songs", () => {
  const now = 1_700_000_000_000;
  const seed = track("seed", "シード", "アーティスト");
  const recent = track("recent", "Recent Local", "Nobody Recent");
  const fresh = track("fresh", "Fresh Local", "Nobody Fresh");
  const external = [
    track("ext1", "External 1", "X", { origin: "spotify" }),
    track("ext2", "External 2", "Y", { origin: "spotify" }),
  ];
  const built = buildSearchRadioQueue(
    seed,
    [recent, fresh],
    external,
    "smart",
    {
      now,
      listeningHistory: {
        [recent.id]: { count: 4, lastPlayed: now - 5 * 60 * 1000 },
      },
    },
    { limit: 4, now },
  );

  expect(built.queue.map((entry) => entry.id)).toEqual(["seed", "ext1", "fresh", "ext2"]);
  expect(built.queue.map((entry) => entry.id)).not.toContain("recent");
  expect(built.smartIds).toEqual(["ext1", "ext2"]);

  // Once the 30-minute window has passed the same song may return.
  const later = buildSearchRadioQueue(
    seed,
    [recent],
    [external[0]!],
    "smart",
    {
      now,
      listeningHistory: {
        [recent.id]: { count: 4, lastPlayed: now - 31 * 60 * 1000 },
      },
    },
    { limit: 3, now },
  );
  expect(later.queue.map((entry) => entry.id)).toEqual(["seed", "ext1", "recent"]);
  expect(later.smartIds).toEqual(["ext1"]);
});

test("a downloaded search-recents seed keeps radio ownership and badge state", () => {
  const seed = track("youtube-recentVid01", "Recent Seed", "Recent Artist", {
    origin: "youtube",
    externalId: "youtube-recentVid01",
    fileName: "recent-seed.m4a",
  });
  const owned = track("owned", "Owned Follow", "Recent Artist");
  const external = track("ext", "External Follow", "Other Artist", { origin: "spotify" });
  const built = buildSearchRadioQueue(seed, [seed, owned], [external], "smart", {}, { limit: 3 });
  expect(built.queue.map((entry) => entry.id)).toEqual([seed.id, "ext", "owned"]);
  expect(built.smartIds).toEqual(["ext"]);
});

test("refill does not treat queue/recent ids as smart suggestions when smartIds is omitted", () => {
  const seed = track("seed", "Seed", "Seed Artist", { origin: "youtube" });
  const owned = track("owned", "Owned", "Owned Artist");
  const nextOwned = track("next-owned", "Next Owned", "Owned Artist");
  const external = track("ext-new", "External New", "External Artist", { origin: "spotify" });
  const current = [seed, owned];
  const refilled = refillSearchRadio(
    current,
    seed,
    [owned, nextOwned],
    [external],
    "smart",
    {},
    {
      limit: 4,
      recentIds: current.map((entry) => entry.id),
    },
  );

  expect(refilled.queue.map((entry) => entry.id)).toEqual(["seed", "owned", "ext-new", "next-owned"]);
  expect(refilled.smartIds).toEqual(["ext-new"]);
  expect(refilled.smartIds).not.toContain("seed");
  expect(refilled.smartIds).not.toContain("owned");
  expect(refilled.smartIds).not.toContain("next-owned");
});

test("external suggestion artists boost owned songs without joining the badge list", () => {
  const seed = track("seed", "Seed", "Seed Artist");
  const owned = track("owned", "Owned", "Local Artist");
  const built = buildSearchRadioQueue(
    seed,
    [owned],
    [track("ext", "External", "Local Artist")],
    "smart",
    { externalArtists: ["Local Artist"] },
    { limit: 3 },
  );
  expect(built.queue.map((entry) => entry.id)).toEqual(["seed", "ext", "owned"]);
  expect(built.smartIds).toEqual(["ext"]);
});

test("refill appends without duplicating the seed and keeps alternating", () => {
  const seed = track("seed", "Seed", "Seed Artist");
  const library = [track("own1", "Owned 1", "Seed Artist"), track("own2", "Owned 2", "Seed Artist")];
  const first = buildSearchRadioQueue(seed, library, [track("ext1", "External 1", "X")], "smart", {}, { limit: 2 });
  // Badge/tail state travels in smartIds; recentIds alone only excludes repeats.
  const refilled = refillSearchRadio(
    first.queue,
    seed,
    library,
    [track("ext2", "External 2", "Y"), track("ext3", "External 3", "Z")],
    "smart",
    {},
    {
      limit: 4,
      smartIds: first.smartIds,
      recentIds: first.smartIds,
    },
  );
  expect(refilled.queue.map((entry) => entry.id)).toEqual(["seed", "ext1", "own1", "ext2"]);
  expect(refilled.smartIds).toContain("ext1");
  expect(refilled.smartIds).toContain("ext2");
});

test("playlist 2+1 rhythm is shared by liked and all contexts", () => {
  const context = ["a", "b", "c", "d"].map((id) => track(id, id.toUpperCase(), "Artist"));
  const built = interleaveSuggestions(context, [track("s1", "S1", "X"), track("s2", "S2", "Y")]);
  expect(built.queue.map((entry) => entry.id)).toEqual(["a", "b", "s1", "c", "d", "s2"]);
});

test("a version suffix is not mistaken for the artist on a YouTube upload", () => {
  const remaster = cleanSeedArtistAndTitle(
    track("yt-remaster", "Yesterday - Remastered 2009", "The Beatles", { origin: "youtube" }),
  );
  expect(remaster.artist).toBe("The Beatles");
  expect(remaster.title).toBe("Yesterday - Remastered 2009");

  const live = cleanSeedArtistAndTitle(
    track("yt-live", "Song - Live", "Channel", { origin: "youtube" }),
  );
  expect(live.artist).toBe("Channel");
  expect(live.title).toBe("Song - Live");

  const real = cleanSeedArtistAndTitle(
    track("yt-real", "playboi carti - cathedral (slowed)", "JohnnysEgo", { origin: "youtube" }),
  );
  expect(real.artist).toBe("playboi carti");
  expect(real.title).toBe("cathedral (slowed)");
});