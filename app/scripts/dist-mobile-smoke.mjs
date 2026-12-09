import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist-mobile");
const port = Number(process.env.TURKIFY_SMOKE_PORT ?? 3412);
const width = Number(process.env.TURKIFY_SMOKE_WIDTH ?? 390);
const height = Number(process.env.TURKIFY_SMOKE_HEIGHT ?? 844);
const baseUrl = `http://127.0.0.1:${port}`;

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".ico": "image/x-icon",
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", baseUrl);
  let file = path.join(dist, decodeURIComponent(url.pathname));
  if (url.pathname === "/" || !path.extname(file)) file = path.join(dist, "index.html");
  if (!file.startsWith(dist)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (error, data) => {
    if (error) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": mime[path.extname(file)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(data);
  });
});

const libraryState = {
  likedIds: ["download-smoke-alpha"],
  playlists: [],
  removedTrackIds: [],
  externalTracks: [],
};
const media = [
  {
    fileName: "Alpha.m4a",
    title: "Alpha",
    artist: "Alpha Artist",
    album: "Smoke",
    duration: 180,
    size: 4096,
    modifiedAt: 1000,
    libraryId: "smoke-alpha",
  },
  {
    fileName: "Beta.m4a",
    title: "Beta",
    artist: "Beta Artist",
    album: "Smoke",
    duration: 200,
    size: 4096,
    modifiedAt: 999,
    libraryId: "smoke-beta",
  },
];
let revision = 4;
const nativeCalls = [];
const libraryWrites = [];

function nativeResponse(options) {
  const url = new URL(options.url, baseUrl);
  const route = url.pathname;
  nativeCalls.push(`${options.method} ${route}`);
  if (route === "/api/library" && options.method === "GET") {
    return { status: 200, body: JSON.stringify({ state: libraryState, revision, exists: true }) };
  }
  if (route === "/api/library" && options.method === "PUT") {
    const body = JSON.parse(options.body || "{}");
    revision += 1;
    libraryWrites.push({ revision, baseRevision: body.baseRevision, state: body.state });
    return {
      status: 200,
      body: JSON.stringify({ state: body.state ?? libraryState, revision, exists: true }),
    };
  }
  if (route === "/api/media/list") return { status: 200, body: JSON.stringify(media) };
  if (route === "/api/system-insets") return { status: 200, body: JSON.stringify({ navigationBottom: 0 }) };
  if (route === "/api/device-keys") return { status: 200, body: JSON.stringify({ bundle: null }) };
  if (route === "/api/spotify/similar") {
    return { status: 200, body: JSON.stringify({ results: [], relatedArtists: [] }) };
  }
  if (route === "/api/suggest") return { status: 200, body: JSON.stringify({ suggestions: [] }) };
  if (route === "/api/search") {
    return {
      status: 200,
      body: JSON.stringify({
        source: "mixed",
        query: url.searchParams.get("q") ?? "",
        results: [],
        warnings: [],
      }),
    };
  }
  if (route === "/api/media") {
    return { status: 200, headers: { "Content-Type": "audio/mp4" }, body: "" };
  }
  return { status: 200, body: "{}" };
}

await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width, height }, hasTouch: true });
const errors = [];
page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(`console: ${message.text()}`);
});

await page.addInitScript(() => {
  localStorage.clear();
  localStorage.setItem("turkify:locale:v1", "tr");
  const nativeRequest = (options) => Promise.resolve(window.__smokeNative(options));
  window.androidBridge = {};
  window.Capacitor = {
    PluginHeaders: [{ name: "Turkify", methods: [{ name: "request", rtype: "promise" }] }],
    nativePromise: (_plugin, _method, options) => nativeRequest(options),
  };
  window.__turkifyUiNative = {
    status: () => JSON.stringify({ locked: false, version: "1.6.5" }),
  };

  class FakeAudio extends EventTarget {
    paused = true;
    ended = false;
    seeking = false;
    readyState = 4;
    duration = 180;
    currentTime = 0;
    volume = 0.9;
    muted = false;
    playbackRate = 1;
    preservesPitch = true;
    error = null;
    currentSrc = "";
    source = "";
    get src() { return this.source; }
    set src(value) {
      this.source = value;
      this.currentSrc = new URL(value, window.location.href).href;
    }
    getAttribute(name) { return name === "src" && this.source ? this.source : null; }
    removeAttribute(name) {
      if (name !== "src") return;
      this.source = "";
      this.currentSrc = "";
    }
    load() {
      if (this.source) queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
    }
    play() {
      this.paused = false;
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    }
    pause() {
      if (this.paused) return;
      this.paused = true;
      this.dispatchEvent(new Event("pause"));
    }
  }
  Object.defineProperty(window, "Audio", { configurable: true, value: FakeAudio });
});

// Bridge the page's native calls back to this Node process.
await page.exposeFunction("__smokeNative", (options) => nativeResponse(options));

async function expectNoHorizontalOverflow(label) {
  const widths = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    widths.scrollWidth <= widths.innerWidth,
    `${label}: scrollWidth ${widths.scrollWidth} > innerWidth ${widths.innerWidth}`,
  );
  const alerts = await page.getByRole("alert").allInnerTexts();
  assert.ok(
    !alerts.some((text) => /kütüphane|kaydedilemedi/i.test(text)),
    `${label}: red library banner is visible: ${alerts.join(" | ")}`,
  );
}

try {
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Ana Sayfa" }).waitFor({ timeout: 30_000 });
  await expectNoHorizontalOverflow("home");

  for (const label of ["Ara", "Kitaplığım", "Video", "Ayarlar", "Ana Sayfa"]) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.waitForTimeout(400);
    await expectNoHorizontalOverflow(label);
  }

  // A like change must round-trip through the native library contract; the
  // old revisionless native answer made the save effect show the red banner.
  await page.getByRole("button", { name: "Kitaplığım", exact: true }).click();
  await page.getByRole("button", { name: /Alpha.*beğen/i }).first().click();
  await page.waitForTimeout(1200);
  assert.ok(libraryWrites.length > 0, "the library change reached the native PUT");
  assert.equal(libraryWrites[0].baseRevision, 4);
  assert.equal(libraryWrites[0].revision, 5);

  // Play the first library row; the native vault must not show a second gate.
  await page.getByRole("button", { name: "Kitaplığım", exact: true }).click();
  await page.getByRole("button", { name: /Alpha/ }).first().click();
  await page.getByRole("button", { name: "Duraklat", exact: true }).waitFor({ timeout: 10_000 });

  const controls = [
    page.getByRole("button", { name: "Remix ayarları" }),
    page.getByRole("button", { name: /^Karıştırma / }),
    page.getByRole("button", { name: "Önceki parça" }),
    page.getByRole("button", { name: "Duraklat", exact: true }),
    page.getByRole("button", { name: "Sonraki parça" }),
    page.getByRole("button", { name: /^Döngü / }),
    page.getByRole("button", { name: "Parça seçenekleri" }),
  ];
  const centers = [];
  for (const control of controls) {
    const box = await control.boundingBox();
    assert.ok(box, "control has a box");
    assert.ok(box.width >= 44 && box.height >= 44, `touch target ${box.width}x${box.height}`);
    centers.push(Math.round(box.y + box.height / 2));
  }
  assert.equal(new Set(centers).size, 1, `mini player wrapped: ${centers.join(", ")}`);
  await expectNoHorizontalOverflow("player");

  assert.deepEqual(errors, [], `browser errors:\n${errors.join("\n")}`);
  assert.ok(nativeCalls.some((call) => call === "GET /api/library"));
  assert.ok(nativeCalls.some((call) => call === "GET /api/media/list"));
  console.log(JSON.stringify({
    ok: true,
    port,
    viewport: { width, height },
    nativeCalls: nativeCalls.length,
    miniPlayerCenters: centers,
    errors,
  }, null, 2));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
