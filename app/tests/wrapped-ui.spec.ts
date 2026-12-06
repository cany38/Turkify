import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

import { markDesktop } from "./update-fixtures";

const APP_URL = process.env.TURKIFY_TEST_URL ?? `http://127.0.0.1:${process.env.TURKIFY_TEST_PORT ?? "3404"}`;
const SCREENSHOTS = path.resolve(__dirname, "../../../docs/plans/r12-screenshots");
const DECEMBER = new Date("2026-12-15T20:30:00");
const JANUARY = new Date("2027-01-01T00:05:00");

const TRACKS = [
  ["gece.mp3", "Gece", "Aylin", "Neon", 220],
  ["sokak.mp3", "Sokak", "Bora", "Beton", 200],
  ["yaz.mp3", "Yaz", "Ceren", "Sahil", 210],
  ["neon.mp3", "Neon", "Aylin", "Neon", 180],
  ["dalga.mp3", "Dalga", "Deniz", "Mavi", 240],
  ["iz.mp3", "İz", "Efe", "Toz", 195],
  ["kule.mp3", "Kule", "Aylin", "Neon", 205],
  ["sabah.mp3", "Sabah", "Ceren", "Sahil", 188],
] as const;

const HISTORY = Object.fromEntries(TRACKS.map(([file], index) => [
  `disk-${file}`,
  { count: 23 - index * 2, lastPlayed: new Date(2026, 11, 10 - index, 21 + (index % 3)).getTime() },
]));

function mediaList() {
  return TRACKS.map(([fileName, title, artist, album, duration], index) => ({
    fileName,
    title,
    artist,
    album,
    duration,
    size: 2_000_000 + index,
    modifiedAt: Date.now() - index * 1_000,
  }));
}

async function mockLibrary(page: Page, metadata = true) {
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: mediaList() }));
  await page.route("**/api/media?f=*.mp3", (route) => route.fulfill({ status: 204 }));
  await page.route("**/api/device-keys?pulled=1", (route) => route.fulfill({ status: 200, json: { bundle: null } }));
  await page.route("**/api/library", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        json: {
          state: { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] },
          revision: 1,
        },
      });
      return;
    }
    await route.fulfill({ status: 200, json: { state: null, revision: 2 } });
  });
  await page.route("https://itunes.apple.com/**", async (route) => {
    if (!metadata) {
      await route.fulfill({ status: 200, json: { resultCount: 0, results: [] } });
      return;
    }
    const term = new URL(route.request().url()).searchParams.get("term") ?? "";
    const [artistName = "", ...titleParts] = term.split(" ");
    const trackName = titleParts.join(" ") || term;
    await route.fulfill({
      status: 200,
      json: {
        resultCount: 1,
        results: [{
          artistName,
          trackName,
          primaryGenreName: term.includes("Bora") ? "Rock" : term.includes("Ceren") ? "Pop" : "Turkish Pop",
          releaseDate: term.includes("Bora") ? "1985-03-01T00:00:00Z" : term.includes("Ceren") ? "2003-06-01T00:00:00Z" : "1998-04-01T00:00:00Z",
          collectionName: term,
          artworkUrl100: `https://is1.mzstatic.com/image/${encodeURIComponent(term)}/100x100bb.jpg`,
        }],
      },
    });
  });
  await page.route("https://is1.mzstatic.com/**", (route) => route.fulfill({
    status: 200,
    contentType: "image/svg+xml",
    headers: { "access-control-allow-origin": "*" },
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#7b61ff"/><stop offset=".5" stop-color="#00e5ff"/><stop offset="1" stop-color="#ff6b9d"/></linearGradient></defs><rect width="600" height="600" fill="url(#g)"/><circle cx="300" cy="300" r="130" fill="rgba(11,11,15,.55)"/><path d="M286 225v120m0 0 66-22v-92" stroke="#fff" stroke-width="18" fill="none" stroke-linecap="round"/></svg>',
  }));
}

async function prepare(page: Page, when = DECEMBER, history = HISTORY, metadata = true) {
  fs.mkdirSync(SCREENSHOTS, { recursive: true });
  await page.clock.setFixedTime(when);
  await page.addInitScript(({ listening }) => {
    if (sessionStorage.getItem("turkify-r12-seeded")) return;
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "tr");
    localStorage.setItem("turkify:listening-history:v1", JSON.stringify(listening));
    Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: undefined });
    sessionStorage.setItem("turkify-r12-seeded", "1");
  }, { listening: history });
  await page.addInitScript(({ entries }) => {
    const host = window as Window & { __pwaSeeded?: boolean; __pwaSeedError?: string };
    host.__pwaSeeded = false;
    const request = indexedDB.open("turkify_pwa_audio", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("tracks")) {
        const store = db.createObjectStore("tracks", { keyPath: "id" });
        store.createIndex("fileName", "fileName", { unique: true });
        store.createIndex("modifiedAt", "modifiedAt");
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction("tracks", "readwrite");
      const store = transaction.objectStore("tracks");
      for (const [fileName, title, artist, album, duration] of entries) {
        store.put({
          id: `test-${fileName}`,
          fileName,
          blob: new Blob(["test"]),
          size: 1,
          modifiedAt: Date.now(),
          meta: { title, artist, album, duration },
        });
      }
      transaction.oncomplete = () => {
        host.__pwaSeeded = true;
        db.close();
      };
      transaction.onerror = () => {
        host.__pwaSeedError = String(transaction.error);
      };
    };
    request.onerror = () => {
      host.__pwaSeedError = String(request.error);
    };
  }, { entries: TRACKS });
  await mockLibrary(page, metadata);
  await page.goto(APP_URL);
  await page.waitForFunction(() => (window as Window & { __pwaSeeded?: boolean }).__pwaSeeded === true, null, { timeout: 30_000 });
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
}

async function openWrapped(page: Page, waitForTracks = true) {
  const entry = page.getByTestId("wrapped-entry");
  await expect(entry).toBeVisible({ timeout: 30_000 });
  if (waitForTracks) {
    // The PWA can expose the entry before the disk list has hydrated. Wait for
    // real metadata, not history-only fallback rows with zero duration/artist.
    await expect(page.getByRole("button", { name: /parçasını çal$/ }).first()).toBeVisible({ timeout: 30_000 });
  }
  await entry.click();
  await expect(page.getByRole("dialog", { name: "Turkify Wrapped yıllık özeti" })).toBeVisible();
}

test.use({ channel: "chromium", serviceWorkers: "block", viewport: { width: 1280, height: 900 } });

test("the December entry sits right of the greeting on desktop and mobile", async ({ page }) => {
  await prepare(page);
  const heading = page.getByRole("heading", { level: 1, name: "İyi akşamlar" });
  const entry = page.getByTestId("wrapped-entry");
  await expect(heading).toBeVisible({ timeout: 30_000 });
  await expect(entry).toBeVisible();

  const headingBox = await heading.boundingBox();
  const entryBox = await entry.boundingBox();
  expect(headingBox).not.toBeNull();
  expect(entryBox).not.toBeNull();
  expect(entryBox!.x).toBeGreaterThan(headingBox!.x + headingBox!.width - 2);
  expect(Math.abs((entryBox!.y + entryBox!.height / 2) - (headingBox!.y + headingBox!.height / 2))).toBeLessThan(14);
  await page.screenshot({ path: path.join(SCREENSHOTS, "00-home-button-desktop.png"), animations: "disabled" });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(entry).toBeVisible();
  const mobileHeading = await heading.boundingBox();
  const mobileEntry = await entry.boundingBox();
  expect(mobileEntry!.x).toBeGreaterThan(mobileHeading!.x + mobileHeading!.width - 2);
  expect(Math.abs((mobileEntry!.y + mobileEntry!.height / 2) - (mobileHeading!.y + mobileHeading!.height / 2))).toBeLessThan(14);
  expect(mobileEntry!.x + mobileEntry!.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: path.join(SCREENSHOTS, "00-home-button-mobile.png"), animations: "disabled" });

  await page.setViewportSize({ width: 360, height: 800 });
  const narrowHeading = await heading.boundingBox();
  const narrowEntry = await entry.boundingBox();
  expect(narrowEntry!.y).toBeLessThan(narrowHeading!.y + narrowHeading!.height);
  expect(narrowEntry!.y + narrowEntry!.height).toBeGreaterThan(narrowHeading!.y);
  expect(Math.abs((narrowEntry!.y + narrowEntry!.height / 2) - (narrowHeading!.y + narrowHeading!.height / 2))).toBeLessThan(14);
  expect(narrowEntry!.x + narrowEntry!.width).toBeLessThanOrEqual(360);
});

test("the intro prints the total as a grey day equivalent", async ({ page }) => {
  const heavy = Object.fromEntries(TRACKS.map(([file], index) => [
    `disk-${file}`,
    { count: 80 + index, lastPlayed: new Date(2026, 11, 10, 21).getTime() },
  ]));
  await prepare(page, DECEMBER, heavy);
  await openWrapped(page);
  const days = page.locator(".wrapped-total__days");
  await expect(days).toBeVisible();
  await expect(days).toHaveText(/≈ \d+ gün/);
  await expect(days).toHaveCSS("color", "rgba(255, 255, 255, 0.6)");
  const fontSize = await days.evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
  expect(fontSize).toBeGreaterThanOrEqual(14);
});

test("the story advances through six cards, saves a real PNG and switches language", async ({ page }) => {
  test.setTimeout(90_000);
  await prepare(page);
  await openWrapped(page);

  const names = ["01-intro", "02-age", "03-artist", "04-persona", "05-top3", "06-summary"];
  for (let index = 1; index <= 6; index += 1) {
    const slide = page.getByTestId(`wrapped-slide-${index}`);
    await expect(slide).toBeVisible();
    await expect(slide).toHaveAttribute("aria-hidden", "false");
    // The 48px entry transform settles with opacity; measure only after it lands.
    await expect(slide).toHaveCSS("opacity", "1");
    await expect(slide).toHaveCSS("transform", "none");
    if (index >= 2) await expect(page.getByTestId("wrapped-save-card")).toBeVisible();
    if (index === 1 || index === 2) {
      const centerpiece = page.locator(index === 1 ? ".wrapped-year" : ".wrapped-age__number");
      const box = await centerpiece.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(1280);
    }
    if (index === 3) {
      const cardBox = await page.locator(".wrapped-foil-card").boundingBox();
      const controlsBox = await page.locator(".wrapped-controls").boundingBox();
      expect(cardBox).not.toBeNull();
      expect(controlsBox).not.toBeNull();
      expect(cardBox!.y + cardBox!.height).toBeLessThanOrEqual(controlsBox!.y - 4);
    }
    if (index === 5) {
      const starts = await page.locator(".wrapped-top3__list strong").evaluateAll((nodes) =>
        nodes.map((node) => Math.round(node.getBoundingClientRect().left)),
      );
      expect(new Set(starts).size).toBe(1);
      await expect(page.locator(".wrapped-collage__tag")).toHaveText(["Sanatçı", "Şarkı", "Albüm"]);
      // The artist has another real cover, so that image replaces the repeated
      // song art instead of collapsing to an empty initial disc.
      await expect(page.locator(".wrapped-collage__artist")).toHaveCount(0);
      await expect(page.locator(".wrapped-collage__artist-photo img")).toBeVisible();
      await expect(page.locator(".wrapped-collage__album")).toHaveCount(1);
      await expect(page.locator(".wrapped-collage__cover")).toHaveCount(2);
      await expect(page.locator(".wrapped-collage__album-label")).toHaveCount(1);
      const collageCovers = await page.locator(".wrapped-collage img").evaluateAll((nodes) =>
        nodes.map((node) => (node as HTMLImageElement).src),
      );
      expect(collageCovers).toHaveLength(2);
      expect(collageCovers.every((src) => src.includes("600x600bb"))).toBe(true);
      const artistSrc = await page.locator(".wrapped-collage__artist-photo img").getAttribute("src");
      const songSrc = await page.locator(".wrapped-collage__card--song img").getAttribute("src");
      expect(artistSrc).not.toBe(songSrc);
      const cards = await page.locator(".wrapped-collage__card").evaluateAll((nodes) =>
        nodes.map((node) => node.getBoundingClientRect().bottom),
      );
      const controlsBox = await page.locator(".wrapped-controls").boundingBox();
      expect(controlsBox).not.toBeNull();
      expect(Math.max(...cards)).toBeLessThanOrEqual(controlsBox!.y - 4);
    }
    if (index === 6) {
      await expect(page.locator(".wrapped-summary__row-cover")).toHaveCount(10);
      await expect(page.locator(".wrapped-summary__row-cover img").first()).toHaveAttribute("src", /600x600bb/);
      await expect(page.locator(".wrapped-summary__metric")).toHaveCount(10);
      await expect(page.locator(".wrapped-summary__metric-main").first()).toContainText("dakika");
      await expect(page.locator(".wrapped-summary__row-sub").first()).toContainText("kez çalındı");
    }
    await page.screenshot({
      path: path.join(SCREENSHOTS, `${names[index - 1]}.png`),
      animations: "disabled",
    });
    if (index < 6) {
      await page.getByRole("button", { name: "Sonraki kart" }).click();
    }
  }

  await expect(page.getByText("2026 Özetin")).toBeVisible();
  await expect(page.getByText("Dinlenen Dakika")).toBeVisible();
  await expect(page.getByText("Turkish Pop").first()).toBeVisible();
  const audioControl = page.getByTestId("wrapped-mute");
  await expect(audioControl).toBeVisible();
  const audioLabel = await audioControl.getAttribute("aria-label");
  expect(["Çal", "Sesi kapat"]).toContain(audioLabel);
  if (audioLabel === "Sesi kapat") {
    await expect(page.getByTestId("wrapped-now-playing")).toContainText("♪");
  } else {
    await expect(page.getByTestId("wrapped-now-playing")).toHaveCount(0);
  }

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("wrapped-save-card").click(),
  ]);
  expect(download.suggestedFilename()).toBe("turkify-wrapped-2026-6.png");
  const savedPath = await download.path();
  expect(savedPath).not.toBeNull();
  const bytes = fs.readFileSync(savedPath!);
  expect(bytes.length).toBeGreaterThan(20 * 1024);
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  expect(bytes.readUInt32BE(16)).toBe(1080);
  expect(bytes.readUInt32BE(20)).toBe(1920);

  await page.getByRole("button", { name: "Wrapped’ı kapat" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  for (const [locale, entryName, heading] of [
    ["en", "Open your 2026 Wrapped", "Your Listening Age"],
    ["az", "2026 Wrapped illik xülasəsini aç", "Dinləmə Yaşın"],
  ] as const) {
    await page.evaluate((value) => localStorage.setItem("turkify:locale:v1", value), locale);
    await page.reload();
    await expect(page.getByRole("button", { name: entryName })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: entryName }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /^(Sonraki kart|Next card|Növbəti kart)$/ }).click();
    await expect(dialog.getByRole("heading", { name: heading })).toBeVisible();
    await dialog.getByRole("button", { name: /^(Wrapped’ı kapat|Close Wrapped|Wrapped-ı bağla)$/ }).click();
  }
});

test("Top 3 shows the available artist artwork instead of a blank initial", async ({ page }) => {
  const custom = {
    ...HISTORY,
    "disk-sokak.mp3": { count: 60, lastPlayed: new Date(2026, 11, 10, 21).getTime() },
    "disk-kule.mp3": { count: 30, lastPlayed: new Date(2026, 11, 9, 21).getTime() },
  };
  await prepare(page, DECEMBER, custom);
  await openWrapped(page);
  await page.getByRole("button", { name: "5. kart" }).click();
  const artistCard = page.locator(".wrapped-collage__card--artist");
  await expect(artistCard.locator("img")).toBeVisible();
  await expect(artistCard.locator("img")).toHaveAttribute("src", /600x600bb/);
  await expect(artistCard.locator(".wrapped-collage__artist")).toHaveCount(0);
  const artistSrc = await artistCard.locator("img").getAttribute("src");
  const songSrc = await page.locator(".wrapped-collage__card--song img").getAttribute("src");
  expect(artistSrc).not.toBe(songSrc);
});

test("Top 3 keeps the real artist photo when the only listened song has the same cover", async ({ page }) => {
  const onlyOneSong = {
    "disk-gece.mp3": { count: 12, lastPlayed: new Date(2026, 11, 10, 21).getTime() },
  };
  await prepare(page, DECEMBER, onlyOneSong);
  await openWrapped(page);
  await page.getByRole("button", { name: "5. kart" }).click();
  const artistCard = page.locator(".wrapped-collage__card--artist");
  await expect(artistCard.locator(".wrapped-collage__artist")).toHaveCount(0);
  await expect(artistCard.locator("img")).toBeVisible();
  const artistSrc = await artistCard.locator("img").getAttribute("src");
  const songSrc = await page.locator(".wrapped-collage__card--song img").getAttribute("src");
  expect(artistSrc).toBe(songSrc);
});

test("Top 3 uses initials only when every artist cover is a placeholder", async ({ page }) => {
  const onlyOneSong = {
    "disk-gece.mp3": { count: 12, lastPlayed: new Date(2026, 11, 10, 21).getTime() },
  };
  await prepare(page, DECEMBER, onlyOneSong, false);
  await openWrapped(page);
  await page.getByRole("button", { name: "5. kart" }).click();
  const artistCard = page.locator(".wrapped-collage__card--artist");
  await expect(artistCard.locator(".wrapped-collage__artist")).toBeVisible();
  await expect(artistCard.locator("img")).toHaveCount(0);
});

test("mobile intro is safely centered with visible aurora and kinetic animations", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await prepare(page);
  await openWrapped(page);
  const slide = page.getByTestId("wrapped-slide-1");
  await expect(slide).toHaveCSS("opacity", "1");
  await page.evaluate(() => document.fonts.ready);

  const intro = await slide.locator(".wrapped-intro").boundingBox();
  expect(intro).not.toBeNull();
  expect(intro!.y).toBeGreaterThan(72);
  expect(Math.abs(intro!.y + intro!.height / 2 - 422)).toBeLessThan(90);
  const yearOverflow = await slide.locator(".wrapped-year")
    .evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(yearOverflow).toBeLessThanOrEqual(1);

  const aurora = page.locator(".wrapped-aurora");
  await expect(aurora).toBeVisible();
  await expect(aurora).toHaveCSS("z-index", "0");
  const waves = page.locator(".wrapped-aurora__wave");
  await expect(waves).toHaveCount(4);
  for (const wave of await waves.all()) {
    const state = await wave.evaluate((node) => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return {
        animationName: style.animationName,
        opacity: Number(style.opacity),
        intersects: rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight,
      };
    });
    expect(state.animationName).toContain("wrapped-wave");
    expect(state.opacity).toBeGreaterThan(0);
    expect(state.intersects).toBe(true);
  }
  const yearAnimations = await slide.locator(".wrapped-year")
    .evaluate((node) => getComputedStyle(node).animationName);
  expect(yearAnimations).toContain("wrapped-kinetic");
  expect(yearAnimations).toContain("wrapped-year-shimmer");
});

test("mobile summary keeps its heading reachable at scrollTop zero", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await prepare(page);
  await openWrapped(page);
  await page.getByRole("button", { name: "6. kart" }).click();
  const slide = page.getByTestId("wrapped-slide-6");
  await expect(slide).toHaveAttribute("aria-hidden", "false");
  await expect(slide).toHaveCSS("opacity", "1");
  const scroll = slide.locator(".wrapped-slide__scroll");
  await scroll.evaluate((node) => { node.scrollTop = 0; });
  const brand = await slide.locator(".wrapped-brand").boundingBox();
  expect(brand).not.toBeNull();
  expect(brand!.y).toBeGreaterThanOrEqual(68);
  expect(brand!.y).toBeLessThan(180);
  await expect(slide.locator(".wrapped-title")).toBeVisible();
  expect(await scroll.evaluate((node) => node.scrollTop)).toBe(0);
});

test("Space activates the focused Wrapped button instead of pausing the story", async ({ page }) => {
  await prepare(page);
  await openWrapped(page);
  const close = page.getByRole("button", { name: "Wrapped’ı kapat" });
  await close.focus();
  await page.keyboard.press("Space");

  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("Wrapped hides audio controls when there is no audio", async ({ page }) => {
  await prepare(page, DECEMBER, {});
  await openWrapped(page, false);

  await expect(page.getByTestId("wrapped-mute")).toHaveCount(0);
  await expect(page.getByTestId("wrapped-now-playing")).toHaveCount(0);
});

test("autoplay-blocked Wrapped shows a play control until the user starts audio", async ({ page }) => {
  await page.addInitScript(() => {
    const host = window as unknown as { __wrappedBlockPlay?: boolean };
    host.__wrappedBlockPlay = true;
    HTMLMediaElement.prototype.play = function play() {
      if (host.__wrappedBlockPlay) {
        return Promise.reject(new DOMException("Autoplay blocked", "NotAllowedError"));
      }
      return Promise.resolve();
    };
  });
  await prepare(page);
  await openWrapped(page);

  const control = page.getByTestId("wrapped-mute");
  await expect(control).toHaveAttribute("aria-label", "Çal");
  await expect(page.getByTestId("wrapped-now-playing")).toHaveCount(0);

  await page.evaluate(() => {
    (window as unknown as { __wrappedBlockPlay?: boolean }).__wrappedBlockPlay = false;
  });
  await control.click();

  await expect(control).toHaveAttribute("aria-label", "Sesi kapat");
  await expect(page.getByTestId("wrapped-now-playing")).toBeVisible();
});

test("artist and Top 3 entrance animations start on activation and foil tilt survives", async ({ page }) => {
  await prepare(page);
  await openWrapped(page);
  const foil = page.locator(".wrapped-foil-card");
  const collage = page.locator(".wrapped-collage__card").first();

  await expect(foil).toHaveCSS("animation-name", "none");
  await expect(collage).toHaveCSS("animation-name", "none");

  await page.getByRole("button", { name: "3. kart" }).click();
  await expect(page.getByTestId("wrapped-slide-3")).toHaveAttribute("aria-hidden", "false");
  await expect(foil).toHaveCSS("animation-name", "wrapped-card-arrive");
  await foil.evaluate(async (node) => {
    await Promise.all(node.getAnimations().map((animation) => animation.finished));
  });
  const before = await foil.evaluate((node) => getComputedStyle(node).transform);
  await page.locator(".wrapped-foil-wrap").evaluate((node) => {
    (node as HTMLElement).style.setProperty("--wrapped-tilt-x", "12deg");
    (node as HTMLElement).style.setProperty("--wrapped-tilt-y", "-10deg");
  });
  await expect.poll(() => foil.evaluate((node) => getComputedStyle(node).transform)).not.toBe(before);

  await page.getByRole("button", { name: "5. kart" }).click();
  await expect(page.getByTestId("wrapped-slide-5")).toHaveAttribute("aria-hidden", "false");
  await expect(collage).toHaveCSS("animation-name", "wrapped-collage-in");
});

test("save as story asks where to write the PNG", async ({ page }) => {
  test.setTimeout(90_000);
  await prepare(page);
  await markDesktop(page);
  await page.addInitScript(() => {
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: async (options?: { suggestedName?: string }) => ({
        createWritable: async () => ({
          write: async (blob: Blob) => {
            const bytes = new Uint8Array(await blob.arrayBuffer());
            (window as unknown as { __wrappedSave?: { name?: string; head: number[]; size: number } }).__wrappedSave = {
              name: options?.suggestedName,
              head: Array.from(bytes.slice(0, 8)),
              size: bytes.byteLength,
            };
          },
          close: async () => {},
        }),
      }),
    });
  });
  await page.reload();
  await openWrapped(page);
  await page.getByRole("button", { name: "Sonraki kart" }).click();
  const save = page.getByTestId("wrapped-save-card");
  await expect(save).toBeVisible();
  await save.click();
  await page.waitForFunction(
    () => Boolean((window as unknown as { __wrappedSave?: unknown }).__wrappedSave),
    null,
    { timeout: 30_000 },
  );
  const result = await page.evaluate(
    () => (window as unknown as { __wrappedSave?: { name?: string; head: number[]; size: number } }).__wrappedSave,
  );
  expect(result?.name).toBe("turkify-wrapped-2026-2.png");
  expect(result?.head).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(result?.size).toBeGreaterThan(20 * 1024);
});

test("renders the age, artist and summary cards at 1080x1920", async ({ page }) => {
  test.setTimeout(120_000);
  const out = path.resolve(__dirname, "../../../docs/plans/age-fix-verify");
  fs.mkdirSync(out, { recursive: true });
  await prepare(page);
  await openWrapped(page);

  const save = page.getByTestId("wrapped-save-card");
  const saveAs = async (name: string) => {
    const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
    await download.saveAs(path.join(out, name));
    const bytes = fs.readFileSync(path.join(out, name));
    expect(bytes.readUInt32BE(16)).toBe(1080);
    expect(bytes.readUInt32BE(20)).toBe(1920);
  };

  await page.getByRole("button", { name: "2. kart" }).click();
  await expect(page.getByTestId("wrapped-slide-2")).toHaveAttribute("aria-hidden", "false");
  await saveAs("slide-2-age.png");

  await page.getByRole("button", { name: "3. kart" }).click();
  await expect(page.getByTestId("wrapped-slide-3")).toHaveAttribute("aria-hidden", "false");
  await saveAs("slide-3-artist.png");

  await page.getByRole("button", { name: "6. kart" }).click();
  await expect(page.getByTestId("wrapped-slide-6")).toHaveAttribute("aria-hidden", "false");
  await saveAs("slide-6-summary.png");
});

test("desktop landscape keeps one centered column and phones stay stacked", async ({ page }) => {
  test.setTimeout(90_000);
  const out = path.join(SCREENSHOTS, "v1-5-3");
  fs.mkdirSync(out, { recursive: true });
  const viewport = { width: 1440, height: 900 };
  await page.setViewportSize(viewport);
  await prepare(page);
  await openWrapped(page);
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.keyboard.press("Space");

  const activeSlide = async (index: number) => {
    const slide = page.getByTestId(`wrapped-slide-${index}`);
    await expect(slide).toHaveAttribute("aria-hidden", "false");
    await expect(slide).toHaveCSS("transform", "none");
    return slide;
  };
  const box = async (slide: import("@playwright/test").Locator, selector: string) => {
    const result = await slide.locator(selector).boundingBox();
    expect(result).not.toBeNull();
    return result!;
  };
  const expectCentered = (value: { x: number; width: number }) => {
    expect(Math.abs(value.x + value.width / 2 - viewport.width / 2)).toBeLessThan(28);
  };
  const expectNoHorizontalOverflow = async (slide: import("@playwright/test").Locator) => {
    const overflow = await slide.locator(".wrapped-slide__scroll")
      .evaluate((node) => node.scrollWidth - node.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  };
  const next = async () => {
    await page.getByRole("button", { name: "Sonraki kart" }).click();
  };

  await next();
  const age = await activeSlide(2);
  const ageTitle = await box(age, ".wrapped-title");
  const ageNumber = await box(age, ".wrapped-age__number");
  expectCentered(ageTitle);
  expectCentered(ageNumber);
  expect(ageNumber.y).toBeGreaterThanOrEqual(ageTitle.y + ageTitle.height - 8);
  await expectNoHorizontalOverflow(age);
  await page.screenshot({ path: path.join(out, "desktop-age.png"), animations: "disabled" });

  await next();
  const artist = await activeSlide(3);
  const artistTitle = await box(artist, ".wrapped-title");
  const foil = await box(artist, ".wrapped-foil-wrap");
  expectCentered(artistTitle);
  expectCentered(foil);
  expect(foil.y).toBeGreaterThanOrEqual(artistTitle.y + artistTitle.height - 8);
  await page.screenshot({ path: path.join(out, "desktop-artist.png"), animations: "disabled" });

  await next();
  await next();
  const top3 = await activeSlide(5);
  const collage = await box(top3, ".wrapped-collage");
  const list = await box(top3, ".wrapped-top3__list");
  expectCentered(collage);
  expectCentered(list);
  expect(collage.y + collage.height).toBeLessThanOrEqual(list.y + 8);
  await page.screenshot({ path: path.join(out, "desktop-top3.png"), animations: "disabled" });

  await next();
  const summary = await activeSlide(6);
  const artists = await box(summary, ".wrapped-summary__columns > section:first-child");
  const songs = await box(summary, ".wrapped-summary__columns > section:last-child");
  expect(songs.y).toBeGreaterThanOrEqual(artists.y + artists.height - 8);
  expect(Math.abs(songs.x - artists.x)).toBeLessThan(4);
  await page.screenshot({ path: path.join(out, "desktop-summary.png"), animations: "disabled" });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "2. kart" }).click();
  const mobileAge = await activeSlide(2);
  const titleBox = await mobileAge.locator(".wrapped-title").boundingBox();
  const numberBox = await mobileAge.locator(".wrapped-age__number").boundingBox();
  expect(titleBox).not.toBeNull();
  expect(numberBox).not.toBeNull();
  expect(numberBox!.y).toBeGreaterThanOrEqual(titleBox!.y + titleBox!.height - 4);
  await expectNoHorizontalOverflow(mobileAge);
  await page.screenshot({ path: path.join(out, "mobile-age.png"), animations: "disabled" });
});

test("a horizontal phone swipe turns the story page", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await prepare(page);
  await openWrapped(page);
  const stage = page.getByRole("dialog");
  await stage.evaluate((element) => {
    const makeTouch = (x: number) => new Touch({
      identifier: 1,
      target: element,
      clientX: x,
      clientY: 360,
      pageX: x,
      pageY: 360,
    });
    element.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [makeTouch(320)] }));
    element.dispatchEvent(new TouchEvent("touchend", { bubbles: true, changedTouches: [makeTouch(80)] }));
  });
  await expect(page.getByTestId("wrapped-slide-2")).toHaveAttribute("aria-hidden", "false");
});

test("the Wrapped click starts the soundbed before the overlay mounts", async ({ page }) => {
  await page.addInitScript(() => {
    (window as Window & { __wrappedPlayCalls?: number }).__wrappedPlayCalls = 0;
    const original = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function play() {
      const host = window as Window & { __wrappedPlayCalls?: number };
      host.__wrappedPlayCalls = (host.__wrappedPlayCalls ?? 0) + 1;
      return Promise.resolve();
    };
    return () => {
      HTMLMediaElement.prototype.play = original;
    };
  });
  await prepare(page);
  await expect(page.getByTestId("wrapped-entry")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Gece parçasını çal" }).first()).toBeVisible({ timeout: 30_000 });
  const calls = await page.evaluate(() => {
    const host = window as Window & { __wrappedPlayCalls?: number };
    host.__wrappedPlayCalls = 0;
    (document.querySelector('[data-testid="wrapped-entry"]') as HTMLButtonElement).click();
    return host.__wrappedPlayCalls ?? 0;
  });
  expect(calls).toBeGreaterThan(0);
});

test("an empty history gets an invitation, not broken cards", async ({ page }) => {
  await prepare(page, DECEMBER, {});
  await openWrapped(page, false);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "2026 özetin için birkaç şarkı dinle" })).toBeVisible();
  await expect(page.getByTestId("wrapped-save-card")).toHaveCount(0);
});

test("January hides the entry without a query override", async ({ page }) => {
  await prepare(page, JANUARY);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("wrapped-entry")).toHaveCount(0);
});
