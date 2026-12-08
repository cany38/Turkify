import { expect, test } from "@playwright/test";

import {
  buildStandaloneContext,
  canAppendSmartSuggestion,
  contextRepeatTarget,
  effectiveShuffleForContext,
  excludeLibrarySongs,
  findRhythmSlot,
  interleaveSuggestions,
  isListContextKey,
  mergeSimilarPools,
  poolForContext,
  refillSuggestion,
  upcomingOtherArtists,
  withoutSuggestions,
  smartShuffleNotices,
  songIdentity,
  songTitleKeys,
  takeFreshSimilar,
} from "../src/lib/smart-queue";
import {
  fetchSimilarTracks,
  normalizeSimilarKey,
  spotifyStreamUrl,
  isStreamedSessionTrack,
  streamedTrackToExternal,
  toStreamedTrack,
} from "../src/lib/spotify-similar";
import type { LocalTrack, SpotifyTrack } from "../src/lib/types";

function makeTrack(id: string, title = `Title ${id}`, artist = `Artist ${id}`): LocalTrack {
  return {
    id,
    title,
    artist,
    album: `Album ${id}`,
    duration: 200,
    cover: "/covers/demo-01.svg",
    source: "local",
    objectUrl: `/api/media?f=${id}.mp3`,
  };
}

function makeSpotify(id: string): SpotifyTrack {
  return {
    id: `spotify-${id}`,
    title: `Song ${id}`,
    artist: "Radiohead",
    album: `Album ${id}`,
    duration: 240,
    cover: "https://example.com/cover.jpg",
    source: "spotify",
    externalUrl: `https://open.spotify.com/track/${id}`,
    previewUrl: null,
  };
}

test("similar keys ignore case and extra whitespace", () => {
  expect(normalizeSimilarKey("  Radiohead ")).toBe("radiohead");
  expect(normalizeSimilarKey("Massive  Attack")).toBe("massive attack");
});

test("fresh similar skips queued ids and inner duplicates", () => {
  const similar = [makeTrack("a"), makeTrack("b"), makeTrack("b"), makeTrack("c")];
  const picked = takeFreshSimilar(similar, new Set(["a"]), 5);
  expect(picked.map((t) => t.id)).toEqual(["b", "c"]);
});

test("fresh similar respects the count cap", () => {
  const similar = [makeTrack("a"), makeTrack("b"), makeTrack("c")];
  expect(takeFreshSimilar(similar, new Set(), 2).map((t) => t.id)).toEqual(["a", "b"]);
  expect(takeFreshSimilar(similar, new Set(), 0)).toEqual([]);
});

test("streamed track keeps the catalog id and resolves through the stream endpoint", () => {
  const track = toStreamedTrack(makeSpotify("abc"), "aac");
  expect(track.id).toBe("spotify-abc");
  expect(track.source).toBe("local");
  expect(track.origin).toBe("spotify");
  expect(track.objectUrl ?? "").toContain("/api/stream?");
  expect(track.objectUrl ?? "").toContain("format=aac");
});

test("stream url carries title, artist and duration for matching", () => {
  const url = spotifyStreamUrl(makeSpotify("abc"), "opus");
  expect(url).toContain("title=");
  expect(url).toContain("artist=");
  expect(url).toContain("duration=240");
  expect(url).toContain("format=opus");
});

test("smart mode keeps a two normal plus one suggestion rhythm", () => {
  const context = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3"), makeTrack("t4")];
  const { queue, smartIds } = interleaveSuggestions(context, [makeTrack("s1"), makeTrack("s2")]);
  expect(queue.map((t) => t.id)).toEqual(["t1", "t2", "s1", "t3", "t4", "s2"]);
  expect(smartIds).toEqual(["s1", "s2"]);
});

test("overflow suggestions drop instead of playing back-to-back", () => {
  const context = [makeTrack("t1"), makeTrack("t2")];
  const { queue, smartIds } = interleaveSuggestions(
    context,
    [makeTrack("s1"), makeTrack("s2"), makeTrack("s3")],
  );
  expect(queue.map((t) => t.id)).toEqual(["t1", "t2", "s1"]);
  expect(smartIds).toEqual(["s1"]);
});

test("song identity ignores case and extra whitespace", () => {
  expect(songIdentity(" Creep ", "RADIOHEAD")).toBe(songIdentity("creep", "Radiohead"));
});

test("owned songs never become suggestions, even under a catalog id", () => {
  const library = [makeTrack("disk-1", "Creep", "Radiohead")];
  const similar = [
    makeTrack("spotify-aaa", "Creep", "Radiohead"),
    makeTrack("spotify-bbb", "No Surprises", "Radiohead"),
  ];
  const kept = excludeLibrarySongs(similar, library);
  expect(kept.map((t) => t.id)).toEqual(["spotify-bbb"]);
});

test("only non-downloaded streams hide the downloaded tick", () => {
  expect(isStreamedSessionTrack(toStreamedTrack(makeSpotify("abc"), "aac"))).toBe(true);
  expect(isStreamedSessionTrack(makeTrack("disk-1"))).toBe(false);
  expect(isStreamedSessionTrack({
    id: "lib-1",
    title: "Bundled",
    artist: "House",
    album: "House",
    duration: 180,
    cover: "/covers/demo-01.svg",
    source: "library",
    url: "/audio/bundled.mp3",
  })).toBe(false);
  expect(isStreamedSessionTrack(null)).toBe(false);
  expect(isStreamedSessionTrack(undefined)).toBe(false);
});

test("rhythm slots need two normal predecessors and a free seat", () => {
  const t = (id: string) => makeTrack(id);
  expect(findRhythmSlot([t("a"), t("b"), t("c")], new Set(), 1)).toBe(2);
  // Occupied seats are skipped, the tail still works.
  expect(findRhythmSlot(
    [t("a"), t("b"), t("c"), t("d"), t("e")],
    new Set(["c"]),
    1,
  )).toBe(5);
  // No two normals in a row anywhere: no slot.
  expect(findRhythmSlot([t("a"), t("b")], new Set(["a", "b"]), 0)).toBe(-1);
  expect(findRhythmSlot([t("a")], new Set(), 0)).toBe(-1);
});

test("standalone playback keeps the selected song first and appends each library song once", () => {
  const selected = makeTrack("selected");
  const queue = buildStandaloneContext(selected, [
    makeTrack("a"),
    makeTrack("selected"),
    makeTrack("b"),
    makeTrack("a"),
  ]);

  expect(queue.map((track) => track.id)).toEqual(["selected", "a", "b"]);
});

test("standalone context repeat replays the current song instead of changing it", () => {
  const current = makeTrack("selected");
  const other = makeTrack("other");

  expect(contextRepeatTarget([current], current.id, true)?.id).toBe("selected");
  expect(contextRepeatTarget([current, other], current.id, false)?.id).toBe("other");
  // A list of one song wraps onto that song under repeat-all.
  expect(contextRepeatTarget([current], current.id, false)?.id).toBe("selected");
});

test("a streamed smart suggestion retains enough Spotify data to be downloaded", () => {
  const streamed = toStreamedTrack(makeSpotify("abc"), "aac");
  const external = streamedTrackToExternal(streamed);

  expect(external).toEqual({
    id: "spotify-abc",
    title: "Song abc",
    artist: "Radiohead",
    album: "Album abc",
    duration: 240,
    cover: "https://example.com/cover.jpg",
    source: "spotify",
    externalUrl: "https://open.spotify.com/track/abc",
    previewUrl: null,
  });
});

test("a streamed Instagram reel keeps its shortcode and link for download", () => {
  // The downloader names an Instagram row `instagram-<shortcode>`; the
  // external copy must rebuild the canonical page from that id.
  const streamed: LocalTrack = {
    id: "instagram-ABCDE12345",
    title: "Reel",
    artist: "Creator",
    album: "Instagram",
    duration: 21,
    cover: "/covers/demo-01.svg",
    source: "local",
    origin: "instagram",
    objectUrl: "/api/stream?instagramUrl=https%3A%2F%2Fwww.instagram.com%2Freel%2FABCDE12345%2F&format=aac",
    podcast: true,
  };
  expect(streamedTrackToExternal(streamed)).toEqual({
    id: "instagram-ABCDE12345",
    title: "Reel",
    artist: "Creator",
    album: "Instagram",
    duration: 21,
    cover: "/covers/demo-01.svg",
    source: "instagram",
    shortcode: "ABCDE12345",
    externalUrl: "https://www.instagram.com/p/ABCDE12345/",
    podcast: true,
  });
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
  expect(effectiveShuffleForContext("smart", "all", false)).toBe("smart");
  expect(effectiveShuffleForContext("smart", "search:queen", true)).toBe("smart");
  expect(effectiveShuffleForContext("smart", "search:queen", false)).toBe("smart");
  expect(effectiveShuffleForContext("smart", "fallback", false)).toBe("on");
  expect(effectiveShuffleForContext("on", "search:queen", true)).toBe("on");
  expect(effectiveShuffleForContext("off", "playlist:abc", false)).toBe("off");
});

test("purple shuffle explains why no suggestions come", () => {
  expect(smartShuffleNotices("smart", "playlist:abc", false, "off")).toEqual([]);
  expect(smartShuffleNotices("smart", "search:queen", true, "off")).toEqual([]);
  expect(smartShuffleNotices("smart", "liked", false, "off")).toEqual([]);
  expect(smartShuffleNotices("smart", "playlist:abc", false, "one")).toEqual(["repeat-one"]);
  expect(smartShuffleNotices("smart", "all", false, "one")).toEqual(["repeat-one"]);
  expect(smartShuffleNotices("on", "search:queen", true, "one")).toEqual([]);
  expect(smartShuffleNotices("off", "playlist:abc", false, "one")).toEqual([]);
});

test("other versions of a song share its title keys", () => {
  const base = songTitleKeys("Bu Partide Yalnızsın");
  for (const variant of [
    "Bu Partide Yalnızsın (Slowed + Reverb)",
    "Bu Partide Yalnızsın - Sped Up",
    "BU PARTIDE YALNIZSIN [Nightcore]",
    "Bu Partide Yalnızsın - Remastered 2011",
    "Lin Pesto - Bu Partide Yalnızsın",
  ]) {
    expect(songTitleKeys(variant).some((key) => base.includes(key))).toBe(true);
  }
  expect(songTitleKeys("Kolay Değil").some((key) => base.includes(key))).toBe(false);
});

test("suggestions skip versions of known songs and repeat no song twice", () => {
  const known = [
    { ...makeTrack("a"), title: "Maaz" },
    { ...makeTrack("b"), title: "Lin Pesto - Sadece" },
  ];
  const similar = [
    { ...makeTrack("s1"), title: "Maaz (Slowed)", artist: "slowed songs" },
    { ...makeTrack("s2"), title: "Sadece - Sped Up" },
    { ...makeTrack("s3"), title: "Kolay Değil" },
    { ...makeTrack("s4"), title: "Kolay Değil (Remix)" },
    { ...makeTrack("s5"), title: "Avlu" },
  ];
  expect(excludeLibrarySongs(similar, known).map((track) => track.id)).toEqual(["s3", "s5"]);
});

test("the candidate pool keeps the playing song's answer first and earlier ones as reserve", () => {
  const merged = mergeSimilarPools(
    [makeTrack("new1"), makeTrack("old1")],
    [makeTrack("old1"), makeTrack("old2")],
  );
  expect(merged.map((track) => track.id)).toEqual(["new1", "old1", "old2"]);
  expect(mergeSimilarPools([makeTrack("a"), makeTrack("b"), makeTrack("c")], [], 2).map((t) => t.id)).toEqual(["a", "b"]);
});

test("borrowed seeds come from the next other artists of the playlist", () => {
  const list = [
    { ...makeTrack("1"), artist: "Lin Pesto" },
    { ...makeTrack("2"), artist: "Lin Pesto" },
    { ...makeTrack("3"), artist: "Model" },
    { ...makeTrack("4"), artist: "Lin Pesto" },
    { ...makeTrack("5"), artist: "Mor ve Ötesi" },
    { ...makeTrack("6"), artist: "model" },
  ];
  expect(upcomingOtherArtists(list, "2", "Lin Pesto", 2)).toEqual(["Model", "Mor ve Ötesi"]);
  expect(upcomingOtherArtists(list, "5", "Mor ve Ötesi", 5)).toEqual(["model", "Lin Pesto"]);
});

test("smart refill appends only after two consecutive normal songs", () => {
  const normal = (id: string) => makeTrack(id);
  const suggestion = makeTrack("suggestion");

  expect(canAppendSmartSuggestion([normal("a"), normal("b")], new Set())).toBe(true);
  expect(
    canAppendSmartSuggestion(
      [normal("a"), normal("b"), suggestion, normal("c")],
      new Set([suggestion.id]),
    ),
  ).toBe(false);
  expect(
    canAppendSmartSuggestion(
      [normal("a"), normal("b"), suggestion, normal("c"), normal("d")],
      new Set([suggestion.id]),
    ),
  ).toBe(true);
});

test("plain titles by different artists are different songs", () => {
  const library = [makeTrack("disk-1", "Hello", "Lionel Richie")];
  const similar = [makeTrack("spotify-a", "Hello", "Adele"), makeTrack("spotify-b", "Hello", "Lionel Richie")];
  expect(excludeLibrarySongs(similar, library).map((t) => t.id)).toEqual(["spotify-a"]);
});

test("a YouTube upload matches by title alone, its artist is only a channel", () => {
  const library = [{ ...makeTrack("disk-1", "Kuzu Kuzu", "Netd Müzik"), origin: "youtube" as const }];
  const similar = [makeTrack("spotify-a", "Kuzu Kuzu", "Tarkan")];
  expect(excludeLibrarySongs(similar, library)).toEqual([]);
});

test("release descriptors never become song keys", () => {
  expect(songTitleKeys("Yesterday - Remastered 2009")).not.toContain("2009");
  expect(songTitleKeys("Gel - Single Version")).not.toContain("single");
  expect(songTitleKeys("Gel - Single Version")).toContain("gel");
  const library = [makeTrack("disk-1", "Yesterday - Remastered 2009", "The Beatles")];
  const similar = [
    makeTrack("spotify-a", "Let It Be - Remastered 2009", "The Beatles"),
    makeTrack("spotify-b", "Yesterday", "The Beatles"),
  ];
  expect(excludeLibrarySongs(similar, library).map((t) => t.id)).toEqual(["spotify-a"]);
});

test("decoration words count only at the end of a title", () => {
  expect(songTitleKeys("Video Games")).toEqual(["video games"]);
  expect(songTitleKeys("Live Forever")).toEqual(["live forever"]);
  expect(songTitleKeys("Up")).toEqual(["up"]);
  expect(songTitleKeys("Super Bass")).toEqual(["super bass"]);
  expect(songTitleKeys("Gidiyorum Slowed Reverb")).toEqual(["gidiyorum"]);
  const library = [makeTrack("disk-1", "Games", "Someone")];
  const similar = [makeTrack("spotify-a", "Video Games", "Lana Del Rey"), makeTrack("spotify-b", "Up", "Cardi B")];
  expect(excludeLibrarySongs(similar, library).map((t) => t.id)).toEqual(["spotify-a", "spotify-b"]);
});

test("another playlist's candidates never serve this one", () => {
  const pool = { contextKey: "playlist:a", tracks: [makeTrack("s1")] };
  expect(poolForContext(pool, "playlist:a").map((t) => t.id)).toEqual(["s1"]);
  expect(poolForContext(pool, "playlist:b")).toEqual([]);
});

test("the refill and the Next button agree: a remembered suggestion is not offered", () => {
  const queue = [makeTrack("a"), makeTrack("b")];
  const candidates = [makeTrack("spotify-s1", "Avlu", "Model")];
  expect(refillSuggestion(queue, new Set(), candidates, [], new Set())?.id).toBe("spotify-s1");
  expect(refillSuggestion(queue, new Set(), candidates, [], new Set(["spotify-s1"]))).toBeUndefined();
  // An incomplete 2+1 group takes no trailing suggestion.
  const afterSuggestion = [makeTrack("a"), makeTrack("b"), makeTrack("x")];
  expect(refillSuggestion(afterSuggestion, new Set(["x"]), candidates, [], new Set())).toBeUndefined();
});

test("a repeated list starts over without its suggestions", () => {
  const queue = [makeTrack("a"), makeTrack("b"), makeTrack("s1"), makeTrack("c")];
  expect(withoutSuggestions(queue, new Set(["s1"])).map((t) => t.id)).toEqual(["a", "b", "c"]);
});

test("a failed similar request reports its reason and is asked again, not cached", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ results: [], error: "Spotify sorguyu reddetti (429)" }), { status: 502 });
  }) as typeof fetch;
  try {
    const first = await fetchSimilarTracks("Hata Testi", "Bir", 30);
    expect(first).toEqual({ tracks: [], error: "Spotify sorguyu reddetti (429)" });
    await fetchSimilarTracks("Hata Testi", "Bir", 30);
    expect(calls).toBe(2);
  } finally {
    globalThis.fetch = original;
  }
});

test("similar passes the playing video id and keeps related artists", async () => {
  const original = globalThis.fetch;
  let asked = "";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked = String(input);
    return new Response(
      JSON.stringify({ results: [makeSpotify("x")], relatedArtists: ["Duman", "Model"] }),
      { status: 200 },
    );
  }) as typeof fetch;
  try {
    const answer = await fetchSimilarTracks("Kanal", "Video", 10, undefined, "dQw4w9WgXcQ");
    expect(asked).toContain("videoId=dQw4w9WgXcQ");
    expect(answer.relatedArtists).toEqual(["Duman", "Model"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("similar answers are cached per artist and title", async () => {
  const original = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response(JSON.stringify({ results: [makeSpotify("x")] }), { status: 200 });
  }) as typeof fetch;
  try {
    await fetchSimilarTracks("Önbellek Testi", "Bir", 30);
    await fetchSimilarTracks("Önbellek Testi", "Bir", 30);
    const second = await fetchSimilarTracks("Önbellek Testi", "İki", 30);
    expect(asked.length).toBe(2);
    expect(second.tracks.map((t) => t.id)).toEqual(["spotify-x"]);
  } finally {
    globalThis.fetch = original;
  }
});
