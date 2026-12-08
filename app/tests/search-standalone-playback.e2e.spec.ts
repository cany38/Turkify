import { expect, test, type Locator, type Page } from "@playwright/test";

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://127.0.0.1:3400";

const YOUTUBE_LINK_TRACK = {
  id: "youtube-dQw4w9WgXcQ",
  title: "Link Seed",
  artist: "Link Artist",
  album: "Link Album",
  duration: 188,
  cover: "/covers/demo-03.svg",
  source: "youtube",
  videoId: "dQw4w9WgXcQ",
  externalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
};

const RECENT_TRACK = {
  id: "youtube-recentVid01",
  title: "Recent Seed",
  artist: "Recent Artist",
  album: "Recent Album",
  duration: 191,
  cover: "/covers/demo-02.svg",
  source: "youtube",
  videoId: "recentVid01",
  externalUrl: "https://www.youtube.com/watch?v=recentVid01",
};

const LIBRARY_TITLE_PATTERN = /^(?:Ben Böyleyim|Rondo Alla Turca|Aria Math)$/;

interface FakeAudioProbe {
  currentTime: number;
  playCalls: number;
  dispatchEvent(event: Event): boolean;
}

interface PlaybackSessionProbe {
  contextKey?: string;
  fileName?: string;
  stream?: { url?: string };
}

test.use({ channel: "chromium", serviceWorkers: "block" });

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
      playCalls = 0;
      private source = "";

      constructor() {
        super();
        (window as unknown as { __turkifyFakeAudio?: FakeAudio }).__turkifyFakeAudio = this;
      }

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
        this.playCalls += 1;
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
  await page.route("**/api/youtube/link**", (route) => route.fulfill({
    status: 200,
    json: { track: YOUTUBE_LINK_TRACK },
  }));
  await page.route("**/api/stream/resolve**", (route) => route.fulfill({ status: 200, json: { ok: true } }));
});

async function openSearch(page: Page) {
  const library = page.waitForResponse("**/api/media/list");
  await page.goto(APP_URL);
  await library;
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator("#search-input")).toBeVisible();
}

async function playSearchSeed(page: Page) {
  await openSearch(page);
  const input = page.locator("#search-input");
  await input.fill("Search Seed");
  await input.press("Enter");
  await page.getByRole("button", { name: "Play Search Seed", exact: true }).click();
  return page.getByRole("region", { name: "Player" });
}

async function expectOwnedLibraryTrackWithoutBadge(player: Locator) {
  await expect(player.locator("p").first()).toHaveText(LIBRARY_TITLE_PATTERN);
  await expect(player.getByText("Suggested", { exact: true })).toHaveCount(0);
}

async function readPlaybackSession(page: Page): Promise<PlaybackSessionProbe | null> {
  return page.evaluate(() => {
    const raw = localStorage.getItem("turkify:playback:v1");
    return raw ? JSON.parse(raw) as PlaybackSessionProbe : null;
  });
}

async function endFakeAudio(page: Page, currentTime = 42) {
  await page.evaluate((time) => {
    const audio = (window as unknown as { __turkifyFakeAudio?: FakeAudioProbe }).__turkifyFakeAudio;
    if (!audio) throw new Error("FakeAudio was not created");
    audio.currentTime = time;
    audio.dispatchEvent(new Event("ended"));
  }, currentTime);
}

async function fakeAudioSnapshot(page: Page) {
  return page.evaluate(() => {
    const audio = (window as unknown as { __turkifyFakeAudio?: FakeAudioProbe }).__turkifyFakeAudio;
    if (!audio) throw new Error("FakeAudio was not created");
    return { currentTime: audio.currentTime, playCalls: audio.playCalls };
  });
}

function recentSeedButton(page: Page) {
  return page.getByRole("button", { name: /^Recent Seed/ }).first();
}

test("Search with repeat and shuffle off continues with library songs after the seed", async ({ page }) => {
  const player = await playSearchSeed(page);
  const title = player.locator("p").first();
  await expect(title).toHaveText("Search Seed");

  await player.getByRole("button", { name: "Next track", exact: true }).click();
  const nextTitle = await title.textContent();
  expect(["Ben Böyleyim", "Rondo Alla Turca", "Aria Math"]).toContain(nextTitle);
});

test("Search with green shuffle continues from the library in shuffled order", async ({ page }) => {
  const player = await playSearchSeed(page);
  const title = player.locator("p").first();
  await player.getByRole("button", { name: "Shuffle is off; shuffle the playlist", exact: true }).click();

  await player.getByRole("button", { name: "Next track", exact: true }).click();
  await expect(title).not.toHaveText("Search Seed");
});

test("Search plays stored Smart Shuffle as a radio and includes external suggestions", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("turkify:shuffle-mode:v1", "smart");
  });
  await openSearch(page);
  const input = page.locator("#search-input");
  await input.fill("Search Seed");
  await input.press("Enter");
  const similar = page.waitForResponse("**/api/spotify/similar**");
  await page.getByRole("button", { name: "Play Search Seed", exact: true }).click();
  await similar;

  const player = page.getByRole("region", { name: "Player" });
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

  // The radio starts 1:1 with the external suggestion, then returns to an owned
  // library song. Only the external suggestion may wear the purple badge.
  await next.click();
  await expect(player.getByText("Suggested Download", { exact: true })).toBeVisible();
  await expect(player.getByText("Suggested", { exact: true })).toBeVisible();
  await next.click();
  await expectOwnedLibraryTrackWithoutBadge(player);
});

test("YouTube Link starts a search:link radio and alternates external with owned songs", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("turkify:shuffle-mode:v1", "smart");
  });
  const similar = page.waitForResponse((response) => {
    if (!response.url().includes("/api/spotify/similar")) return false;
    return new URL(response.url()).searchParams.get("videoId") === YOUTUBE_LINK_TRACK.videoId;
  });

  await openSearch(page);
  await page.getByRole("checkbox", { name: "YouTube Link", exact: true }).check({ force: true });
  await page.locator("#youtube-link-input").fill(YOUTUBE_LINK_TRACK.externalUrl);
  await page.getByRole("button", { name: "Find", exact: true }).click();

  const row = page.locator(`li[data-format-track-id="${YOUTUBE_LINK_TRACK.id}"]`);
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Play Link Seed", exact: true }).click();

  const response = await similar;
  const similarUrl = new URL(response.url());
  expect(similarUrl.searchParams.get("videoId")).toBe(YOUTUBE_LINK_TRACK.videoId);
  expect(similarUrl.searchParams.get("title")).toBe(YOUTUBE_LINK_TRACK.title);
  expect(similarUrl.searchParams.get("artist")).toBe(YOUTUBE_LINK_TRACK.artist);

  const player = page.getByRole("region", { name: "Player" });
  await expect(player.getByText("Link Seed", { exact: true })).toBeVisible();
  await expect.poll(async () => (await readPlaybackSession(page))?.contextKey)
    .toBe(`search:link:${YOUTUBE_LINK_TRACK.id}`);

  const next = player.getByRole("button", { name: "Next track", exact: true });
  await next.click();
  await expect(player.getByText("Suggested Download", { exact: true })).toBeVisible();
  await expect(player.getByText("Suggested", { exact: true })).toBeVisible();

  await next.click();
  await expectOwnedLibraryTrackWithoutBadge(player);
});

test("Search History starts a search:recent radio with external and owned songs", async ({ page }) => {
  await page.addInitScript((recent) => {
    localStorage.setItem("turkify:shuffle-mode:v1", "smart");
    localStorage.setItem("turkify:search-recents:v1", JSON.stringify([recent]));
  }, RECENT_TRACK);
  const similar = page.waitForResponse((response) => {
    if (!response.url().includes("/api/spotify/similar")) return false;
    return new URL(response.url()).searchParams.get("videoId") === RECENT_TRACK.videoId;
  });

  await openSearch(page);
  await expect(page.getByRole("heading", { name: "Your recent searches", exact: true })).toBeVisible();
  await recentSeedButton(page).click();
  await similar;

  const player = page.getByRole("region", { name: "Player" });
  await expect(player.locator("p").first()).toHaveText("Recent Seed");
  await expect(player.getByText("Suggested", { exact: true })).toHaveCount(0);
  await expect.poll(async () => (await readPlaybackSession(page))?.contextKey)
    .toBe(`search:recent:${RECENT_TRACK.id}`);

  const next = player.getByRole("button", { name: "Next track", exact: true });
  await next.click();
  await expect(player.getByText("Suggested Download", { exact: true })).toBeVisible();
  await expect(player.getByText("Suggested", { exact: true })).toBeVisible();

  await next.click();
  await expectOwnedLibraryTrackWithoutBadge(player);
});

test("a downloaded Search History song uses its local file and still starts radio", async ({ page }) => {
  const downloaded = {
    fileName: "recent-seed.m4a",
    title: RECENT_TRACK.title,
    artist: RECENT_TRACK.artist,
    album: RECENT_TRACK.album,
    duration: RECENT_TRACK.duration,
    size: 2048,
    modifiedAt: 4,
    externalId: RECENT_TRACK.id,
    origin: "youtube",
  };
  await page.route("**/api/media/list", (route) =>
    route.fulfill({ status: 200, json: [...LIBRARY, downloaded] }),
  );
  await page.addInitScript((recent) => {
    localStorage.setItem("turkify:shuffle-mode:v1", "smart");
    localStorage.setItem("turkify:search-recents:v1", JSON.stringify([recent]));
  }, RECENT_TRACK);
  const similar = page.waitForResponse((response) => {
    if (!response.url().includes("/api/spotify/similar")) return false;
    return new URL(response.url()).searchParams.get("videoId") === RECENT_TRACK.videoId;
  });

  await openSearch(page);
  await recentSeedButton(page).click();
  await similar;

  const player = page.getByRole("region", { name: "Player" });
  await expect(player.locator("p").first()).toHaveText("Recent Seed");
  await expect.poll(async () => (await readPlaybackSession(page))?.contextKey)
    .toBe(`search:recent:${RECENT_TRACK.id}`);
  await expect.poll(async () => (await readPlaybackSession(page))?.fileName)
    .toBe("recent-seed.m4a");
  expect((await readPlaybackSession(page))?.stream).toBeUndefined();
  await expect(player.getByText("Suggested", { exact: true })).toHaveCount(0);

  const next = player.getByRole("button", { name: "Next track", exact: true });
  await next.click();
  await expect(player.getByText("Suggested Download", { exact: true })).toBeVisible();
  await expect(player.getByText("Suggested", { exact: true })).toBeVisible();

  await next.click();
  await expectOwnedLibraryTrackWithoutBadge(player);
});

test("repeat=context does not loop a one-song Search History radio", async ({ page }) => {
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: [] }));
  await page.route("**/api/spotify/similar**", (route) =>
    route.fulfill({ status: 200, json: { results: [] } }),
  );
  await page.addInitScript((recent) => {
    localStorage.setItem("turkify:shuffle-mode:v1", "smart");
    localStorage.setItem("turkify:search-recents:v1", JSON.stringify([recent]));
  }, RECENT_TRACK);

  await openSearch(page);
  await recentSeedButton(page).click();
  const player = page.getByRole("region", { name: "Player" });
  await expect(player.locator("p").first()).toHaveText("Recent Seed");
  await expect.poll(async () => (await readPlaybackSession(page))?.contextKey)
    .toBe(`search:recent:${RECENT_TRACK.id}`);

  await player.getByRole("button", { name: "Repeat is off; turn on playlist repeat", exact: true }).click();
  await expect(
    player.getByRole("button", { name: "Playlist repeat is on; repeat this track", exact: true }),
  ).toBeVisible();

  const before = await fakeAudioSnapshot(page);
  await endFakeAudio(page);
  await expect(player.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  const after = await fakeAudioSnapshot(page);
  expect(after.playCalls).toBe(before.playCalls);
  expect(after.currentTime).toBe(42);
});
