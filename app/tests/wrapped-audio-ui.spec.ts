import { expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import {
  buildWrappedAudioSlots,
  primeWrappedAudio,
  releasePrimedAudio,
  WrappedAudioEngine,
  type WrappedAudioState,
  type WrappedAudioTrack,
} from "../src/lib/wrapped-audio";
import { computeWrappedStats } from "../src/lib/wrapped";

class FakeClock {
  now = 0;
  private nextId = 1;
  private timers = new Map<number, { at: number; every: number; callback: () => void }>();

  setInterval = (callback: () => void, every = 0): number => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + Math.max(1, every), every: Math.max(1, every), callback });
    return id;
  };

  clearInterval = (id: number): void => {
    this.timers.delete(id);
  };

  advance(milliseconds: number): void {
    const target = this.now + milliseconds;
    while (true) {
      const next = Array.from(this.timers.entries())
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      this.now = timer.at;
      timer.callback();
      if (this.timers.get(id) === timer) timer.at += timer.every;
    }
    this.now = target;
  }
}

class FakeAudio {
  static instances: FakeAudio[] = [];
  static nextPlayError: unknown = null;

  preload = "";
  volume = 1;
  muted = false;
  paused = true;
  ended = false;
  currentTime = 0;
  playCalls = 0;
  private source = "";
  private listeners = new Map<string, Set<() => void>>();

  constructor(src?: string) {
    if (src) this.src = src;
    FakeAudio.instances.push(this);
  }

  get src(): string {
    return this.source;
  }

  set src(value: string) {
    this.source = value ? new URL(value, "http://wrapped.test/").href : "";
  }

  async play(): Promise<void> {
    this.playCalls += 1;
    const error = FakeAudio.nextPlayError;
    FakeAudio.nextPlayError = null;
    if (error) throw error;
    this.paused = false;
    this.ended = false;
  }

  pause(): void {
    this.paused = true;
  }

  load(): void {
    this.paused = true;
  }

  removeAttribute(name: string): void {
    if (name === "src") this.source = "";
  }

  addEventListener(name: string, listener: () => void): void {
    const listeners = this.listeners.get(name) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(name, listeners);
  }

  removeEventListener(name: string, listener: () => void): void {
    this.listeners.get(name)?.delete(listener);
  }

  dispatch(name: string): void {
    if (name === "ended") {
      this.paused = true;
      this.ended = true;
    }
    for (const listener of this.listeners.get(name) ?? []) listener();
  }
}

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalAudio = Object.getOwnPropertyDescriptor(globalThis, "Audio");
const originalPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance");
const originalFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
let clock: FakeClock;

function restoreGlobal(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else Reflect.deleteProperty(globalThis, name);
}

test.beforeEach(() => {
  clock = new FakeClock();
  FakeAudio.instances = [];
  FakeAudio.nextPlayError = null;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: new URL("http://wrapped.test/"),
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
    },
  });
  Object.defineProperty(globalThis, "Audio", { configurable: true, value: FakeAudio });
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { now: () => clock.now },
  });
});

test.afterEach(() => {
  releasePrimedAudio();
  restoreGlobal("window", originalWindow);
  restoreGlobal("Audio", originalAudio);
  restoreGlobal("performance", originalPerformance);
  restoreGlobal("fetch", originalFetch);
});

function audioTrack(id: string, duration = 60): WrappedAudioTrack {
  return { id, title: `Song ${id}`, artist: `Artist ${id}`, url: `/audio/${id}.mp3`, duration };
}

test("W-20: English Wrapped counts use singular and plural forms", () => {
  expect(MESSAGES.en.wrapped.playsCount({ count: 1 })).toBe("1 play");
  expect(MESSAGES.en.wrapped.playsCount({ count: 2 })).toBe("2 plays");
  expect(MESSAGES.en.wrapped.minutesCount({ count: 1 })).toBe("1 minute");
  expect(MESSAGES.en.wrapped.minutesCount({ count: 2 })).toBe("2 minutes");
  expect(MESSAGES.en.wrapped.daysCount({ count: 1 })).toBe("≈ 1 day");
  expect(MESSAGES.en.wrapped.daysCount({ count: 2 })).toBe("≈ 2 days");
});

test("C2-1: an unknown listening age never produces a zero-age sentence", () => {
  for (const messages of Object.values(MESSAGES)) {
    const sentence = messages.wrapped.ageContext({ age: null, delta: null });
    expect(sentence).not.toContain("0");
    expect(sentence).not.toContain("null");
  }
});

test("W-16: generic slides use the nearest playable favourite instead of going silent", () => {
  const played = new Date(2026, 11, 4).getTime();
  const tracks = [
    { id: "top", title: "Top stream", artist: "A", album: "One", duration: 180, cover: "" },
    { id: "local", title: "Other local", artist: "B", album: "Two", duration: 180, cover: "", url: "/audio/local.mp3" },
  ];
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: {
      top: { count: 10, lastPlayed: played },
      local: { count: 5, lastPlayed: played },
    },
  });

  const slots = buildWrappedAudioSlots(stats, tracks);
  expect(slots[0]?.id).toBe("local");
  expect(slots[4]?.id).toBe("local");
  expect(slots[1]?.id).toBe("local");
});

test("W-16: the artist slide uses that artist's next playable favourite", () => {
  const played = new Date(2026, 11, 4).getTime();
  const tracks = [
    { id: "streamed", title: "Top stream", artist: "Aylin", album: "One", duration: 180, cover: "" },
    { id: "other", title: "Other Aylin", artist: "Aylin", album: "Two", duration: 180, cover: "", url: "/audio/other.mp3" },
    { id: "bora", title: "Bora song", artist: "Bora", album: "Three", duration: 180, cover: "", url: "/audio/bora.mp3" },
    { id: "ceren", title: "Ceren song", artist: "Ceren", album: "Four", duration: 180, cover: "", url: "/audio/ceren.mp3" },
  ];
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: {
      streamed: { count: 10, lastPlayed: played },
      other: { count: 5, lastPlayed: played },
      bora: { count: 4, lastPlayed: played },
      ceren: { count: 3, lastPlayed: played },
    },
  });

  const slots = buildWrappedAudioSlots(stats, tracks);
  expect(stats.topArtists[0]?.name).toBe("Aylin");
  // Slot 2 is the artist slide. Its own top song has no URL, so Aylin's
  // next most played playable song is used instead of another artist.
  expect(slots[2]?.id).toBe("other");
});

test("A-WRAP-1: a stream waits for resolve before its media element is created", async () => {
  const calls: string[] = [];
  let respond!: (response: Response) => void;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Promise<Response>((resolve) => { respond = resolve; });
    },
  });
  const stream = { ...audioTrack("stream"), url: "/api/stream?v=abc&format=m4a" };
  const engine = new WrappedAudioEngine([stream], () => {});

  const playback = engine.play(0);
  await Promise.resolve();
  expect(calls).toEqual(["/api/stream/resolve?v=abc&format=m4a"]);
  expect(FakeAudio.instances).toHaveLength(0);

  respond({ ok: true, status: 200 } as Response);
  await playback;
  clock.advance(600);

  expect(FakeAudio.instances).toHaveLength(1);
  expect(FakeAudio.instances[0].src).toBe("http://wrapped.test/api/stream?v=abc&format=m4a");
  expect(FakeAudio.instances[0].playCalls).toBe(1);
  expect(FakeAudio.instances[0].volume).toBeCloseTo(0.55, 2);
  engine.close();
});

test("A-WRAP-2: closing during stream resolution cannot resurrect audio", async () => {
  let respond!: (response: Response) => void;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: () => new Promise<Response>((resolve) => { respond = resolve; }),
  });
  const stream = { ...audioTrack("stream"), url: "/api/stream?v=abc&format=m4a" };
  const engine = new WrappedAudioEngine([stream], () => {});

  const playback = engine.play(0);
  await Promise.resolve();
  expect(FakeAudio.instances).toHaveLength(0);
  engine.close();
  respond({ ok: true, status: 200 } as Response);
  await playback;

  expect(FakeAudio.instances).toHaveLength(0);
});

test("A-WRAP-3: an unresolved stream is not played by the opening-click primer", () => {
  primeWrappedAudio({ ...audioTrack("stream"), url: "/api/stream?v=abc&format=m4a" });

  expect(FakeAudio.instances).toHaveLength(0);
});

test("A-WRAP-4: every slide gets its own song when the library has six playable tracks", () => {
  const tracks = Array.from({ length: 6 }, (_, index) => ({
    id: `song-${index + 1}`,
    title: `Song ${index + 1}`,
    artist: index === 0 ? "Aylin" : `Artist ${index + 1}`,
    album: "Album",
    duration: 180,
    cover: "",
    url: `/audio/song-${index + 1}.mp3`,
  }));
  const played = new Date(2026, 11, 4).getTime();
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: Object.fromEntries(tracks.map((entry, index) => [
      entry.id,
      { count: 60 - index, lastPlayed: played },
    ])),
  });

  const slots = buildWrappedAudioSlots(stats, tracks);
  expect(slots).toHaveLength(6);
  expect(slots.every((slot) => slot !== null)).toBe(true);
  expect(new Set(slots.map((slot) => slot?.id)).size).toBe(6);
});

test("A-WRAP-5: a tiny library never plays the same song twice in a row", () => {
  const tracks = Array.from({ length: 3 }, (_, index) => ({
    id: `only-${index + 1}`,
    title: `Only ${index + 1}`,
    artist: "Aylin",
    album: "Album",
    duration: 180,
    cover: "",
    url: `/audio/only-${index + 1}.mp3`,
  }));
  const played = new Date(2026, 11, 4).getTime();
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: Object.fromEntries(tracks.map((entry, index) => [
      entry.id,
      { count: 30 - index, lastPlayed: played },
    ])),
  });

  const slots = buildWrappedAudioSlots(stats, tracks);
  expect(slots.every((slot) => slot !== null)).toBe(true);
  for (let index = 1; index < slots.length; index += 1) {
    expect(slots[index]?.id).not.toBe(slots[index - 1]?.id);
  }
});

test("W-9: updating equivalent slots keeps the playing element, mute and volume", async () => {
  const states: WrappedAudioState[] = [];
  const original = audioTrack("a");
  const engine = new WrappedAudioEngine([original], (state) => states.push(state));
  await engine.play(0);
  clock.advance(600);
  await engine.toggleMute();
  const playing = FakeAudio.instances[0];

  const updateSlots = (engine as unknown as {
    setSlots: (slots: Array<WrappedAudioTrack | null>) => void;
  }).setSlots;
  expect(typeof updateSlots).toBe("function");
  updateSlots.call(engine, [{ ...original, title: "Updated title" }]);
  await Promise.resolve();

  expect(FakeAudio.instances).toHaveLength(1);
  expect(FakeAudio.instances[0]).toBe(playing);
  expect(playing.muted).toBe(true);
  expect(playing.volume).toBeCloseTo(0.55, 2);
  expect(states.at(-1)?.track?.title).toBe("Updated title");
  engine.close();
});

test("D1-4: unmuting after a loop boundary restores audible volume", async () => {
  const engine = new WrappedAudioEngine([audioTrack("a")], () => {});
  await engine.play(0);
  clock.advance(600);
  await engine.toggleMute();
  const playing = FakeAudio.instances[0];

  playing.currentTime = 35;
  clock.advance(400);
  clock.advance(400);
  await engine.toggleMute();
  clock.advance(600);

  expect(playing.muted).toBe(false);
  expect(playing.volume).toBeCloseTo(0.55, 2);
  engine.close();
});

test("D1-5: a naturally ended short track starts its next loop", async () => {
  const engine = new WrappedAudioEngine([audioTrack("short", 12)], () => {});
  await engine.play(0);
  const playing = FakeAudio.instances[0];
  playing.currentTime = 12;

  playing.dispatch("ended");
  await Promise.resolve();
  await Promise.resolve();

  expect(playing.playCalls).toBe(2);
  expect(playing.currentTime).toBe(0);
  expect(playing.paused).toBe(false);
  engine.close();
});

test("D1-2/D1-7: closing stops the soundbed before the main player resumes", async () => {
  const engine = new WrappedAudioEngine([audioTrack("a")], () => {});
  await engine.play(0);
  const playing = FakeAudio.instances[0];

  engine.close();
  expect(playing.paused).toBe(true);
  expect(playing.src).toBe("");
  const volume = playing.volume;
  clock.advance(600);
  expect(playing.volume).toBe(volume);
});

test("W-11/D1-3: an unused primed element is released", () => {
  primeWrappedAudio(audioTrack("unused"));
  const primed = FakeAudio.instances[0];
  expect(primed.paused).toBe(false);

  primeWrappedAudio(null);

  expect(primed.paused).toBe(true);
  expect(primed.src).toBe("");
});

test("W-16: an artist song outside the overall Top 5 uses ranked tracks, not library order", () => {
  const played = new Date(2026, 11, 4).getTime();
  const source = (id: string, artist: string, duration: number, playable = true) => ({
    id,
    title: id,
    artist,
    album: "Album",
    duration,
    cover: "",
    ...(playable ? { url: `/audio/${id}.mp3` } : {}),
  });
  const tracks = [
    source("a-third", "Aylin", 30),
    ...Array.from({ length: 5 }, (_, index) => source(`other-${index}`, `Other ${index}`, 50)),
    source("a-second", "Aylin", 30),
    source("a-top", "Aylin", 25, false),
    source("a-fourth", "Aylin", 30),
  ];
  const counts: Array<readonly [string, number]> = [
    ["a-top", 12],
    ["a-second", 11],
    ["a-third", 10],
    ["a-fourth", 9],
    ...Array.from({ length: 5 }, (_, index) => [`other-${index}`, 10] as const),
  ];
  const history = Object.fromEntries(counts.map(([id, count]) => [id, { count, lastPlayed: played }]));
  const stats = computeWrappedStats({ year: 2026, tracks, history });

  expect(stats.topArtists[0]?.name).toBe("Aylin");
  expect(stats.topTracks.some((row) => row.artist === "Aylin")).toBe(false);
  expect(stats.topArtists[0]?.rankedTrackIds).toEqual(["a-top", "a-second", "a-third", "a-fourth"]);
  expect(buildWrappedAudioSlots(stats, tracks)[2]?.id).toBe("a-second");
});

test("W-16: NFC and NFD ids resolve to the exact artist track before fallbacks", () => {
  const nfcId = "download-ヴァンパイア";
  const nfdId = nfcId.normalize("NFD");
  const tracks = [
    { id: "other", title: "Other", artist: "Aylin", album: "One", duration: 180, cover: "", url: "/audio/other.mp3" },
    { id: nfdId, title: "Target", artist: "Aylin", album: "Two", duration: 180, cover: "", url: "/audio/target.mp3" },
  ];
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: { other: { count: 2, lastPlayed: new Date(2026, 11, 4).getTime() } },
  });
  stats.topTracks = [];
  stats.topArtists[0]!.topTrack!.id = nfcId;
  stats.topArtists[0]!.rankedTrackIds = [];

  expect(buildWrappedAudioSlots(stats, tracks)[2]?.id).toBe(nfdId);
});

test("W-16: an external id alias resolves to the exact local artist track", () => {
  const tracks = [
    { id: "other", title: "Other", artist: "Aylin", album: "One", duration: 180, cover: "", url: "/audio/other.mp3" },
    { id: "download-target", title: "Target", artist: "Aylin", album: "Two", duration: 180, cover: "", url: "/audio/target.mp3", externalId: "youtube-target" },
  ];
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: { other: { count: 2, lastPlayed: new Date(2026, 11, 4).getTime() } },
  });
  stats.topTracks = [];
  stats.topArtists[0]!.topTrack!.id = "youtube-target";
  stats.topArtists[0]!.rankedTrackIds = [];

  expect(buildWrappedAudioSlots(stats, tracks)[2]?.id).toBe("download-target");
});

test("W-16: a local file is preferred over the same track's stream URL", () => {
  const stream = { id: "youtube-target", title: "Target", artist: "Aylin", album: "Two", duration: 180, cover: "", url: "/api/stream?v=target" };
  const local = {
    id: "download-target",
    title: "Target",
    artist: "Aylin",
    album: "Two",
    duration: 180,
    cover: "",
    source: "local",
    objectUrl: "/audio/target.m4a",
    externalId: "youtube-target",
  };
  const tracks = [stream, local];
  const stats = computeWrappedStats({
    year: 2026,
    tracks,
    history: { "youtube-target": { count: 3, lastPlayed: new Date(2026, 11, 4).getTime() } },
  });
  stats.topTracks = [];
  stats.topArtists[0]!.topTrack!.id = "youtube-target";
  stats.topArtists[0]!.rankedTrackIds = [];

  const slot = buildWrappedAudioSlots(stats, tracks)[2];
  expect(slot?.id).toBe("download-target");
  expect(slot?.url).toBe("/audio/target.m4a");
});

test("A-WRAP-6: slide changes reuse the gesture-unlocked audio element", async () => {
  const first = audioTrack("first");
  primeWrappedAudio(first);
  const primed = FakeAudio.instances[0];
  const engine = new WrappedAudioEngine([first, audioTrack("second"), audioTrack("third")], () => {});

  await engine.play(0);
  clock.advance(600);
  const second = engine.play(1);
  clock.advance(400);
  await second;
  clock.advance(600);
  const third = engine.play(2);
  clock.advance(400);
  await third;
  clock.advance(600);

  expect(FakeAudio.instances).toHaveLength(1);
  expect(FakeAudio.instances[0]).toBe(primed);
  expect(primed.src).toBe("http://wrapped.test/audio/third.mp3");
  expect(primed.paused).toBe(false);
  engine.close();
});

test("A-WRAP-7: a silent slide clears sound without discarding the unlocked element", async () => {
  const first = audioTrack("first");
  primeWrappedAudio(first);
  const primed = FakeAudio.instances[0];
  const engine = new WrappedAudioEngine([first, null, audioTrack("third")], () => {});

  await engine.play(0);
  const silent = engine.play(1);
  clock.advance(400);
  await silent;
  expect(primed.paused).toBe(true);
  expect(primed.src).toBe("");
  const third = engine.play(2);
  clock.advance(400);
  await third;

  expect(FakeAudio.instances).toHaveLength(1);
  expect(FakeAudio.instances[0]).toBe(primed);
  expect(primed.src).toBe("http://wrapped.test/audio/third.mp3");
  expect(primed.paused).toBe(false);
  engine.close();
});

test("A-WRAP-8: an artist media error advances to the next ranked backup on the same element", async () => {
  const states: WrappedAudioState[] = [];
  const broken = { ...audioTrack("broken"), backupTracks: [audioTrack("working")] };
  const engine = new WrappedAudioEngine([broken], (state) => states.push(state));
  FakeAudio.nextPlayError = new Error("media load failed");

  await engine.play(0);
  clock.advance(600);

  expect(FakeAudio.instances).toHaveLength(1);
  expect(FakeAudio.instances[0].src).toBe("http://wrapped.test/audio/working.mp3");
  expect(FakeAudio.instances[0].paused).toBe(false);
  expect(states.at(-1)).toMatchObject({ track: { id: "working" }, blocked: false });
  engine.close();
});

test("A-WRAP-9: autoplay refusal does not disguise itself as a media error or skip tracks", async () => {
  const states: WrappedAudioState[] = [];
  const blocked = { ...audioTrack("blocked"), backupTracks: [audioTrack("other")] };
  const engine = new WrappedAudioEngine([blocked], (state) => states.push(state));
  FakeAudio.nextPlayError = Object.assign(new Error("gesture required"), { name: "NotAllowedError" });

  await engine.play(0);

  expect(FakeAudio.instances).toHaveLength(1);
  expect(FakeAudio.instances[0].src).toBe("http://wrapped.test/audio/blocked.mp3");
  expect(states.at(-1)).toMatchObject({ track: { id: "blocked" }, blocked: true });
  engine.close();
});
