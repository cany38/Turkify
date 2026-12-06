import { expect, test } from "@playwright/test";

import {
  addYearlyListen,
  addYearlySeconds,
  collectWrappedCandidates,
  computeWrappedStats,
  emptyYearlyRecord,
  getWrappedYear,
  isPlaceholderCover,
  isWrappedSeason,
  parseWrappedOverride,
  remapWrappedYearlyKeys,
  resolveWrappedCover,
  resolveWrappedVisibility,
} from "../src/lib/wrapped.ts";
import {
  freshMetaEntries,
  parseItunesSearch,
  readMetaCache,
  setMetaCacheEntry,
} from "../src/lib/wrapped-meta.ts";
import { buildWrappedAudioSlots } from "../src/lib/wrapped-audio.ts";
import { detectContentBounds } from "../src/lib/cover-trim.ts";

const track = (id, artist, album, duration) => ({
  id,
  title: `Song ${id}`,
  artist,
  album,
  duration,
  cover: `/covers/${id}.svg`,
});
const history = (count, lastPlayed = new Date(2026, 11, 1).getTime()) => ({ count, lastPlayed });

test("Wrapped opens every December and disappears on 1 January", () => {
  expect(isWrappedSeason(new Date(2026, 10, 30, 23, 59, 59))).toBe(false);
  expect(isWrappedSeason(new Date(2026, 11, 1, 0, 0, 0))).toBe(true);
  expect(isWrappedSeason(new Date(2026, 11, 31, 23, 59, 59))).toBe(true);
  expect(isWrappedSeason(new Date(2027, 0, 1, 0, 0, 0))).toBe(false);
  expect(isWrappedSeason(new Date(2027, 11, 1, 0, 0, 0))).toBe(true);
  expect(getWrappedYear(new Date(2027, 11, 2))).toBe(2027);
});

test("only an explicit URL override bypasses the season", () => {
  expect(parseWrappedOverride("")).toEqual({ active: false, year: null });
  expect(parseWrappedOverride("?wrapped=1")).toEqual({ active: true, year: null });
  expect(parseWrappedOverride("?wrappedYear=2026")).toEqual({ active: true, year: 2026 });
  expect(parseWrappedOverride("?wrappedYear=99")).toEqual({ active: false, year: null });

  const january = new Date(2027, 0, 1);
  expect(resolveWrappedVisibility(january, "")).toEqual({ visible: false, year: 2027 });
  expect(resolveWrappedVisibility(january, "?wrappedYear=2026")).toEqual({ visible: true, year: 2026 });
});

test("the yearly record counts plays, seconds, hours and months", () => {
  const at = new Date(2026, 11, 4, 23, 30).getTime();
  const once = addYearlyListen({}, "song-1", at, 30);
  const twice = addYearlyListen(once, "song-1", at, 30);
  const record = twice["2026"];

  expect(record.tracks["song-1"]).toMatchObject({ plays: 2, seconds: 60, lastPlayed: at });
  expect(record.hours[23]).toBe(2);
  expect(record.months[11]).toBe(2);
  expect(record.hours).toHaveLength(24);
  expect(record.months).toHaveLength(12);
  expect(emptyYearlyRecord().hours.every((value) => value === 0)).toBe(true);
});

test("extra playback seconds add time without inventing a play", () => {
  const at = new Date(2026, 11, 4, 23, 30).getTime();
  const first = addYearlyListen({}, "song-1", at, 30);
  const later = addYearlySeconds(first, "song-1", at + 15_000, 15);

  expect(later["2026"].tracks["song-1"]).toMatchObject({
    plays: 1,
    seconds: 45,
    lastPlayed: at + 15_000,
  });
  expect(addYearlySeconds(later, "never-played", at, 5)).toBe(later);
});

test("a track id rename carries yearly plays to the new id", () => {
  const at = new Date(2026, 11, 4).getTime();
  const store = addYearlyListen({}, "disk-song.mp3", at, 42);
  const moved = remapWrappedYearlyKeys(store, { "disk-song.mp3": "download-123" });

  expect(moved["2026"].tracks["download-123"]).toMatchObject({ plays: 1, seconds: 42 });
  expect(moved["2026"].tracks["disk-song.mp3"]).toBeUndefined();
  expect(remapWrappedYearlyKeys(store, { "missing": "download-123" })).toBeNull();
});

test("the first open is already full from listening-history", () => {
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [track("a", "Aylin", "Night Drive", 180), track("b", "Bora", "Dawn", 200)],
    history: { a: history(10), b: history(3) },
    yearly: undefined,
  });

  expect(stats.hasData).toBe(true);
  expect(stats.totalPlays).toBe(13);
  expect(stats.totalSeconds).toBe(2_400);
  expect(stats.totalMinutes).toBe(40);
  expect(stats.uniqueArtists).toBe(2);
  expect(stats.topTracks.map((item) => item.id)).toEqual(["a", "b"]);
  expect(stats.topArtists[0]).toMatchObject({ name: "Aylin", plays: 10, minutes: 30 });
  expect(stats.topAlbum).toMatchObject({ album: "Night Drive", artist: "Aylin", plays: 10 });
});

test("the artist slide plays the top artist's most played song", () => {
  const playable = (id, artist) => ({
    ...track(id, artist, "Night Drive", 180),
    url: `/audio/${id}.mp3`,
  });
  const tracks = [
    playable("a1", "Aylin"),
    playable("a2", "Aylin"),
    playable("a3", "Aylin"),
    playable("b1", "Bora"),
    playable("b2", "Bora"),
  ];
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: {
      a1: history(7),
      a2: history(7),
      a3: history(7),
      b1: history(10),
      b2: history(9),
    },
    yearly: undefined,
  });

  expect(stats.topArtists[0].name).toBe("Aylin");
  expect(stats.topArtists[0].topTrack?.id).toBe("a1");
  const slots = buildWrappedAudioSlots(stats, tracks);
  expect(slots[0].id).toBe("b1");
  expect(slots[2].id).toBe("a1");
});

test("the artist slide reserves its song even when it is also the overall top track", () => {
  const playable = (id, artist) => ({
    ...track(id, artist, "Night Drive", 180),
    url: `/audio/${id}.mp3`,
  });
  const tracks = [
    playable("a1", "Aylin"),
    playable("a2", "Aylin"),
    playable("b1", "Bora"),
    playable("c1", "Ceren"),
  ];
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: { a1: history(10), a2: history(1), b1: history(5), c1: history(4) },
    yearly: undefined,
  });

  expect(stats.topTracks[0].id).toBe("a1");
  expect(stats.topArtists[0].topTrack?.id).toBe("a1");
  const slots = buildWrappedAudioSlots(stats, tracks);
  expect(slots[2]?.id).toBe("a1");
  expect(slots[0]?.id).not.toBe("a1");
});

test("a missing artist-slide song falls back to that artist's most played playable track", () => {
  const playable = (id, artist) => ({
    ...track(id, artist, "Night Drive", 180),
    url: `/audio/${id}.mp3`,
  });
  const tracks = [
    { ...track("a1", "Aylin", "Night Drive", 180), url: undefined },
    playable("a2", "Aylin"),
    playable("b1", "Bora"),
    playable("c1", "Ceren"),
  ];
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: { a1: history(10), a2: history(1), b1: history(5), c1: history(4) },
    yearly: undefined,
  });

  expect(stats.topArtists[0].name).toBe("Aylin");
  expect(stats.topArtists[0].topTrack?.id).toBe("a1");
  const slots = buildWrappedAudioSlots(stats, tracks);
  // Aylin's top song has no URL, so her next most played playable song owns
  // the slot instead of switching to Bora or Ceren.
  expect(slots[2]?.id).toBe("a2");
  for (let index = 1; index < slots.length; index += 1) {
    expect(slots[index]?.id).not.toBe(slots[index - 1]?.id);
  }
});

test("the artist fallback follows play count rather than a longer song's seconds", () => {
  const playable = (id, duration) => ({
    ...track(id, "Aylin", "Night Drive", duration),
    url: `/audio/${id}.mp3`,
  });
  const tracks = [
    { ...track("a1", "Aylin", "Night Drive", 600), url: undefined },
    playable("a2", 10),
    playable("a3", 500),
    { ...track("b1", "Bora", "Night Drive", 300), url: "/audio/b1.mp3" },
  ];
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: {
      a1: history(10),
      a2: history(9),
      a3: history(8),
      b1: history(7),
    },
    yearly: undefined,
  });

  expect(stats.topArtists[0].topTrack?.id).toBe("a1");
  expect(buildWrappedAudioSlots(stats, tracks)[2]?.id).toBe("a2");
});

test("letterboxed cover art is trimmed to its content box", () => {
  const width = 40;
  const height = 60;
  const data = new Uint8ClampedArray(width * height * 4);
  const paint = (x, y, [r, g, b]) => {
    const index = (y * width + x) * 4;
    data[index] = r;
    data[index + 1] = g;
    data[index + 2] = b;
    data[index + 3] = 255;
  };
  // 40x60 art with 10px black bars top and bottom, yellow content between.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) paint(x, y, y >= 10 && y < 50 ? [244, 209, 66] : [0, 0, 0]);
  }
  expect(detectContentBounds(data, width, height)).toEqual({ x: 0, y: 10, width: 40, height: 40 });

  // Full-bleed art is left alone.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) paint(x, y, [20, 60, 120]);
  }
  expect(detectContentBounds(data, width, height)).toBeNull();

  // A fully black image never turns into a crop.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) paint(x, y, [0, 0, 0]);
  }
  expect(detectContentBounds(data, width, height)).toBeNull();
});

test("yearly seconds win when they carry at least as many plays", () => {
  const at = new Date(2026, 11, 2).getTime();
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [track("a", "Aylin", "Night Drive", 180)],
    history: { a: history(4) },
    yearly: {
      "2026": { ...emptyYearlyRecord(), tracks: { a: { plays: 5, seconds: 700, lastPlayed: at } } },
      "2025": { ...emptyYearlyRecord(), tracks: { a: { plays: 99, seconds: 99_999, lastPlayed: 1 } } },
    },
  });

  expect(stats.totalPlays).toBe(5);
  expect(stats.totalSeconds).toBe(700);
  expect(stats.totalMinutes).toBe(12);
});

test("release years become a believable listening age", () => {
  const meta = {
    a: { genre: "Turkish Pop", releaseYear: 1990 },
    b: { genre: "Turkish Pop", releaseYear: 1990 },
    c: { genre: "Hip-Hop/Rap", releaseYear: 2023 },
  };
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [track("a", "A", "A", 180), track("b", "B", "B", 180), track("c", "C", "C", 180)],
    history: { a: history(8), b: history(8), c: history(2) },
    meta,
    previousAge: 58,
  });

  expect(stats.listeningAge).toBeGreaterThanOrEqual(50);
  expect(stats.listeningAge).toBeLessThanOrEqual(62);
  expect(stats.ageDelta).toBe(stats.listeningAge - 58);
  expect(stats.topGenre).toBe("Turkish Pop");
});

test("genre, loyalty and place use local signals when no metadata exists", () => {
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [track("a", "Aylin", "Night Drive", 180), track("b", "Bora", "Dawn", 200)],
    history: { a: history(20, new Date(2026, 11, 2, 23).getTime()), b: history(1) },
    meta: {},
  });

  expect(stats.topGenre).toBeNull();
  expect(stats.soundStatus).toBe("married");
  expect(stats.listeningPlace).toBe("afterHours");
});

test("placeholder covers are recognised and real iTunes art wins", () => {
  expect(isPlaceholderCover("/covers/demo-01.svg")).toBe(true);
  expect(isPlaceholderCover("/turkify-logo.png")).toBe(true);
  expect(isPlaceholderCover("/icon-192.png")).toBe(true);
  expect(isPlaceholderCover("data:image/svg+xml,%3Csvg%3E")).toBe(true);
  expect(isPlaceholderCover("")).toBe(true);
  expect(isPlaceholderCover("/api/media?f=real-cover.jpg")).toBe(false);
  expect(isPlaceholderCover("https://is1.mzstatic.com/image/600x600bb.jpg")).toBe(false);

  expect(resolveWrappedCover("/covers/demo-01.svg", "https://is1.mzstatic.com/image/600x600bb.jpg"))
    .toBe("https://is1.mzstatic.com/image/600x600bb.jpg");
  expect(resolveWrappedCover("/api/media?f=real-cover.jpg", "https://is1.mzstatic.com/image/600x600bb.jpg"))
    .toBe("/api/media?f=real-cover.jpg");
});

test("iTunes cover fills a placeholder in every Top row", () => {
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [
      { ...track("a", "Aylin", "Neon", 180), cover: "/covers/demo-01.svg" },
      { ...track("b", "Bora", "Beton", 200), cover: "/covers/demo-02.svg" },
    ],
    history: { a: history(4), b: history(2) },
    meta: {
      a: { cover: "https://is1.mzstatic.com/image/600x600bb.jpg" },
      b: { cover: "https://is1.mzstatic.com/image/600x600bb.jpg?b" },
    },
  });

  expect(stats.topTracks[0].cover).toContain("600x600bb");
  expect(stats.topArtists[0].cover).toContain("600x600bb");
  expect(stats.topAlbum?.cover).toContain("600x600bb");
});

test("metadata candidates include Top 5 plus artist reps and the top album song", () => {
  const tracks = [
    track("t1", "A", "Album A", 180),
    track("t2", "B", "Album B", 180),
    track("t3", "C", "Album C", 180),
    track("t4", "D", "Album D", 180),
    track("t5", "E", "Album E", 180),
    track("z1", "Z", "Album Z", 180),
    track("z2", "Z", "Album Z", 180),
    track("z3", "Z", "Album Z", 180),
    track("z4", "Z", "Album Z", 180),
  ];
  const listening = {
    t1: history(20), t2: history(15), t3: history(12), t4: history(10), t5: history(8),
    z1: history(6), z2: history(6), z3: history(6), z4: history(6),
  };
  const candidates = collectWrappedCandidates({ year: 2026, tracks, history: listening });
  const ids = candidates.map((item) => item.id);

  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toEqual(expect.arrayContaining(["t1", "t2", "t3", "t4", "t5", "z1"]));
  expect(ids.length).toBeLessThanOrEqual(15);
});

test("an empty library is safe and hides artist-only rows", () => {
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [],
    history: {},
    meta: {},
  });

  expect(stats.hasData).toBe(false);
  expect(stats.totalMinutes).toBe(0);
  expect(stats.topArtists).toEqual([]);
  expect(stats.topTracks).toEqual([]);
  expect(stats.topAlbum).toBeNull();
  expect(stats.listeningAge).toBeNull();
});

test("artist artwork falls back to real ranked covers and exposes a distinct alternate", () => {
  const tracks = [
    { ...track("top", "Aylin", "One", 60), cover: "/covers/demo-01.svg" },
    { ...track("second", "Aylin", "Two", 60), cover: "https://is1.mzstatic.com/image/second.jpg" },
    { ...track("third", "Aylin", "Three", 60), cover: "https://is1.mzstatic.com/image/third.jpg" },
  ];
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: { top: history(10), second: history(9), third: history(8) },
  });

  expect(stats.topArtists[0]).toMatchObject({
    topTrack: { id: "top" },
    cover: "https://is1.mzstatic.com/image/second.jpg",
    alternateCover: "https://is1.mzstatic.com/image/third.jpg",
    rankedTrackIds: ["top", "second", "third"],
  });
});

test("artist artwork keeps a real top-track cover and ranks play ties by seconds and recency", () => {
  const at = new Date(2026, 11, 4).getTime();
  const tracks = [
    { ...track("older", "Aylin & Bora", "One", 180), cover: "https://is1.mzstatic.com/image/older.jpg" },
    { ...track("recent", "Aylin with Bora", "Two", 180), cover: "https://is1.mzstatic.com/image/recent.jpg" },
    { ...track("short", "Aylin feat. Bora", "Three", 180), cover: "https://is1.mzstatic.com/image/short.jpg" },
  ];
  let yearly = addYearlyListen({}, "older", at, 120, tracks[0]);
  yearly = addYearlyListen(yearly, "recent", at + 1000, 120, tracks[1]);
  yearly = addYearlyListen(yearly, "short", at + 2000, 60, tracks[2]);
  const stats = computeWrappedStats({ year: 2026, tracks, history: {}, yearly });

  expect(stats.topArtists).toHaveLength(1);
  expect(stats.topArtists[0]).toMatchObject({
    topTrack: { id: "recent" },
    cover: "https://is1.mzstatic.com/image/recent.jpg",
    alternateCover: "https://is1.mzstatic.com/image/older.jpg",
    rankedTrackIds: ["recent", "older", "short"],
  });
});

test("iTunes metadata is parsed, normalised and cached for 90 days", () => {
  const parsed = parseItunesSearch({
    resultCount: 1,
    results: [{
      primaryGenreName: "Turkish Pop",
      releaseDate: "1998-05-12T07:00:00Z",
      collectionName: "Night Drive",
      artworkUrl100: "https://is1.mzstatic.com/image/100x100bb.jpg",
    }],
  });

  expect(parsed).toEqual({
    genre: "Turkish Pop",
    releaseYear: 1998,
    album: "Night Drive",
    cover: "https://is1.mzstatic.com/image/600x600bb.jpg",
  });
  expect(parseItunesSearch({ results: [] })).toBeNull();

  const now = Date.UTC(2026, 11, 2);
  const cache = readMetaCache(JSON.stringify({
    version: 1,
    entries: {
      fresh: { meta: parsed, fetchedAt: now - 89 * 86_400_000 },
      stale: { meta: parsed, fetchedAt: now - 91 * 86_400_000 },
      broken: { meta: { genre: 42 }, fetchedAt: now },
    },
  }), now);

  expect(freshMetaEntries(cache, now)).toEqual({ fresh: parsed });
  const updated = setMetaCacheEntry(cache, "next", parsed, now);
  expect(freshMetaEntries(updated, now).next).toEqual(parsed);
  expect(Object.keys(freshMetaEntries(updated, now))).toHaveLength(2);
});
