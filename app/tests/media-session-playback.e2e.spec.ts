import { expect, test } from "@playwright/test";

const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3400";

test.use({ channel: "chromium" });

// No catalog ships with the app (`LIBRARY_TRACKS` is empty): the library is
// whatever the Musics folder holds, so the disk read is seeded with the track
// this test plays instead of relying on the old demo catalog.
const TRACK = {
  fileName: "aria-math.mp3",
  title: "Aria Math",
  artist: "C418",
  album: "Minecraft Volume Beta",
  duration: 173,
  size: 2048,
  modifiedAt: 1,
};

async function installMediaFakes(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    type Handler = ((details: MediaSessionActionDetails) => void) | null;
    const handlers: Partial<Record<MediaSessionAction, Handler>> = {};
    const mediaSession = {
      metadata: null as MediaMetadata | null,
      playbackState: "none" as MediaSessionPlaybackState,
      positionState: null as MediaPositionState | null,
      setActionHandler(action: MediaSessionAction, handler: Handler) {
        handlers[action] = handler;
      },
      setPositionState(state?: MediaPositionState) {
        this.positionState = state ?? null;
      },
    };

    class FakeMediaMetadata {
      title = "";
      artist = "";
      album = "";
      artwork: MediaImage[] = [];

      constructor(init: MediaMetadataInit = {}) {
        Object.assign(this, init);
      }
    }

    class FakeAudio extends EventTarget {
      paused = true;
      ended = false;
      seeking = false;
      readyState = 4;
      duration = 173;
      currentTime = 0;
      volume = 0.9;
      muted = false;
      playbackRate = 1;
      preservesPitch = true;
      error: MediaError | null = null;
      currentSrc = "";
      private source = "";

      get src() {
        return this.source;
      }

      set src(value: string) {
        this.source = value;
        this.currentSrc = new URL(value, window.location.href).href;
      }

      getAttribute(name: string) {
        return name === "src" && this.source ? this.source : null;
      }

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

    Object.defineProperty(navigator, "mediaSession", { configurable: true, value: mediaSession });
    Object.defineProperty(window, "MediaMetadata", { configurable: true, value: FakeMediaMetadata });
    Object.defineProperty(window, "Audio", { configurable: true, value: FakeAudio });
    Object.assign(window, { __turkifyMediaHandlers: handlers });
  });
}

test.beforeEach(async ({ page }) => {
  // The labels asserted here are English; pin the locale instead of relying on
  // the default one.
  await page.addInitScript(() => localStorage.setItem("turkify:locale:v1", "en"));
  await installMediaFakes(page);
  await page.route("**/api/media/list", (route) => route.fulfill({ json: [TRACK] }));
  await page.route("**/api/library", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: null }) }),
  );
});

async function playAriaMath(page: import("@playwright/test").Page) {
  await page.getByRole("tab", { name: "All songs", exact: true }).click();
  await page.getByRole("button", { name: "Play Aria Math", exact: true }).click();
}

const playerPause = (page: import("@playwright/test").Page) =>
  page.getByRole("region", { name: "Player" }).getByRole("button", { name: "Pause", exact: true });
const playerPlay = (page: import("@playwright/test").Page) =>
  page.getByRole("region", { name: "Player" }).getByRole("button", { name: "Play", exact: true });

test("headset pause and play commands control the active track", async ({ page }) => {
  await page.goto(APP_URL);
  await playAriaMath(page);

  await expect(playerPause(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe("Aria Math");

  await page.evaluate(() => {
    const handlers = (window as unknown as {
      __turkifyMediaHandlers: Partial<Record<MediaSessionAction, ((details: MediaSessionActionDetails) => void) | null>>;
    }).__turkifyMediaHandlers;
    handlers.pause?.({ action: "pause" });
  });
  await expect(playerPlay(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.playbackState)).toBe("paused");

  await page.evaluate(() => {
    const handlers = (window as unknown as {
      __turkifyMediaHandlers: Partial<Record<MediaSessionAction, ((details: MediaSessionActionDetails) => void) | null>>;
    }).__turkifyMediaHandlers;
    handlers.play?.({ action: "play" });
  });
  await expect(playerPause(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.playbackState)).toBe("playing");
});

test("reload restores the last track paused and headset play resumes it", async ({ page }) => {
  await page.goto(APP_URL);
  await playAriaMath(page);
  await expect(playerPause(page)).toBeVisible();

  await page.reload();
  await expect(page.getByText("Aria Math", { exact: true }).last()).toBeVisible();
  await expect(playerPlay(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.playbackState)).toBe("paused");

  await page.evaluate(() => {
    const handlers = (window as unknown as {
      __turkifyMediaHandlers: Partial<Record<MediaSessionAction, ((details: MediaSessionActionDetails) => void) | null>>;
    }).__turkifyMediaHandlers;
    handlers.play?.({ action: "play" });
  });
  await expect(playerPause(page)).toBeVisible();
});
