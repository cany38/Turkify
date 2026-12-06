import { expect, test } from "@playwright/test";

import type { WrappedYearlyStore } from "../src/lib/wrapped";

const NOW = Date.UTC(2026, 11, 3, 12);
const YEARLY = {
  "2026": {
    tracks: {
      "disk-a.m4a": {
        title: "A",
        artist: "Artist",
        plays: 4,
        seconds: 240,
        lastPlayed: NOW - 1_000,
      },
    },
    nonMusicSeconds: 90,
    hours: Array.from({ length: 24 }, (_, index) => index === 11 ? 4 : 0),
    months: Array.from({ length: 12 }, (_, index) => index === 11 ? 4 : 0),
  },
};

test("Wrapped transfer fields are validated, capped and stripped of expired metadata", async () => {
  const { cleanWrappedTransferFields, MAX_WRAPPED_META_ENTRIES } = await import("../src/lib/wrapped-transfer");
  const entries: Record<string, unknown> = {
    fresh: { meta: { genre: "Rock", releaseYear: 2001 }, fetchedAt: NOW - 1_000 },
    missing: { meta: null, fetchedAt: NOW - 1_000 },
    expired: { meta: { genre: "Old" }, fetchedAt: NOW - 91 * 24 * 60 * 60 * 1_000 },
  };
  for (let index = 0; index < MAX_WRAPPED_META_ENTRIES + 20; index += 1) {
    entries[`extra-${index}`] = { meta: null, fetchedAt: NOW - index - 2_000 };
  }

  const cleaned = cleanWrappedTransferFields({
    wrappedYearly: {
      ...YEARLY,
      "not-a-year": { tracks: {}, hours: [], months: [] },
    },
    wrappedAge: { "2026": 27.4, "2025": -4, broken: 30 },
    wrappedMetaCache: { version: 1, entries },
  }, NOW);

  expect(cleaned.wrappedYearly?.["2026"].nonMusicSeconds).toBe(90);
  expect(cleaned.wrappedYearly?.["not-a-year"]).toBeUndefined();
  expect(cleaned.wrappedAge).toEqual({ "2026": 27 });
  expect(cleaned.wrappedMetaCache?.entries.expired).toBeUndefined();
  expect(cleaned.wrappedMetaCache?.entries.fresh).toEqual({
    meta: { genre: "Rock", releaseYear: 2001 },
    fetchedAt: NOW - 1_000,
  });
  expect(cleaned.wrappedMetaCache?.entries.missing).toEqual({ meta: null, fetchedAt: NOW - 1_000 });
  expect(Object.keys(cleaned.wrappedMetaCache?.entries ?? {})).toHaveLength(MAX_WRAPPED_META_ENTRIES);
});

test("merging a transferred Wrapped snapshot is idempotent and never adds plays twice", async () => {
  const { mergeWrappedTransferFields } = await import("../src/lib/wrapped-transfer");
  const local = {
    wrappedYearly: {
      "2026": {
        tracks: {
          "disk-a.m4a": { plays: 3, seconds: 180, lastPlayed: NOW - 2_000 },
          local: { plays: 2, seconds: 60, lastPlayed: NOW - 3_000 },
        },
        nonMusicSeconds: 30,
        hours: Array(24).fill(1),
        months: Array(12).fill(1),
      },
    },
    wrappedAge: { "2025": 25 },
    wrappedMetaCache: {
      version: 1,
      entries: {
        shared: { meta: { genre: "Old" }, fetchedAt: NOW - 5_000 },
        local: { meta: null, fetchedAt: NOW - 1_000 },
      },
    },
  };
  const incoming = {
    wrappedYearly: YEARLY,
    wrappedAge: { "2026": 27 },
    wrappedMetaCache: {
      version: 1,
      entries: {
        shared: { meta: { genre: "New" }, fetchedAt: NOW - 1_000 },
        remote: { meta: null, fetchedAt: NOW - 1_000 },
      },
    },
  };

  const once = mergeWrappedTransferFields(local, incoming, NOW);
  const twice = mergeWrappedTransferFields(once, incoming, NOW);
  expect(twice).toEqual(once);
  expect(once.wrappedYearly?.["2026"].tracks["disk-a.m4a"]).toMatchObject({
    plays: 4,
    seconds: 240,
    lastPlayed: NOW - 1_000,
  });
  expect(once.wrappedYearly?.["2026"].tracks.local.plays).toBe(2);
  expect(once.wrappedYearly?.["2026"].nonMusicSeconds).toBe(90);
  expect(once.wrappedYearly?.["2026"].hours[11]).toBe(4);
  expect(once.wrappedAge).toEqual({ "2025": 25, "2026": 27 });
  expect(once.wrappedMetaCache?.entries.shared.meta).toEqual({ genre: "New" });
  expect(once.wrappedMetaCache?.entries.local).toBeDefined();
  expect(once.wrappedMetaCache?.entries.remote).toBeDefined();
});

test("adoption remaps yearly ids and persists one idempotent merged snapshot", async () => {
  const { adoptWrappedTransferFields } = await import("../src/lib/wrapped-transfer");
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  const bundle = {
    wrappedYearly: YEARLY,
    wrappedAge: { "2026": 27 },
    wrappedMetaCache: {
      version: 1,
      entries: { fresh: { meta: null, fetchedAt: NOW - 1_000 } },
    },
  };
  const options = { mapping: { "disk-a.m4a": "download-a" }, now: NOW };

  expect(adoptWrappedTransferFields(bundle, storage, options)).toBe(true);
  const first = new Map(values);
  expect(adoptWrappedTransferFields(bundle, storage, options)).toBe(true);
  expect(values).toEqual(first);

  const yearly = JSON.parse(values.get("turkify:wrapped-yearly:v1") ?? "{}");
  expect(yearly["2026"].tracks["download-a"]).toMatchObject({ plays: 4, seconds: 240 });
  expect(yearly["2026"].tracks["disk-a.m4a"]).toBeUndefined();
  expect(yearly["2026"].nonMusicSeconds).toBe(90);
  expect(JSON.parse(values.get("turkify:wrapped-age:v1") ?? "{}")).toEqual({ "2026": 27 });
  expect(JSON.parse(values.get("turkify:wrapped-meta-cache:v1") ?? "{}").entries.fresh.meta).toBeNull();
});

test("remapping two ids for one song adds their plays and seconds", async () => {
  const { remapWrappedTransferIds } = await import("../src/lib/wrapped-transfer");
  const input = {
    wrappedYearly: {
      "2026": {
        tracks: {
          "disk-a": { title: "A", artist: "Artist", plays: 2, seconds: 120, lastPlayed: NOW - 2_000 },
          "download-a": { title: "A", artist: "Artist", plays: 3, seconds: 180, lastPlayed: NOW - 1_000 },
        },
        nonMusicSeconds: 0,
        hours: Array(24).fill(0),
        months: Array(12).fill(0),
      },
    },
  };

  const result = remapWrappedTransferIds(input, { "disk-a": "download-a" }, NOW);

  expect(result.wrappedYearly?.["2026"].tracks["download-a"]).toMatchObject({
    plays: 5,
    seconds: 300,
    lastPlayed: NOW - 1_000,
  });
  expect(result.wrappedYearly?.["2026"].tracks["disk-a"]).toBeUndefined();
});

test("adoption keeps local yearly history beyond packet year and track limits", async () => {
  const { adoptWrappedTransferFields, MAX_WRAPPED_TRACKS_PER_YEAR } = await import("../src/lib/wrapped-transfer");
  const emptyRecord = (tracks: WrappedYearlyStore[string]["tracks"]): WrappedYearlyStore[string] => ({
    tracks,
    nonMusicSeconds: 0,
    hours: Array(24).fill(0),
    months: Array(12).fill(0),
  });
  const localTracks: WrappedYearlyStore[string]["tracks"] = {};
  for (let index = 0; index < MAX_WRAPPED_TRACKS_PER_YEAR + 2; index += 1) {
    localTracks[`local-${index}`] = {
      title: `Song ${index}`,
      artist: "Local Artist",
      plays: 1,
      seconds: 30,
      lastPlayed: NOW - index,
    };
  }
  const localYearly: WrappedYearlyStore = { "2026": emptyRecord(localTracks) };
  for (let year = 2015; year <= 2025; year += 1) {
    localYearly[String(year)] = emptyRecord({
      [`old-${year}`]: { title: `Old ${year}`, artist: "Local Artist", plays: 1, seconds: 30, lastPlayed: NOW },
    });
  }
  const values = new Map<string, string>([
    ["turkify:wrapped-yearly:v1", JSON.stringify(localYearly)],
  ]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  const bundle = {
    wrappedYearly: {
      "2026": emptyRecord({
        remote: { title: "Remote", artist: "Remote Artist", plays: 1, seconds: 30, lastPlayed: NOW },
      }),
    },
  };

  expect(adoptWrappedTransferFields(bundle, storage, { now: NOW })).toBe(true);

  const yearly = JSON.parse(values.get("turkify:wrapped-yearly:v1") ?? "{}") as WrappedYearlyStore;
  expect(Object.keys(yearly["2026"].tracks)).toHaveLength(MAX_WRAPPED_TRACKS_PER_YEAR + 3);
  expect(yearly["2026"].tracks["local-0"]).toBeDefined();
  expect(yearly["2026"].tracks.remote).toBeDefined();
  expect(yearly["2015"]).toBeDefined();
  expect(yearly["2016"]).toBeDefined();
});
