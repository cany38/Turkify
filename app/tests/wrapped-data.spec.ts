import { expect, test } from "@playwright/test";

import {
  addYearlyListen,
  addYearlyNonMusicSeconds,
  addYearlySeconds,
  computeWrappedStats,
  parseWrappedYearly,
  remapWrappedYearlyKeys,
  type WrappedSourceTrack,
} from "../src/lib/wrapped";

const at = (year: number, month = 11, day = 4, hour = 12) =>
  new Date(year, month, day, hour).getTime();

const track = (id: string, artist = "Artist", album = "Album", duration = 180): WrappedSourceTrack => ({
  id,
  title: id,
  artist,
  album,
  duration,
  cover: "/covers/demo-01.svg",
});

const countedYearly = (
  id: string,
  seconds: number,
  timestamp: number,
  source = track(id),
) => addYearlyListen({}, id, timestamp, seconds, source);

test("measured yearly seconds win over a larger all-time play count, even at duration zero", () => {
  const source = track("old", "Aylin", "Night", 0);
  const yearly = countedYearly("old", 120, at(2026), source);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [source],
    history: { old: { count: 10, lastPlayed: at(2025, 5, 1) } },
    yearly,
  });

  expect(stats.totalSeconds).toBe(120);
  expect(stats.totalMinutes).toBe(2);
  expect(stats.totalPlays).toBe(1);
  expect(stats.hasData).toBe(true);
  expect(stats.topTracks[0]).toMatchObject({ id: "old", plays: 1, seconds: 120 });
});

test("sparse yearly records do not erase 17,000 minutes of current-year history", () => {
  const legacy = track("legacy", "Aylin", "Night", 200);
  const recent = track("recent", "Bora", "Now", 180);
  const yearly = countedYearly("recent", 2_400, at(2026), recent);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [legacy, recent],
    history: { legacy: { count: 5_100, lastPlayed: at(2026) } },
    yearly,
  });

  expect(stats.totalSeconds).toBe(1_022_400);
  expect(stats.totalMinutes).toBe(17_040);
  expect(stats.topTracks.map((row) => row.id)).toEqual(["legacy", "recent"]);
});

test("yearly seconds and earlier current-year plays combine without double counting", () => {
  const source = track("song", "Aylin", "Night", 180);
  const yearly = countedYearly("song", 120, at(2026), source);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [source],
    history: { song: { count: 10, lastPlayed: at(2026) } },
    yearly,
  });

  // One measured play is already inside the ten legacy plays. Only the nine
  // earlier plays are added; the recent play is never counted twice.
  expect(stats.totalSeconds).toBe(1_740);
  expect(stats.totalPlays).toBe(10);
});

test("a partial yearly record restores earlier current-year plays for the original Tetoris", () => {
  const downloaded = {
    ...track("download-tetoris-original", "柊マグネタイト", "YouTube", 142.58),
    title: "テトリス / 重音テトSV",
    externalId: "youtube-Soy4jGPHr3g",
  };
  const streamed = {
    ...track("youtube-Soy4jGPHr3g", "柊マグネタイト", "YouTube", 142.58),
    title: "テトリス / 重音テトSV",
  };
  const yearly = countedYearly(downloaded.id, 6_367, at(2026), downloaded);
  yearly["2026"].tracks[downloaded.id].plays = 47;
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [downloaded, streamed],
    history: {
      [downloaded.id]: { count: 238, lastPlayed: at(2026) },
      [streamed.id]: { count: 20, lastPlayed: at(2026) },
    },
    yearly,
  });

  expect(stats.topTracks[0]).toMatchObject({
    id: downloaded.id,
    title: "テトリス / 重音テトSV",
    plays: 258,
    seconds: 36_451.38,
    minutes: 608,
  });
});

test("previous-year history stays out even when the new year has no measured record", () => {
  const source = track("old", "Aylin", "Night", 180);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [source],
    history: { old: { count: 100, lastPlayed: at(2025, 11, 31) } },
  });

  expect(stats.hasData).toBe(false);
  expect(stats.totalSeconds).toBe(0);
  expect(stats.topTracks).toEqual([]);
});

test("Japanese and Chinese titled songs count like any other song", () => {
  const japanese = { ...track("disk-テトリス.webm", "柊マグネイト", "テトリス", 180), title: "テトリス" };
  const chinese = { ...track("disk-晴天.mp3", "周杰倫", "晴天", 240), title: "晴天" };
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [japanese, chinese],
    history: {
      [japanese.id]: { count: 40, lastPlayed: at(2026) },
      [chinese.id]: { count: 20, lastPlayed: at(2026) },
    },
  });

  expect(stats.hasData).toBe(true);
  expect(stats.totalSeconds).toBe(40 * 180 + 20 * 240);
  expect(stats.topTracks.map((row) => row.id)).toEqual([japanese.id, chinese.id]);
  expect(stats.topTracks[0]).toMatchObject({ title: "テトリス", artist: "柊マグネイト" });
});

test("a history-only Japanese song still appears after its file is gone", () => {
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [],
    history: { "disk-テトリス.webm": { count: 40, lastPlayed: at(2026) } },
  });

  expect(stats.hasData).toBe(true);
  expect(stats.totalSeconds).toBe(40 * 30);
  expect(stats.topTracks[0]).toMatchObject({ id: "disk-テトリス.webm", plays: 40, seconds: 1_200 });
});

test("Unicode NFC and NFD ids match the same Japanese song", () => {
  const nfcId = "download-ヴァンパイア";
  const nfdId = nfcId.normalize("NFD");
  expect(nfdId).not.toBe(nfcId);
  const source = track(nfdId, "DECO*27", "ヴァンパイア", 180);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [source],
    history: { [nfcId]: { count: 10, lastPlayed: at(2026) } },
  });

  expect(stats.topTracks[0]).toMatchObject({ id: nfdId, plays: 10, seconds: 1_800 });
});

test("downloaded and streamed Tetoris listens merge into one Unicode song row", () => {
  const downloaded = {
    ...track("download-tetoris", "柊マグネタイト", "YouTube", 143),
    title: "テトリス / 重音テトSV",
    externalId: "youtube-tetoris",
  };
  const streamed = {
    ...track("youtube-tetoris", "柊マグネタイト", "YouTube", 143),
    title: "テトリス / 重音テトSV",
  };
  const yearly = countedYearly(downloaded.id, 120, at(2026), downloaded);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [downloaded, streamed],
    history: { [streamed.id]: { count: 3, lastPlayed: at(2026) } },
    yearly,
  });

  expect(stats.topTracks).toHaveLength(1);
  expect(stats.topTracks[0]).toMatchObject({
    id: downloaded.id,
    title: "テトリス / 重音テトSV",
    artist: "柊マグネタイト",
    plays: 4,
    seconds: 549,
  });
});

test("unidentifiable opaque download histories never become question-mark songs", () => {
  const known = track("youtube-known", "Known Artist", "Known Album", 180);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [known],
    history: {
      [known.id]: { count: 2, lastPlayed: at(2026) },
      "download-55c5fb24-bec2-481d-a2e8-e6b841f37215": { count: 524, lastPlayed: at(2026) },
    },
  });

  expect(stats.topTracks.map((row) => row.id)).toEqual([known.id]);
  expect(stats.totalPlays).toBe(2);
  expect(stats.topArtists.map((row) => row.name)).toEqual(["Known Artist"]);
});

test("a song with missing artist metadata never creates a question-mark artist", () => {
  const unnamed = track("disk-unnamed.mp3", "", "Album", 180);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [unnamed],
    history: { [unnamed.id]: { count: 3, lastPlayed: at(2026) } },
  });

  expect(stats.topTracks.map((row) => row.id)).toEqual([unnamed.id]);
  expect(stats.topArtists).toEqual([]);
  expect(stats.uniqueArtists).toBe(0);
});

test("top songs follow listening seconds when play count and duration disagree", () => {
  const short = track("short", "A", "One", 30);
  const long = track("long", "B", "Two", 600);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [short, long],
    history: {
      short: { count: 100, lastPlayed: at(2026) },
      long: { count: 10, lastPlayed: at(2026) },
    },
  });

  expect(stats.topTracks.map((row) => row.id)).toEqual(["long", "short"]);
});

test("playlist listens are not songs and never enter the Wrapped totals", () => {
  const song = track("song", "Aylin", "Night", 180);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [song],
    history: {
      song: { count: 2, lastPlayed: at(2026) },
      "playlist:pl-spotify-abc": { count: 900, lastPlayed: at(2026) },
    },
  });

  expect(stats.totalPlays).toBe(2);
  expect(stats.totalSeconds).toBe(360);
  expect(stats.topTracks.map((row) => row.id)).toEqual(["song"]);
  expect(stats.topTracks.some((row) => row.id.startsWith("playlist:"))).toBe(false);
});

test("an unknown duration still yields minutes for a counted play", () => {
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [track("unknown", "Aylin", "Night", 0)],
    history: { unknown: { count: 1, lastPlayed: at(2026) } },
  });

  expect(stats.hasData).toBe(true);
  expect(stats.totalSeconds).toBe(30);
  expect(stats.totalMinutes).toBe(1);
  expect(stats.topTracks[0]).toMatchObject({ seconds: 30, minutes: 1 });
});

test("previous-year history cannot leak into a year that has measured activity", () => {
  const current = track("current", "Aylin", "Now", 180);
  const old = track("old", "Bora", "Old", 180);
  const yearly = countedYearly("current", 60, at(2026, 0, 2, 9), current);
  const stats = computeWrappedStats({
    year: 2026,
    tracks: [current, old],
    history: {
      current: { count: 1, lastPlayed: at(2026, 0, 2, 9) },
      old: { count: 3, lastPlayed: at(2025, 5, 1, 14) },
    },
    yearly,
  });

  expect(stats.topTracks.map((row) => row.id)).toEqual(["current"]);
  expect(stats.totalSeconds).toBe(60);
  expect(stats.peakHour).toBe(9);
  expect(stats.hours[14]).toBe(0);
});

test("a deleted or streamed track keeps its measured yearly minutes", () => {
  const source = track("youtube:gone", "Stream Artist", "Stream Album", 0);
  const yearly = countedYearly("youtube:gone", 3031, at(2026), source);
  const stats = computeWrappedStats({ year: 2026, tracks: [], history: {}, yearly });

  expect(stats.hasData).toBe(true);
  expect(stats.totalSeconds).toBe(3031);
  expect(stats.topTracks[0]).toMatchObject({
    id: "youtube:gone",
    title: "youtube:gone",
    artist: "Stream Artist",
    seconds: 3031,
  });
});

test("video and audio-only podcast seconds join the total without entering music tables", () => {
  const yearly = addYearlyNonMusicSeconds({}, at(2026), 600);
  const stats = computeWrappedStats({ year: 2026, tracks: [], history: {}, yearly });

  expect(stats.hasData).toBe(true);
  expect(stats.totalSeconds).toBe(600);
  expect(stats.totalMinutes).toBe(10);
  expect(stats.totalPlays).toBe(0);
  expect(stats.topTracks).toEqual([]);
  expect(stats.topArtists).toEqual([]);
});

test("generic YouTube/Spotify album labels are replaced by real metadata or omitted", () => {
  const source = track("song", "Aylin", "YouTube", 180);
  const yearly = countedYearly("song", 180, at(2026), source);
  const withoutMeta = computeWrappedStats({ year: 2026, tracks: [source], history: {}, yearly });
  expect(withoutMeta.topAlbum).toBeNull();

  const withMeta = computeWrappedStats({
    year: 2026,
    tracks: [source],
    history: {},
    yearly,
    meta: { song: { album: "Real Album" } },
  });
  expect(withMeta.topAlbum).toMatchObject({ album: "Real Album", artist: "Aylin" });
});

test("artist spelling and collaboration variants share one seconds-based ranking", () => {
  const sources = [
    track("a", "Tarkan", "One", 60),
    track("b", "TARKAN ", "Two", 60),
    track("c", "Tarkan, Sezen Aksu", "Three", 60),
    track("d", "Tarkan feat. X", "Four", 60),
  ];
  const yearly = sources.reduce(
    (store, source) => addYearlyListen(store, source.id, at(2026), 60, source),
    {},
  );
  const stats = computeWrappedStats({ year: 2026, tracks: sources, history: {}, yearly });

  expect(stats.uniqueArtists).toBe(1);
  expect(stats.topArtists).toHaveLength(1);
  expect(stats.topArtists[0]).toMatchObject({ name: "Tarkan", plays: 4, seconds: 240 });
});

test("top artist, share and sound status all use listening seconds", () => {
  const a = track("a", "A", "A", 100);
  const b = track("b", "B", "B", 3000);
  const yearly = [a, b].reduce((store, source) => {
    let next = store;
    const plays = source.id === "a" ? 10 : 2;
    for (let index = 0; index < plays; index += 1) {
      next = addYearlyListen(next, source.id, at(2026), source.id === "a" ? 10 : 1500, source);
    }
    return next;
  }, {});
  const stats = computeWrappedStats({ year: 2026, tracks: [a, b], history: {}, yearly });

  expect(stats.topArtists[0].name).toBe("B");
  expect(stats.topArtists[0].sharePercent).toBe(97);
  expect(stats.soundStatus).toBe("married");
});

test("pending seconds open a new year's record instead of being dropped", () => {
  const source = track("song");
  const previous = countedYearly("song", 30, at(2026, 11, 31, 23), source);
  const next = addYearlySeconds(previous, "song", at(2027, 0, 1, 0), 12);

  expect(next["2027"].tracks.song).toMatchObject({ plays: 0, seconds: 12 });
  expect(parseWrappedYearly(next)["2027"].tracks.song.seconds).toBe(12);
  expect(addYearlySeconds(next, "unknown", at(2027), 5)).toBe(next);
});

test("yearly track details survive an id remap", () => {
  const source = track("disk-song", "Aylin", "Night", 200);
  const yearly = countedYearly("disk-song", 42, at(2026), source);
  const moved = remapWrappedYearlyKeys(yearly, { "disk-song": "download-song" });

  expect(moved?.["2026"].tracks["download-song"]).toMatchObject({
    title: "disk-song",
    artist: "Aylin",
    album: "Night",
    duration: 200,
    seconds: 42,
  });
});
