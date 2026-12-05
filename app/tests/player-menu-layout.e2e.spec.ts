import { expect, test } from "@playwright/test";

/**
 * The player bar's ⋯ menu must stay inside the viewport.
 *
 * It used to be centred on the dots button, which sits at the end of the
 * control row, so roughly half the panel hung past the right edge. On a phone
 * that hid the playlist names, the tick that says a song is already in a list
 * and the "removed from list" notice - the whole add/remove toggle looked
 * absent because its feedback was off-screen.
 *
 * Phone width is the case that broke, so that is the width asserted here.
 * Selectors go by role and ARIA wiring rather than by label, so the test
 * passes whichever locale the browser profile happens to be in.
 */
const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3400";

// No catalog ships with the app: the library is whatever the Musics folder
// holds, so the disk read is seeded with the track this test plays. The track
// is liked and sits in a list, so the home page's default Liked tab lists it
// and the player's playlist picker has a row to place.
const TRACK = {
  fileName: "layout-check.mp3",
  title: "Layout Check",
  artist: "Test Artist",
  album: "Test Album",
  duration: 180,
  size: 2048,
  modifiedAt: 1,
};

test.use({ channel: "chromium", viewport: { width: 412, height: 915 } });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("turkify:locale:v1", "en");
    localStorage.setItem("turkify:library:v1", JSON.stringify({
      version: 1,
      likedIds: ["disk-layout-check.mp3"],
      removedTrackIds: [],
      playlists: [{ id: "layout-list", name: "Layout list", trackIds: ["disk-layout-check.mp3"], createdAt: 1 }],
      externalTracks: [],
    }));

    // Playback is faked so the player wakes up without a real audio file.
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
  await page.route("**/api/media/list", (route) => route.fulfill({ json: [TRACK] }));
  await page.route("**/api/library", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: null }) }),
  );
  await page.route("**/api/media?**", (route) => route.fulfill({ status: 200, body: "" }));
});

test("the player menu and its playlist picker stay on screen at phone width", async ({ page }) => {
  await page.goto(APP_URL);

  const dots = page.locator('button[aria-haspopup="dialog"]').last();
  await expect(dots).toBeVisible({ timeout: 30_000 });

  // Playwright can click before React hydrates, and the dots stay disabled
  // until something is playing; retry the row click until the bar wakes up.
  await expect(async () => {
    await page.locator("main ul li button").first().click({ timeout: 5_000 });
    await expect(dots).toBeEnabled({ timeout: 5_000 });
  }).toPass({ timeout: 40_000 });

  await dots.click();
  const menu = page.getByRole("dialog").last();
  await expect(menu).toBeVisible();

  const viewport = page.viewportSize();
  if (!viewport) throw new Error("viewport size is required for this test");

  const closed = await menu.boundingBox();
  expect(closed).not.toBeNull();
  expect(closed!.x).toBeGreaterThanOrEqual(0);
  expect(closed!.x + closed!.width).toBeLessThanOrEqual(viewport.width);

  // Opening the playlist picker is what used to widen the panel past the edge.
  await menu.locator('button[aria-expanded]').first().click();
  const opened = await menu.boundingBox();
  expect(opened!.x).toBeGreaterThanOrEqual(0);
  expect(opened!.x + opened!.width).toBeLessThanOrEqual(viewport.width);

  // Every row inside it has to be reachable too, ticks included.
  const rows = menu.locator("li button");
  for (let index = 0; index < (await rows.count()); index++) {
    const row = await rows.nth(index).boundingBox();
    if (!row) continue;
    expect(row.x).toBeGreaterThanOrEqual(0);
    expect(row.x + row.width).toBeLessThanOrEqual(viewport.width);
  }

  await page.screenshot({ path: "test-results/player-menu-phone.png" });
});
