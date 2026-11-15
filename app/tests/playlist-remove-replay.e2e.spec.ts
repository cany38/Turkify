import { expect, test, type Page } from "@playwright/test";

import type { ImportedPlaylistTrack, LibraryState } from "../src/lib/types";

// localhost: the dev server serves its client code to localhost only.
const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://localhost:3405";

test.use({ serviceWorkers: "block" });

function listTrack(id: string, title: string): ImportedPlaylistTrack {
  return {
    id: `spotify-${id}`,
    title,
    artist: "Road Artist",
    album: "Road Album",
    duration: 180,
    cover: "/covers/demo-01.svg",
    source: "spotify",
    spotifyId: id,
    spotifyUrl: `https://open.spotify.com/track/${id}`,
  };
}

const state: LibraryState = {
  likedIds: [],
  removedTrackIds: [],
  externalTracks: [],
  playlists: [
    {
      id: "road",
      name: "Road List",
      trackIds: [],
      createdAt: 1,
      importedTracks: ["Road One", "Road Two", "Road Three"].map((title, index) => listTrack(`road${index}`, title)),
    },
  ],
};

let mediaListDelayMs = 0;

test.beforeEach(async ({ page }) => {
  mediaListDelayMs = 0;
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
    localStorage.setItem("turkify:shuffle-mode:v1", "off");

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

  // The run drives the developer's own server: nothing it does may write
  // there. Reads pass, every write is answered here (later routes win).
  await page.route("**/api/**", (route) =>
    route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, json: {} }));
  await page.route("**/api/library", (route) => route.fulfill({ status: 200, json: { state } }));
  await page.route("**/api/media/list", async (route) => {
    if (mediaListDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mediaListDelayMs));
    await route.fulfill({ status: 200, json: [] });
  });
  await page.route("**/api/suggest**", (route) => route.fulfill({ status: 200, json: { suggestions: [] } }));
  await page.route("**/api/stream/resolve**", (route) => route.fulfill({ status: 200, json: { ok: true } }));
  await page.route("**/api/spotify/similar**", (route) => route.fulfill({ status: 200, json: { results: [] } }));
});

function listButton(page: Page, action: "Play" | "Pause") {
  return page.getByRole("button", { name: `${action} Road List playlist`, exact: true }).first();
}

async function press(page: Page, action: "Play" | "Pause") {
  // The cover's button shows on hover or keyboard focus.
  const button = listButton(page, action);
  await button.focus();
  await button.press("Enter");
}

test("removing the playing song lets the list's Play start the list again", async ({ page }) => {
  await page.goto(APP_URL);
  const player = page.getByRole("region", { name: "Player" });
  // This copy's player renders the title through MarqueeText, a <span>, not a
  // <p>; the title's own classes are the stable hook.
  const title = player.locator(".text-sm.font-medium.text-white").first();

  await page.getByTitle("Road List", { exact: true }).first().focus();
  await page.keyboard.press("Enter");
  await press(page, "Play");
  await expect(title).toHaveText(/^Road One/);
  await expect(listButton(page, "Pause")).toBeAttached();

  await page.getByRole("button", { name: "Remove Road One from playlist", exact: true }).click();
  // The removed song still plays, but the list no longer claims it.
  await expect(title).toHaveText(/^Road One/);
  await expect(listButton(page, "Play")).toBeAttached();

  await press(page, "Play");
  await expect(title).toHaveText(/^Road Two/);
  await expect(listButton(page, "Pause")).toBeAttached();
});

test("a list started while the library loads is not paused by the session restore", async ({ page }) => {
  mediaListDelayMs = 2500;
  await page.goto(APP_URL);
  const player = page.getByRole("region", { name: "Player" });
  const title = player.locator(".text-sm.font-medium.text-white").first();

  await press(page, "Play");
  await expect(title).toHaveText(/^Road One/);
  await page.waitForResponse((response) => response.url().includes("/api/media/list"));
  await page.waitForTimeout(800);
  await expect(listButton(page, "Pause")).toBeAttached();
  await expect(player.getByRole("button", { name: /^Pause/ }).first()).toBeVisible();
});
