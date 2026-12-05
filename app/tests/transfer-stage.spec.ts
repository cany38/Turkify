import { expect, test } from "@playwright/test";

test("Wrapped yearly, age and meta cache ride along with the staged snapshot", async () => {
  const stageModule = await import("../src/lib/transfer-stage");
  const now = Date.now();
  const values = new Map<string, string>([
    ["turkify:wrapped-yearly:v1", JSON.stringify({
      "2026": {
        tracks: { "download-a": { plays: 2, seconds: 90, lastPlayed: now } },
        nonMusicSeconds: 45,
        hours: Array(24).fill(0),
        months: Array(12).fill(0),
      },
    })],
    ["turkify:wrapped-age:v1", JSON.stringify({ "2026": 27 })],
    ["turkify:wrapped-meta-cache:v1", JSON.stringify({
      version: 1,
      entries: { "download-a": { meta: null, fetchedAt: now } },
    })],
  ]);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: {
      getItem(key: string) { return values.get(key) ?? null; },
    } },
  });
  let body = "";
  try {
    await stageModule.stageTransferSnapshot(
      {
        youtube: null,
        audioFormat: "aac",
        eq: [0, 0, 0, 0, 0, 0, 0, 0],
        remix: { speed: 1, reverb: 0, bass: 0 },
        trackRemix: {},
      },
      {},
      (async (_input, init) => {
        body = String(init?.body ?? "");
        return new Response(JSON.stringify({ staged: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    );
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }

  const state = JSON.parse(body).state;
  expect(state.wrappedYearly["2026"].nonMusicSeconds).toBe(45);
  expect(state.wrappedYearly["2026"].tracks["download-a"].plays).toBe(2);
  expect(state.wrappedAge).toEqual({ "2026": 27 });
  expect(state.wrappedMetaCache.entries["download-a"].meta).toBeNull();
});

test("history and audio settings are staged even when API keys are absent", async () => {
  const stageModule = await import("../src/lib/transfer-stage").catch(() => null);
  expect(stageModule, "automatic transfer staging helper must exist").not.toBeNull();
  if (!stageModule) return;

  const captured: { request: { method?: string; body?: string } | null } = {
    request: null,
  };
  const fakeFetch: typeof fetch = async (_input, init) => {
    captured.request = { method: init?.method, body: String(init?.body ?? "") };
    return new Response(JSON.stringify({ staged: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  await stageModule.stageTransferSnapshot(
    {
      youtube: null,
      audioFormat: "aac",
      eq: [0, 0, 0, 0, 0, 0, 0, 0],
      remix: { speed: 1, reverb: 0, bass: 0 },
      trackRemix: {},
    },
    { "download-track-1": { count: 4, lastPlayed: 1234 } },
    fakeFetch,
  );

  expect(captured.request?.method).toBe("PUT");
  expect(JSON.parse(captured.request?.body ?? "{}")).toEqual({
    state: {
      youtube: null,
      audioFormat: "aac",
      eq: [0, 0, 0, 0, 0, 0, 0, 0],
      remix: { speed: 1, reverb: 0, bass: 0 },
      trackRemix: {},
      history: { "download-track-1": { count: 4, lastPlayed: 1234 } },
    },
  });
});

test("per-track remix entries ride along with the staged snapshot", async () => {
  const stageModule = await import("../src/lib/transfer-stage");
  const captured: { body?: string } = {};
  const fakeFetch: typeof fetch = async (_input, init) => {
    captured.body = String(init?.body ?? "");
    return new Response(JSON.stringify({ staged: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  await stageModule.stageTransferSnapshot(
    {
      youtube: null,
      audioFormat: "opus",
      eq: [0, 0, 0, 0, 0, 0, 0, 0],
      remix: { speed: 1, reverb: 0, bass: 0 },
      trackRemix: { "download-abc": { speed: 0.85, reverb: 0.2, bass: 0.1 } },
    },
    {},
    fakeFetch,
  );

  expect(JSON.parse(captured.body ?? "{}")).toEqual({
    state: {
      youtube: null,
      audioFormat: "opus",
      eq: [0, 0, 0, 0, 0, 0, 0, 0],
      remix: { speed: 1, reverb: 0, bass: 0 },
      trackRemix: { "download-abc": { speed: 0.85, reverb: 0.2, bass: 0.1 } },
      history: {},
    },
  });
});

test("per-track remix maps validate and drop junk", async () => {
  const effects = await import("../src/lib/audio-effects");

  expect(
    effects.cleanTrackRemixMap({
      "download-abc": { speed: 0.85, reverb: 0.2, bass: 0.1 },
      "spotify-hit": { speed: 1, reverb: 0, bass: 0 },
      "": { speed: 0.9, reverb: 0, bass: 0 },
      "blob:evil": { speed: 0.9, reverb: 0, bass: 0 },
      broken: { speed: "fast", reverb: 0, bass: 0 },
      nullish: null,
    }),
  ).toEqual({ "download-abc": { speed: 0.85, reverb: 0.2, bass: 0.1 } });

  expect(effects.cleanTrackRemixMap(null)).toEqual({});
  expect(effects.cleanTrackRemixMap([])).toEqual({});
});

type Remix = { speed: number; reverb: number; bass: number };

function memoryStore(stored: Record<string, Remix>) {
  return {
    read: (key: string) => stored[key] ?? null,
    write: (key: string, settings: Remix) => {
      stored[key] = settings;
      return true;
    },
    remove: (key: string) => {
      delete stored[key];
      return true;
    },
  };
}

test("per-track remix sync: main device wins unless this device re-tuned the song", async () => {
  const effects = await import("../src/lib/audio-effects");
  const slowed = { speed: 0.8, reverb: 0.3, bass: 0 };
  const stored: Record<string, Remix> = {
    // Set on the phone, never adopted: stays.
    "download-kept": { speed: 0.9, reverb: 0, bass: 0 },
    // Adopted last sync and untouched: follows the main device.
    "download-updated": slowed,
    // Adopted last sync, gone on the main device: removed.
    "download-dropped": { speed: 1.2, reverb: 0, bass: 0 },
    // Adopted last sync, then re-tuned on the phone: stays.
    "download-retuned": { speed: 0.6, reverb: 0, bass: 0 },
  };
  const previous = {
    "download-updated": slowed,
    "download-dropped": { speed: 1.2, reverb: 0, bass: 0 },
    "download-retuned": slowed,
  };

  const result = effects.syncTrackRemixMap(
    {
      "download-kept": { speed: 0.7, reverb: 0.5, bass: 0 },
      "download-updated": { speed: 0.75, reverb: 0.3, bass: 0 },
      "download-retuned": { speed: 0.7, reverb: 0.3, bass: 0 },
      "disk-song.m4a": slowed,
    },
    previous,
    memoryStore(stored),
    (key) => (key === "disk-song.m4a" ? "download-song" : key),
  );

  expect(stored).toEqual({
    "download-kept": { speed: 0.9, reverb: 0, bass: 0 },
    "download-updated": { speed: 0.75, reverb: 0.3, bass: 0 },
    "download-retuned": { speed: 0.6, reverb: 0, bass: 0 },
    "download-song": slowed,
  });
  expect([...result.changed].sort()).toEqual(["download-dropped", "download-song", "download-updated"]);
  expect(result.adopted).toEqual({
    "download-updated": { speed: 0.75, reverb: 0.3, bass: 0 },
    "download-song": slowed,
  });

  // The next sync with an unchanged main device changes nothing.
  const again = effects.syncTrackRemixMap(
    {
      "download-kept": { speed: 0.7, reverb: 0.5, bass: 0 },
      "download-updated": { speed: 0.75, reverb: 0.3, bass: 0 },
      "download-retuned": { speed: 0.7, reverb: 0.3, bass: 0 },
      "disk-song.m4a": slowed,
    },
    result.adopted,
    memoryStore(stored),
    (key) => (key === "disk-song.m4a" ? "download-song" : key),
  );
  expect(again.changed).toEqual([]);
  expect(again.adopted).toEqual(result.adopted);
});

test("per-track remix sync removes nothing when the incoming map hit the transfer cap", async () => {
  const effects = await import("../src/lib/audio-effects");
  const incoming: Record<string, Remix> = {};
  for (let index = 0; index < effects.MAX_TRANSFER_TRACK_REMIX; index += 1) {
    incoming[`spotify-${index}`] = { speed: 0.9, reverb: 0, bass: 0 };
  }
  const old = { speed: 1.1, reverb: 0, bass: 0 };
  const stored: Record<string, Remix> = { "download-old": old };

  const result = effects.syncTrackRemixMap(incoming, { "download-old": old }, memoryStore(stored));

  expect(stored["download-old"]).toEqual(old);
  expect(result.adopted["download-old"]).toEqual(old);
  expect(result.changed).toHaveLength(effects.MAX_TRANSFER_TRACK_REMIX);
});

test("stored song remixes follow a track id change", async () => {
  const effects = await import("../src/lib/audio-effects");
  const data = new Map<string, string>([
    [effects.TRACK_REMIX_STORAGE_KEY, JSON.stringify({
      "disk-a.m4a": { speed: 0.8, reverb: 0.3, bass: 0 },
      "disk-b.m4a": { speed: 0.9, reverb: 0, bass: 0 },
      "download-b": { speed: 1.2, reverb: 0, bass: 0 },
    })],
    [effects.TRACK_REMIX_ADOPTED_KEY, JSON.stringify({ "disk-a.m4a": { speed: 0.8, reverb: 0.3, bass: 0 } })],
  ]);
  const globals = globalThis as { window?: unknown };
  const previousWindow = globals.window;
  globals.window = {
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    },
  };
  try {
    expect(effects.remapTrackRemixKeys({ "disk-a.m4a": "download-a", "disk-b.m4a": "download-b" })).toBe(true);
  } finally {
    globals.window = previousWindow;
  }

  expect(JSON.parse(data.get(effects.TRACK_REMIX_STORAGE_KEY) ?? "{}")).toEqual({
    "download-a": { speed: 0.8, reverb: 0.3, bass: 0 },
    "download-b": { speed: 1.2, reverb: 0, bass: 0 },
  });
  expect(JSON.parse(data.get(effects.TRACK_REMIX_ADOPTED_KEY) ?? "{}")).toEqual({
    "download-a": { speed: 0.8, reverb: 0.3, bass: 0 },
  });
});
