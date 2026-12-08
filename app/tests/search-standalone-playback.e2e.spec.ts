import { expect, test } from "@playwright/test";

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://127.0.0.1:3405";

// This copy's player renders the title through MarqueeText, a <span>, not a
// <p>; the title's own classes are the stable hook.

test.use({ serviceWorkers: "block" });

// No catalog ships with the app (`LIBRARY_TRACKS` is empty): the library is
// whatever the Musics folder holds. Seed the disk read so "Next" has a library
// to walk after a standalone search result, the way the old demo catalog did.
const LIBRARY = [
  { fileName: "ben-boyleyim.mp3", title: "Ben Böyleyim", artist: "Ayten Alpman", album: "Türkçe Klasikler", duration: 202, size: 2048, modifiedAt: 3 },
  { fileName: "rondo-alla-turca.mp3", title: "Rondo Alla Turca", artist: "Mozart", album: "Türk Marşı", duration: 243, size: 2048, modifiedAt: 2 },
  { fileName: "aria-math.mp3", title: "Aria Math", artist: "C418", album: "Minecraft Volume Beta", duration: 173, size: 2048, modifiedAt: 1 },
];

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

  await page.route("**/api/library", (route) =>
    route.fulfill({ status: 200, json: { state: null } }),
  );
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: LIBRARY }));
  await page.route("**/api/suggest**", (route) => route.fulfill({ status: 200, json: { suggestions: [] } }));
  await page.route("**/api/search**", (route) => route.fulfill({
    status: 200,
    json: {
      source: "spotify",
      query: "Search Seed",
      results: [{
        id: "spotify-seed",
        title: "Search Seed",
        artist: "Seed Artist",
        album: "Seed Album",
        duration: 180,
        cover: "/covers/demo-01.svg",
        source: "spotify",
        externalUrl: "https://open.spotify.com/track/seed",
        previewUrl: null,
      }],
    },
  }));
  await page.route("**/api/spotify/similar**", (route) => route.fulfill({
    status: 200,
    json: {
      results: [{
        id: "spotify-suggestion",
        title: "Suggested Download",
        artist: "Suggested Artist",
        album: "Suggested Album",
        duration: 200,
        cover: "/covers/demo-02.svg",
        source: "spotify",
        externalUrl: "https://open.spotify.com/track/suggestion",
        previewUrl: null,
      }],
    },
  }));
  await page.route("**/api/stream/resolve**", (route) => route.fulfill({ status: 200, json: { ok: true } }));
});

async function playSearchSeed(page: import("@playwright/test").Page) {
  await page.goto(APP_URL);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const input = page.locator("#search-input");
  await input.fill("Search Seed");
  await input.press("Enter");
  await page.getByRole("button", { name: "Play Search Seed", exact: true }).click();
  return page.getByRole("region", { name: "Player" });
}

test("Search with repeat and shuffle off continues through all songs in order", async ({ page }) => {
  const player = await playSearchSeed(page);
  const title = player.locator(".text-sm.font-medium.text-white").first();
  await expect(title).toHaveText("Search Seed");

  await player.getByRole("button", { name: "Next track", exact: true }).click();
  await expect(title).toHaveText("Ben Böyleyim");
});

test("Search with green shuffle continues from the library in shuffled order", async ({ page }) => {
  const player = await playSearchSeed(page);
  const title = player.locator(".text-sm.font-medium.text-white").first();
  await player.getByRole("button", { name: "Shuffle is off; shuffle the playlist", exact: true }).click();

  await player.getByRole("button", { name: "Next track", exact: true }).click();
  await expect(title).not.toHaveText("Search Seed");
});

test("Search plays stored Smart Shuffle as a radio and includes external suggestions", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("turkify:shuffle-mode:v1", "smart");
  });
  await page.goto(APP_URL);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const input = page.locator("#search-input");
  await input.fill("Search Seed");
  await input.press("Enter");
  await page.getByRole("button", { name: "Play Search Seed", exact: true }).click();

  const player = page.getByRole("region", { name: "Player" });
  // Smart stays selected and Search starts the external/owned radio.
  await expect(
    player.getByRole("button", { name: "Smart Shuffle is on; turn it off", exact: true }),
  ).toBeVisible();

  const next = player.getByRole("button", { name: "Next track", exact: true });
  await expect(next).toBeEnabled();

  // Repeat cycles in a Search context without dropping the playing song.
  await player.getByRole("button", { name: "Repeat is off; turn on playlist repeat", exact: true }).click();
  await expect(
    player.getByRole("button", { name: "Playlist repeat is on; repeat this track", exact: true }),
  ).toBeVisible();
  await expect(player.getByText("Search Seed", { exact: true })).toBeVisible();

  await player.getByRole("button", { name: "Playlist repeat is on; repeat this track", exact: true }).click();
  await expect(
    player.getByRole("button", { name: "This track is repeating; turn repeat off", exact: true }),
  ).toBeVisible();
  await expect(player.getByText("Search Seed", { exact: true })).toBeVisible();

  await player.getByRole("button", { name: "This track is repeating; turn repeat off", exact: true }).click();
  await expect(
    player.getByRole("button", { name: "Repeat is off; turn on playlist repeat", exact: true }),
  ).toBeVisible();
  await expect(next).toBeEnabled();

  // The radio starts 1:1 with the external suggestion. Only that external
  // track may wear the purple suggestion badge.
  await next.click();
  await expect(player.getByText("Suggested Download", { exact: true })).toBeVisible();
  await expect(player.getByText("Suggested", { exact: true })).toBeVisible();
});
