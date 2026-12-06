import { test, expect } from "@playwright/test";
import {
  cancelAllFormatWork,
  enqueueFormatProbes,
  formatQueueKeys,
  formatQueueSize,
  readFormatQueueResult,
  resetFormatQueue,
} from "../src/lib/format-queue";
import { beginPlaybackResolve, resetPlaybackPriority } from "../src/lib/playback-priority";
import { buildFormatCacheKey, type AudioFormatTarget } from "../src/lib/audio-format";
import { mergeFormatInfo, storeFormatInfo, type FormatInfo } from "../src/lib/format-info-cache";

const targets: AudioFormatTarget[] = Array.from({ length: 13 }, (_, index) => ({
  id: `youtube-row-${index}`,
  source: "youtube",
  videoId: index === 0 ? "first" : `row-${index}`,
}));

async function drain() {
  for (let index = 0; index < 200; index++) {
    if (formatQueueSize() === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("format queue did not drain");
}

test.beforeEach(() => {
  resetFormatQueue();
  let call = 0;
  globalThis.fetch = (async () => {
    call += 1;
    if (call === 1) {
      return new Response(JSON.stringify({ codec: "opus", bitrate: null, ext: "webm", sampleRate: null }), { status: 200 });
    }
    const key = call <= 14 ? call - 2 : call - 15;
    const bitrate = key === 0 ? 138 : 100 + key;
    return new Response(JSON.stringify({ codec: "opus", bitrate, ext: "webm", sampleRate: 48000 }), { status: 200 });
  }) as typeof fetch;
});

test.afterEach(() => {
  resetFormatQueue();
  resetPlaybackPriority();
});

test("a remembered null result does not lock a 13-row batch", async () => {
  const key = buildFormatCacheKey("opus", targets[0]);
  const first = await new Promise<FormatInfo | null>((resolve) => {
    enqueueFormatProbes([targets[0]], "opus", (_key, info) => resolve(info));
  });
  expect(first?.bitrate).toBeNull();
  expect(readFormatQueueResult(key)?.bitrate).toBeNull();

  const answered: Record<string, FormatInfo | null> = {};
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("batch locked")), 2_000);
    enqueueFormatProbes(targets, "opus", (key, info) => {
      answered[key] = info;
      if (Object.keys(answered).length === targets.length) {
        clearTimeout(timer);
        resolve();
      }
    });
    void drain().catch(reject);
  });
  expect(Object.keys(answered)).toHaveLength(13);
  expect(answered[buildFormatCacheKey("opus", targets[0])]?.bitrate).toBe(138);
  expect(answered[buildFormatCacheKey("opus", targets[12])]?.bitrate).toBe(112);
});

test("a codec-only answer cannot erase a measured bitrate", () => {
  const key = "opus:youtube-row-0";
  const measured: FormatInfo = { codec: "opus", bitrate: 138, ext: "webm", sampleRate: 48000 };
  const codecOnly: FormatInfo = { codec: "opus", bitrate: null, ext: "webm", sampleRate: 48000 };
  expect(mergeFormatInfo({ [key]: measured }, key, codecOnly)).toEqual({ [key]: measured });
});

test("a codec-only result is not persisted in localStorage", () => {
  const values = new Map<string, string>();
  const previous = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    },
  } as unknown as Window & typeof globalThis;
  try {
    const codecOnly: FormatInfo = { codec: "opus", bitrate: null, ext: "webm", sampleRate: 48000 };
    expect(storeFormatInfo("opus:youtube-row-0", codecOnly)).toBe(false);
    expect(values.size).toBe(0);
  } finally {
    globalThis.window = previous;
  }
});

test("re-enqueue keeps the caller's visible order for existing and new keys", () => {
  const release = beginPlaybackResolve();
  try {
    const a = { id: "a", source: "youtube" as const, videoId: "aaaaaaaaaaa" };
    const b = { id: "b", source: "youtube" as const, videoId: "bbbbbbbbbbb" };
    const c = { id: "c", source: "youtube" as const, videoId: "ccccccccccc" };
    const x = { id: "x", source: "youtube" as const, videoId: "xxxxxxxxxxx" };
    enqueueFormatProbes([a, b, c], "opus", () => {});
    enqueueFormatProbes([b, x, c], "opus", () => {});

    expect(formatQueueKeys()).toEqual(
      [b, x, c].map((target) => buildFormatCacheKey("opus", target)),
    );
  } finally {
    release();
    cancelAllFormatWork();
  }
});

test("a subscriber registered after cancel is not dropped by the aborted run", async () => {
  const release = beginPlaybackResolve();
  const target = { id: "a", source: "youtube" as const, videoId: "aaaaaaaaaaa" };
  const key = buildFormatCacheKey("opus", target);
  const calls: string[] = [];
  enqueueFormatProbes([target], "opus", () => calls.push("old"));
  await Promise.resolve();
  cancelAllFormatWork();
  enqueueFormatProbes([target], "opus", (answered) => {
    if (answered === key) calls.push("new");
  });
  release();

  for (let index = 0; index < 50 && calls.length === 0; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(calls).toEqual(["new"]);
  cancelAllFormatWork();
});
