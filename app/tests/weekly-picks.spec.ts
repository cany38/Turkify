import { expect, test } from "@playwright/test";

import type { ExternalTrack } from "../src/lib/types";
import {
  composeWeeklyPicks,
  nextStoredWeeklyPicks,
  nextWeekStart,
  rememberedWeeklySongs,
  pickWeeklySeeds,
  seedDisplayName,
  weekKey,
} from "../src/lib/weekly-picks";

const DAY = 24 * 60 * 60 * 1000;

function song(id: string, title: string, artist: string): ExternalTrack {
  return {
    id,
    title,
    artist,
    album: "",
    duration: 200,
    cover: "",
    source: "spotify",
    externalUrl: "",
    previewUrl: null,
  };
}

test("the week turns at local midnight between Sunday and Monday", () => {
  // 2026-10-18 is a Sunday.
  expect(weekKey(new Date(2026, 9, 18, 23, 59, 59))).toBe("2026-10-12");
  expect(weekKey(new Date(2026, 9, 19, 0, 0, 0))).toBe("2026-10-19");
  expect(weekKey(new Date(2026, 9, 21, 15, 0))).toBe("2026-10-19");
  expect(nextWeekStart(new Date(2026, 9, 14, 12, 0)).getTime()).toBe(new Date(2026, 9, 19).getTime());
});

test("a YouTube channel's tail is left out of the artist's name", () => {
  expect(seedDisplayName("STAKILLAZ - Topic")).toBe("STAKILLAZ");
  expect(seedDisplayName("TarkanVEVO")).toBe("Tarkan");
  expect(seedDisplayName("Duman Official")).toBe("Duman");
  expect(seedDisplayName("Sezen Aksu Resmi Kanal")).toBe("Sezen Aksu");
  expect(seedDisplayName("More Fonzi")).toBe("More Fonzi");
  // A name that is nothing but the tail stays as it was.
  expect(seedDisplayName("VEVO")).toBe("VEVO");
});

test("three listened songs are needed before there is anything to go on", () => {
  const tracks = [
    { id: "a", title: "A", artist: "Tarkan" },
    { id: "b", title: "B", artist: "Duman" },
    { id: "c", title: "C", artist: "Teoman" },
  ];
  const now = Date.UTC(2026, 9, 14);
  const two = { a: { count: 3, lastPlayed: now }, b: { count: 1, lastPlayed: now }, c: { count: 0, lastPlayed: now } };
  expect(pickWeeklySeeds(tracks, two, now)).toEqual([]);
  const three = { ...two, c: { count: 1, lastPlayed: now } };
  expect(pickWeeklySeeds(tracks, three, now).map((seed) => seed.artist)).toEqual(["Tarkan", "Duman", "Teoman"]);
});

test("recent listening outweighs an old habit, and an artist's songs add up", () => {
  const now = Date.UTC(2026, 9, 14);
  const tracks = [
    { id: "old", title: "Old hit", artist: "Sezen Aksu" },
    { id: "new1", title: "Gidiyorum", artist: "Duman" },
    { id: "new2", title: "Bu Akşam", artist: "Duman, Konuk" },
    { id: "other", title: "X", artist: "Teoman" },
  ];
  const history = {
    old: { count: 20, lastPlayed: now - 90 * DAY },
    new1: { count: 3, lastPlayed: now - DAY },
    new2: { count: 2, lastPlayed: now - 2 * DAY },
    other: { count: 1, lastPlayed: now },
  };
  const seeds = pickWeeklySeeds(tracks, history, now);
  expect(seeds[0]).toEqual({ artist: "Duman", title: "Gidiyorum" });
  expect(seeds.map((seed) => seed.artist)).toEqual(["Duman", "Sezen Aksu", "Teoman"]);
});

test("picks skip the library and last weeks, and cap each artist at two", () => {
  const answers = [
    [song("1", "Owned", "Tarkan"), song("2", "Kuzu Kuzu", "Tarkan"), song("3", "Şımarık", "Tarkan"), song("4", "Dudu", "Tarkan")],
    [song("5", "Shown last week", "Mabel Matiz"), song("6", "Antidepresan", "Mabel Matiz"), song("7", "Öyle Kolaysa", "Mabel Matiz")],
  ];
  const library = [{ title: "Owned", artist: "Tarkan" }];
  const previous = [{ title: "Shown last week", artist: "Mabel Matiz" }];
  const picks = composeWeeklyPicks(answers, library, previous, "2026-10-12");
  const titles = picks.map((track) => track.title);
  expect(titles).not.toContain("Owned");
  expect(titles).not.toContain("Shown last week");
  expect(picks.filter((track) => track.artist === "Tarkan")).toHaveLength(2);
  expect(picks.filter((track) => track.artist === "Mabel Matiz")).toHaveLength(2);
});

test("most of the eight are new names; known artists fill in only when needed", () => {
  const known = ["Tarkan", "Duman", "Teoman", "Sezen Aksu"];
  const fresh = ["Mabel Matiz", "Can Ozan", "Dolu Kadehi Ters Tut", "Pinhani", "Gaye Su Akyol"];
  const answers = [
    known.flatMap((artist) => [song(`${artist}-1`, `${artist} one`, artist), song(`${artist}-2`, `${artist} two`, artist)]),
    fresh.map((artist) => song(`${artist}-1`, `${artist} one`, artist)),
  ];
  const library = known.map((artist) => ({ title: `${artist} owned`, artist }));
  const picks = composeWeeklyPicks(answers, library, [], "2026-10-12");
  expect(picks).toHaveLength(8);
  expect(picks.filter((track) => known.includes(track.artist))).toHaveLength(3);

  const fewNew = composeWeeklyPicks([answers[0]], library, [], "2026-10-12");
  expect(fewNew).toHaveLength(8);
});

test("a week's order is the same every time it is built, and differs by week", () => {
  const answers = [Array.from({ length: 8 }, (_, index) => song(`s${index}`, `Song ${index}`, `Artist ${index}`))];
  const first = composeWeeklyPicks(answers, [], [], "2026-10-12").map((track) => track.id);
  const again = composeWeeklyPicks(answers, [], [], "2026-10-12").map((track) => track.id);
  const nextWeek = composeWeeklyPicks(answers, [], [], "2026-10-19").map((track) => track.id);
  expect(again).toEqual(first);
  expect(nextWeek).not.toEqual(first);
  expect([...first].sort()).toEqual([...nextWeek].sort());
});

test("a new week moves the old picks into the two remembered weeks", () => {
  const one = nextStoredWeeklyPicks(null, "2026-09-28", ["Tarkan"], [song("a", "A", "X")]);
  const two = nextStoredWeeklyPicks(one, "2026-10-05", ["Duman"], [song("b", "B", "Y")]);
  const three = nextStoredWeeklyPicks(two, "2026-10-12", ["Teoman"], [song("c", "C", "Z")]);
  const four = nextStoredWeeklyPicks(three, "2026-10-19", ["Sezen"], [song("d", "D", "W")]);
  expect(four.past.map((entry) => entry.week)).toEqual(["2026-10-12", "2026-10-05"]);
  expect(rememberedWeeklySongs(four, "2026-10-26").map((entry) => entry.title)).toEqual(["D", "C"]);
  // Building the same week again (a retry) keeps the remembered weeks as they were.
  const retried = nextStoredWeeklyPicks(four, "2026-10-19", ["Sezen"], [song("e", "E", "V")]);
  expect(retried.past).toEqual(four.past);
});

test("a new week leaves out what the last two weeks offered, last week included", () => {
  const stored = nextStoredWeeklyPicks(
    nextStoredWeeklyPicks(null, "2026-10-05", [], [song("b", "B", "Y")]),
    "2026-10-12",
    [],
    [song("c", "C", "Z")],
  );
  // Monday 2026-10-19: last week's C and the week before's B.
  expect(rememberedWeeklySongs(stored, "2026-10-19").map((entry) => entry.title)).toEqual(["C", "B"]);
  // The stored week built again (a retry) remembers the weeks before it, not itself.
  expect(rememberedWeeklySongs(stored, "2026-10-12").map((entry) => entry.title)).toEqual(["B"]);
  expect(rememberedWeeklySongs(null, "2026-10-19")).toEqual([]);
  const picks = composeWeeklyPicks(
    [[song("c", "C", "Z"), song("b", "B", "Y"), song("n", "N", "Q")]],
    [],
    rememberedWeeklySongs(stored, "2026-10-19"),
    "2026-10-19",
  );
  expect(picks.map((track) => track.title)).toEqual(["N"]);
});
