import { expect, test, type Locator, type Page } from "@playwright/test";

import type { LibraryState } from "../src/lib/types";

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://localhost:3405";

const files = [
  {
    fileName: "Alpha.m4a",
    title: "Alpha",
    artist: "Alpha Artist",
    album: "",
    duration: 180,
    size: 4096,
    modifiedAt: 1000,
    libraryId: "mini-alpha",
  },
];

const state: LibraryState = {
  likedIds: ["download-mini-alpha"],
  playlists: [],
  removedTrackIds: [],
  externalTracks: [],
};

test.use({ serviceWorkers: "block" });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");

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
      error: MediaError | null = null;
      currentSrc = "";
      private source = "";

      get src() { return this.source; }
      set src(value: string) {
        this.source = value;
        this.currentSrc = new URL(value, window.location.href).href;
      }
      getAttribute(name: string) { return name === "src" && this.source ? this.source : null; }
      removeAttribute(name: string) {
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

  await page.route("**/api/**", (route) =>
    route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, json: {} }));
  await page.route("**/api/library", (route) =>
    route.fulfill({ status: 200, json: { state, revision: 1, exists: true } }));
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: files }));
  await page.route("**/api/media?**", (route) => route.fulfill({ status: 200, body: "" }));
});

function player(page: Page): Locator {
  return page.getByRole("region", { name: "Player" });
}

async function openPlayer(page: Page) {
  await page.goto(APP_URL);
  const list = page.getByRole("list", { name: "Track list" }).first();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await list.getByRole("button", { name: "Play Alpha" }).click();
  await expect(player(page)).toContainText("Alpha");
  await expect(player(page).getByRole("button", { name: "Song options" })).toBeVisible();
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 360, height: 800 },
]) {
  test.describe(`mini player ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("keeps every control and the three-dot menu on one row", async ({ page }) => {
      await openPlayer(page);

      const controls = [
        player(page).getByRole("button", { name: "Remix settings" }),
        player(page).getByRole("button", { name: /^Shuffle is / }),
        player(page).getByRole("button", { name: "Previous track" }),
        player(page).getByRole("button", { name: "Pause", exact: true }),
        player(page).getByRole("button", { name: "Next track" }),
        player(page).getByRole("button", { name: /^Repeat is / }),
        player(page).getByRole("button", { name: "Song options" }),
      ];

      const boxes = [];
      for (const control of controls) {
        await expect(control).toBeVisible();
        const box = await control.boundingBox();
        expect(box, "control has a layout box").not.toBeNull();
        boxes.push(box!);
        expect(box!.width).toBeGreaterThanOrEqual(44);
        expect(box!.height).toBeGreaterThanOrEqual(44);
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
      }

      const tops = boxes.map((box) => Math.round(box.y + box.height / 2));
      expect(new Set(tops).size, `controls share one row: ${tops.join(", ")}`).toBe(1);

      const dots = boxes[boxes.length - 1]!;
      const play = boxes[3]!;
      expect(dots.x).toBeGreaterThan(play.x + play.width);

      const widths = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(widths.scrollWidth).toBeLessThanOrEqual(widths.innerWidth);
    });
  });
}