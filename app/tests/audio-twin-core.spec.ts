import { expect, test } from "@playwright/test";

import {
  betterTwinCandidate,
  chooseTwinCity,
  chooseTwinGift,
  listenersFrom,
  ownedTwinKey,
  selectTwinArtists,
  sharedTwinArtists,
  twinPeakWindow,
} from "../src/lib/audio-twin-core";

const artist = (name: string, playCount: number) => ({ name, playCount, totalSeconds: playCount * 180 });

test("main and niche artists are selected without duplicates", () => {
  const selected = selectTwinArtists([artist("A", 100), artist("B", 80), artist("C", 4), artist("D", 2), artist("E", 1)]);
  expect(selected.map((entry) => entry.name)).toEqual(["A", "B", "E", "D"]);
});

test("scrobble farms and blank listener names are rejected", () => {
  const listeners = listenersFrom({ listeners: [
    { user_name: "real", listen_count: 120 },
    { user_name: "farm", listen_count: 50_001 },
    { user_name: "", listen_count: 10 },
    { user_name: "zero", listen_count: 0 },
  ] });
  expect(listeners).toEqual([{ userName: "real", listenCount: 120 }]);
});

test("candidate scoring uses real overlap and direct intersection", () => {
  const wrapped = [artist("Rick Astley", 100), artist("Niche", 5)];
  const shared = sharedTwinArtists(wrapped, { artists: [{ artist_name: "rick astley" }] });
  expect(shared).toEqual(["Rick Astley"]);
  const one = { shared, directMatches: 1, listenCount: 100 };
  const two = { shared, directMatches: 2, listenCount: 100 };
  expect(betterTwinCandidate(two, one)).toBe(true);
  expect(betterTwinCandidate(one, two)).toBe(false);
});

test("the real daily activity window wraps after midnight", () => {
  expect(twinPeakWindow({ daily_activity: {
    Monday: [{ hour: 22, listen_count: 10 }, { hour: 23, listen_count: 9 }],
    Tuesday: [{ hour: 0, listen_count: 8 }, { hour: 12, listen_count: 1 }],
  } })).toEqual({ start: 22, end: 1 });
  expect(twinPeakWindow({ daily_activity: { Monday: [] } })).toBeNull();
});

test("gift selection skips owned tracks and duplicates", () => {
  const gift = chooseTwinGift({ recordings: [
    { track_name: "Owned", artist_name: "Artist" },
    { track_name: "Gift", artist_name: "Artist", release_name: "Album", caa_release_mbid: "mbid" },
    { track_name: "Gift", artist_name: "Artist" },
  ] }, new Set([ownedTwinKey("Owned", "Artist")]));
  expect(gift?.trackName).toBe("Gift");
  expect(gift?.caaReleaseMbid).toBe("mbid");
});

test("cities use real density and the shared-artist bonus", () => {
  const city = chooseTwinCity([
    { monthlyListeners: 1000, cities: [{ city: "Berlin", country: "Germany", region: "Berlin", listeners: 100 }] },
    { monthlyListeners: 500, cities: [{ city: "berlin", country: "Germany", region: "Berlin", listeners: 50 }] },
  ]);
  expect(city).toEqual({ city: "Berlin", country: "Germany", region: "Berlin", artistCount: 2 });
  expect(chooseTwinCity([])).toBeNull();
});
