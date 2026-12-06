import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import { detectContentBounds } from "../src/lib/cover-trim";
import {
  enrichWrappedMeta,
  fetchItunesMeta,
  parseItunesSearch,
  readMetaCache,
  setMetaCacheEntry,
  wrappedMetaKey,
} from "../src/lib/wrapped-meta";
import {
  parseWrappedMetaEnabled,
  readWrappedMetaEnabled,
  writeWrappedMetaEnabled,
  WRAPPED_META_ENABLED_STORAGE_KEY,
} from "../src/lib/wrapped-meta-settings";
import { MESSAGES } from "../src/lib/i18n";
import type { WrappedSourceTrack } from "../src/lib/wrapped";

const NOW = Date.UTC(2026, 11, 3);

function sourceTrack(id: string, artist = "Aylin", title = "Gece"): WrappedSourceTrack {
  return { id, artist, title, album: "Yerel", cover: "/covers/demo-01.svg", duration: 180 };
}

function jsonResponse(results: unknown[]): Response {
  return new Response(JSON.stringify({ resultCount: results.length, results }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function itunesResult(artistName: string, trackName: string, collectionName: string) {
  return {
    artistName,
    trackName,
    collectionName,
    primaryGenreName: "Turkish Pop",
    releaseDate: "1998-04-01T00:00:00Z",
    artworkUrl100: "https://is1.mzstatic.com/image/100x100bb.jpg",
  };
}

test("W-14: iTunes skips a wrong first result and validates normalized artist and title", () => {
  const payload = {
    results: [
      itunesResult("Karaoke Allstars", "Gece", "Karaoke Hits"),
      itunesResult("AYLİN", "Gece (2020 Remaster)", "Neon"),
    ],
  };

  expect(parseItunesSearch(payload, { artist: "Aylin", title: "Gece" })?.album).toBe("Neon");
  expect(parseItunesSearch({ results: [payload.results[0]] }, { artist: "Aylin", title: "Gece" })).toBeNull();
  expect(parseItunesSearch(payload, { artist: "Aylin", title: "Başka Şarkı" })).toBeNull();
});

test("W-14: collaboration credits stay compatible without accepting a featured artist as the primary", () => {
  const duet = { results: [itunesResult("Tarkan", "Şarkı (feat. Sezen Aksu)", "Duet")] };
  expect(parseItunesSearch(duet, { artist: "Tarkan, Sezen Aksu", title: "Şarkı" })?.album).toBe("Duet");

  const feature = { results: [itunesResult("Bora feat. Aylin", "Gece", "Wrong Primary")] };
  expect(parseItunesSearch(feature, { artist: "Aylin", title: "Gece" })).toBeNull();
});

test("W-14: an empty artist never accepts a same-title result from another artist", async () => {
  const payload = { results: [itunesResult("Bambaşka Sanatçı", "Gece", "Wrong Album")] };

  expect(parseItunesSearch(payload, { artist: "", title: "Gece" })).toBeNull();
  expect(parseItunesSearch(payload, { artist: "   ", title: "Gece" })).toBeNull();

  const enriched = await enrichWrappedMeta([sourceTrack("a", "", "Gece")], {
    cache: readMetaCache(null),
    fetcher: async () => jsonResponse(payload.results),
    now: NOW,
  });
  expect(enriched.meta).toEqual({});
});

test("W-22: a definitive empty result is cached for 90 days and survives serialization", async () => {
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return jsonResponse([]);
  };
  const first = await enrichWrappedMeta([sourceTrack("a")], {
    cache: readMetaCache(null),
    fetcher,
    now: NOW,
  });
  const key = wrappedMetaKey("Aylin", "Gece");
  expect(first.cache.entries[key]).toEqual({ meta: null, fetchedAt: NOW });

  const restored = readMetaCache(JSON.stringify(first.cache), NOW);
  const second = await enrichWrappedMeta([sourceTrack("a")], { cache: restored, fetcher, now: NOW + 1000 });
  expect(calls).toBe(1);
  expect(second.meta).toEqual({});

  const expired = await enrichWrappedMeta([sourceTrack("a")], {
    cache: restored,
    fetcher,
    now: NOW + 90 * 24 * 60 * 60 * 1000,
  });
  expect(calls).toBe(2);
  expect(expired.cache.entries[key]?.fetchedAt).toBe(NOW + 90 * 24 * 60 * 60 * 1000);
});

test("W-22: HTTP errors and timeouts remain retryable instead of becoming negative cache entries", async () => {
  let httpCalls = 0;
  const httpFetcher = async () => {
    httpCalls += 1;
    return new Response("busy", { status: 503 });
  };
  const first = await enrichWrappedMeta([sourceTrack("a")], {
    cache: readMetaCache(null), fetcher: httpFetcher, now: NOW,
  });
  const second = await enrichWrappedMeta([sourceTrack("a")], {
    cache: first.cache, fetcher: httpFetcher, now: NOW + 1000,
  });
  expect(httpCalls).toBe(2);
  expect(second.cache.entries).toEqual({});

  let timeoutCalls = 0;
  const timeoutFetcher = async (_url: RequestInfo | URL, init?: RequestInit) => {
    timeoutCalls += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("timeout", "AbortError")), { once: true });
    });
  };
  const timedOut = await enrichWrappedMeta([sourceTrack("a")], {
    cache: readMetaCache(null), fetcher: timeoutFetcher, timeoutMs: 5, now: NOW,
  });
  expect(timeoutCalls).toBe(1);
  expect(timedOut.cache.entries).toEqual({});
});

test("W-22: refreshed entries move to MRU and a newly inserted entry is not immediately evicted", () => {
  let cache = readMetaCache(null);
  for (let index = 0; index < 500; index += 1) {
    cache = setMetaCacheEntry(cache, `key-${index}`, { genre: "Pop" }, NOW + index);
  }
  cache = setMetaCacheEntry(cache, "key-0", { genre: "Rock" }, NOW + 1000);
  cache = setMetaCacheEntry(cache, "key-500", { genre: "Jazz" }, NOW + 1001);

  expect(Object.keys(cache.entries)).toHaveLength(500);
  expect(cache.entries["key-0"]?.meta).toEqual({ genre: "Rock" });
  expect(cache.entries["key-500"]?.meta).toEqual({ genre: "Jazz" });
  expect(cache.entries["key-1"]).toBeUndefined();
});

test("D2-5: duplicate ids share one lookup and one cache entry", async () => {
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return jsonResponse([itunesResult("Aylin", "Gece", "Neon")]);
  };
  const enriched = await enrichWrappedMeta([sourceTrack("a"), sourceTrack("b")], {
    cache: readMetaCache(null), fetcher, now: NOW, concurrency: 3,
  });

  expect(calls).toBe(1);
  expect(enriched.meta.a?.album).toBe("Neon");
  expect(enriched.meta.b?.album).toBe("Neon");
  expect(Object.keys(enriched.cache.entries)).toHaveLength(1);
});

test("D2-2: abort reaches the request and preserves retryability", async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  const fetcher = async (_url: RequestInfo | URL, init?: RequestInit) => {
    requestSignal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
    });
  };
  const pending = enrichWrappedMeta([sourceTrack("a")], {
    cache: readMetaCache(null), fetcher, signal: controller.signal, now: NOW,
  });
  controller.abort();
  const result = await pending;

  expect(requestSignal?.aborted).toBe(true);
  expect(result.meta).toEqual({});
  expect(result.cache.entries).toEqual({});
});

test("D2-6: query truncation never splits an emoji surrogate pair", async () => {
  let requestedUrl = "";
  const fetcher = async (url: RequestInfo | URL) => {
    requestedUrl = String(url);
    return jsonResponse([]);
  };
  await fetchItunesMeta({ artist: `${"a".repeat(179)}😀`, title: "x" }, { fetcher });

  expect(requestedUrl).not.toBe("");
  const term = new URL(requestedUrl).searchParams.get("term") ?? "";
  const finalCodeUnit = term.charCodeAt(term.length - 1);
  expect(finalCodeUnit < 0xd800 || finalCodeUnit > 0xdbff).toBe(true);
});

test("W-23: trimming is abandoned when either dimension loses more than half", () => {
  const width = 100;
  const height = 100;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const bright = x < 40;
      data[index] = bright ? 240 : 0;
      data[index + 1] = bright ? 240 : 0;
      data[index + 2] = bright ? 240 : 0;
      data[index + 3] = 255;
    }
  }

  expect(detectContentBounds(data, width, height)).toBeNull();
});

type CanvasTestModule = {
  renderWrappedCard: (stage: HTMLElement, slide: 2 | 3 | 4 | 5 | 6) => Promise<Blob>;
  saveWrappedCard: (
    stage: HTMLElement | null,
    slide: 2 | 3 | 4 | 5 | 6,
    stats: { year: number },
    t: { wrapped: { summaryTitle: (p: { year: number }) => string } },
  ) => Promise<void>;
};

type CaptureResult = { errors: number; coverSrc: string };

const CANVAS_COMMON_JS = ts.transpileModule(
  fs.readFileSync(path.resolve(__dirname, "../src/lib/wrapped-canvas.ts"), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

const CAPTURE_STUB = Buffer.from(`
  window.htmlToImage = {
    toBlob: async (target) => {
      parent.__wrappedCaptureTest = {
        errors: target.querySelectorAll(".wrapped-error").length,
        coverSrc: target.querySelector(".wrapped-cover img")?.getAttribute("src") || ""
      };
      return new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    }
  };
`).toString("base64");

async function installCanvasModule(page: Page): Promise<void> {
  await page.evaluate(({ commonJs, captureStub }) => {
    const exports: Record<string, unknown> = {};
    const require = (id: string) => {
      if (id === "./update") return { readDesktopMarker: () => null };
      if (id === "./html-to-image-source") return { HTML_TO_IMAGE_SOURCE: captureStub };
      if (id === "@capacitor/core") {
        return {
          Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
          registerPlugin: () => ({ saveWrappedImage: async () => undefined }),
        };
      }
      throw new Error(`Unexpected module: ${id}`);
    };
    new Function("exports", "require", commonJs)(exports, require);
    (window as unknown as { __wrappedCanvasTest: CanvasTestModule }).__wrappedCanvasTest = exports as CanvasTestModule;
  }, { commonJs: CANVAS_COMMON_JS, captureStub: CAPTURE_STUB });
}

function stageHtml(): string {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#ff00ff"/></svg>';
  const cover = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  return `<div class="wrapped-stage" id="stage">
    <p class="wrapped-error">Eski hata</p>
    <section class="wrapped-slide" data-testid="wrapped-slide-2">
      <span class="wrapped-cover"><img src="${cover}" alt=""></span>
    </section>
  </div>`;
}

test("D4-1/C4-1/C4-2: browser capture rasterizes SVG, removes errors and cleans its iframe", async ({ page }) => {
  await page.setContent(stageHtml());
  await installCanvasModule(page);
  const result = await page.evaluate(async () => {
    const module = (window as unknown as { __wrappedCanvasTest: CanvasTestModule }).__wrappedCanvasTest;
    const stage = document.querySelector<HTMLElement>("#stage")!;
    const blob = await module.renderWrappedCard(stage, 2);
    return {
      blobSize: blob.size,
      capture: (window as unknown as { __wrappedCaptureTest?: CaptureResult }).__wrappedCaptureTest,
      frames: document.querySelectorAll("iframe").length,
    };
  });

  expect(result.blobSize).toBe(3);
  expect(result.capture?.errors).toBe(0);
  expect(result.capture?.coverSrc).toMatch(/^data:image\/png;base64,/);
  expect(result.frames).toBe(0);
});

test("W-21: iframe-load timeout rejects and leaves no capture iframe behind", async ({ page }) => {
  await page.setContent(stageHtml());
  await installCanvasModule(page);
  const result = await page.evaluate(async () => {
    const nativeSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 20_000) {
        queueMicrotask(() => {
          if (typeof handler === "function") handler(...args);
        });
        return 987_654;
      }
      return nativeSetTimeout(handler, timeout, ...args);
    }) as typeof window.setTimeout;
    const module = (window as unknown as { __wrappedCanvasTest: CanvasTestModule }).__wrappedCanvasTest;
    let message = "";
    try {
      await module.renderWrappedCard(document.querySelector<HTMLElement>("#stage")!, 2);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    return { message, frames: document.querySelectorAll("iframe").length };
  });

  expect(result.message).toBe("Wrapped capture timed out.");
  expect(result.frames).toBe(0);
});

test("C4-3: cancelling mobile share does not trigger an unsolicited download", async ({ page }) => {
  await page.setContent(stageHtml());
  await installCanvasModule(page);
  const result = await page.evaluate(async () => {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: true }) });
    Object.defineProperty(navigator, "canShare", { configurable: true, value: () => true });
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: () => Promise.reject(new DOMException("cancelled", "AbortError")),
    });
    let downloads = 0;
    HTMLAnchorElement.prototype.click = function click() {
      if (this.download) downloads += 1;
    };
    const module = (window as unknown as { __wrappedCanvasTest: CanvasTestModule }).__wrappedCanvasTest;
    await module.saveWrappedCard(
      document.querySelector<HTMLElement>("#stage"),
      2,
      { year: 2026 },
      { wrapped: { summaryTitle: () => "Wrapped" } },
    );
    return { downloads, frames: document.querySelectorAll("iframe").length };
  });

  expect(result.downloads).toBe(0);
  expect(result.frames).toBe(0);
});

function withFakeLocalStorage(run: (store: Map<string, string>) => Promise<void>): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
      },
    },
  });
  return run(store).finally(() => {
    // Restore the legacy default for any later test in this worker.
    writeWrappedMetaEnabled(true);
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  });
}

test("W-24: enrichment defaults to existing behavior and corrupt values fail open", () => {
  expect(parseWrappedMetaEnabled(null)).toBe(true);
  expect(parseWrappedMetaEnabled("1")).toBe(true);
  expect(parseWrappedMetaEnabled("true")).toBe(true);
  expect(parseWrappedMetaEnabled("0")).toBe(false);
  expect(parseWrappedMetaEnabled("false")).toBe(false);
  expect(parseWrappedMetaEnabled("unexpected")).toBe(true);
});

test("W-24: persisted opt-out prevents both enrichment and direct iTunes fetches", async () => {
  await withFakeLocalStorage(async () => {
    expect(readWrappedMetaEnabled()).toBe(true);
    expect(writeWrappedMetaEnabled(false)).toBe(true);
    expect(readWrappedMetaEnabled()).toBe(false);

    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return jsonResponse([itunesResult("Aylin", "Gece", "Neon")]);
    };
    const enriched = await enrichWrappedMeta([sourceTrack("a")], {
      cache: readMetaCache(null),
      fetcher,
      now: NOW,
    });

    expect(calls).toBe(0);
    expect(enriched.meta).toEqual({});
    expect(enriched.cache.entries).toEqual({});

    const direct = await fetchItunesMeta({ artist: "Aylin", title: "Gece" }, { fetcher });
    expect(direct).toBeNull();
    expect(calls).toBe(0);
  });
});

test("W-24: persisted enabled setting still enriches and fetches", async () => {
  await withFakeLocalStorage(async (store) => {
    store.set(WRAPPED_META_ENABLED_STORAGE_KEY, "1");
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return jsonResponse([itunesResult("Aylin", "Gece", "Neon")]);
    };

    const enriched = await enrichWrappedMeta([sourceTrack("a")], {
      cache: readMetaCache(null),
      fetcher,
      now: NOW,
    });

    expect(calls).toBe(1);
    expect(enriched.meta.a?.album).toBe("Neon");

    const direct = await fetchItunesMeta({ artist: "Aylin", title: "Gece" }, { fetcher });
    expect(direct?.album).toBe("Neon");
    expect(calls).toBe(2);
  });
});

test("W-24: an explicit enabled:false gate never touches the network", async () => {
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return jsonResponse([itunesResult("Aylin", "Gece", "Neon")]);
  };
  const result = await enrichWrappedMeta([sourceTrack("a")], {
    cache: readMetaCache(null),
    fetcher,
    now: NOW,
    enabled: false,
  });

  expect(calls).toBe(0);
  expect(result.meta).toEqual({});
});

test("W-24: Wrapped privacy and notice copy exists in TR, EN and AZ", () => {
  for (const locale of ["tr", "en", "az"] as const) {
    const settings = MESSAGES[locale].settings;
    expect(settings.wrappedMetaTitle.length).toBeGreaterThan(0);
    expect(settings.wrappedMetaDescription.length).toBeGreaterThan(0);
    expect(settings.wrappedMetaToggle.length).toBeGreaterThan(0);
    expect(settings.wrappedMetaOn.length).toBeGreaterThan(0);
    expect(settings.wrappedMetaOff.length).toBeGreaterThan(0);

    const wrapped = MESSAGES[locale].wrapped;
    expect(wrapped.metaNoticeTitle.length).toBeGreaterThan(0);
    expect(wrapped.metaNoticeBody.length).toBeGreaterThan(0);
    expect(wrapped.metaNoticeDismiss.length).toBeGreaterThan(0);
  }
});
