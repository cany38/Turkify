import { expect, test, type Page } from "@playwright/test";

import type { ImportedPlaylistTrack, LibraryState } from "../src/lib/types";

// localhost: the dev server serves its client code to localhost only.
const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://localhost:3405";

// This copy's player renders the title through MarqueeText, a <span>, not a
// <p>; the title's own classes are the stable hook.

test.use({ serviceWorkers: "block" });

function listTrack(id: string, title: string, artist: string): ImportedPlaylistTrack {
  return {
    id: `spotify-${id}`,
    title,
    artist,
    album: `${artist} Album`,
    duration: 180,
    cover: "/covers/demo-01.svg",
    source: "spotify",
    spotifyId: id,
    spotifyUrl: `https://open.spotify.com/track/${id}`,
  };
}

function suggestion(id: string, title: string, artist: string) {
  return {
    id: `spotify-${id}`,
    title,
    artist,
    album: `${artist} Album`,
    duration: 200,
    cover: "/covers/demo-02.svg",
    source: "spotify",
    externalUrl: `https://open.spotify.com/track/${id}`,
    previewUrl: null,
  };
}

const state: LibraryState = {
  likedIds: [],
  removedTrackIds: [],
  externalTracks: [],
  playlists: [
    {
      id: "rap",
      name: "Rap List",
      trackIds: [],
      createdAt: 1,
      importedTracks: ["Rap One", "Rap Two", "Rap Three", "Rap Four"].map((title, index) =>
        listTrack(`rap${index}`, title, "Rap Artist")),
    },
    {
      id: "pop",
      name: "Pop List",
      trackIds: [],
      createdAt: 2,
      importedTracks: ["Pop One", "Pop Two", "Pop Three", "Pop Four"].map((title, index) =>
        listTrack(`pop${index}`, title, "Pop Artist")),
    },
    {
      id: "duo",
      name: "Duo List",
      trackIds: [],
      createdAt: 3,
      importedTracks: [listTrack("duo0", "Duo One", "Duo Artist"), listTrack("duo1", "Duo Two", "Duo Artist")],
    },
    {
      id: "broken",
      name: "Broken List",
      trackIds: [],
      createdAt: 4,
      importedTracks: [listTrack("broken0", "Broken One", "Broken Artist"), listTrack("broken1", "Broken Two", "Broken Artist")],
    },
  ],
};

const SIMILAR: Record<string, ReturnType<typeof suggestion>[]> = {
  "Rap Artist": Array.from({ length: 6 }, (_, index) => suggestion(`rs${index}`, `Rap Suggestion ${index}`, "Rap Guest")),
  "Pop Artist": Array.from({ length: 6 }, (_, index) => suggestion(`ps${index}`, `Pop Suggestion ${index}`, "Pop Guest")),
  "Duo Artist": Array.from({ length: 6 }, (_, index) => suggestion(`ds${index}`, `Duo Suggestion ${index}`, "Duo Guest")),
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
    localStorage.setItem("turkify:shuffle-mode:v1", "smart");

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
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: [] }));
  await page.route("**/api/suggest**", (route) => route.fulfill({ status: 200, json: { suggestions: [] } }));
  await page.route("**/api/stream/resolve**", (route) => route.fulfill({ status: 200, json: { ok: true } }));
  await page.route("**/api/spotify/similar**", (route) => {
    const artist = new URL(route.request().url()).searchParams.get("artist") ?? "";
    if (artist === "Broken Artist") {
      return route.fulfill({ status: 502, json: { results: [], error: "Spotify sorguyu reddetti (429)" } });
    }
    return route.fulfill({ status: 200, json: { results: SIMILAR[artist] ?? [] } });
  });
});

function similarAnswered(page: Page, artist: string) {
  return page.waitForResponse((response) =>
    response.url().includes("/api/spotify/similar") &&
    new URL(response.url()).searchParams.get("artist") === artist);
}

async function playList(page: Page, name: string) {
  // The cover's play button shows on hover or keyboard focus.
  const button = page.getByRole("button", { name: `Play ${name} playlist`, exact: true }).first();
  await button.focus();
  await button.press("Enter");
}

test("a new playlist never opens with a suggestion meant for the previous one", async ({ page }) => {
  await page.goto(APP_URL);
  const player = page.getByRole("region", { name: "Player" });
  const title = player.locator(".text-sm.font-medium.text-white").first();
  const next = player.getByRole("button", { name: "Next track", exact: true });

  const rapAnswer = similarAnswered(page, "Rap Artist");
  await playList(page, "Rap List");
  await rapAnswer;

  const popAnswer = similarAnswered(page, "Pop Artist");
  await playList(page, "Pop List");
  await expect(title).toHaveText(/^Pop /);
  await popAnswer;

  await next.click();
  await expect(title).toHaveText(/^Pop (One|Two|Three|Four)$/);
  await next.click();
  // The third song is the first suggestion: it belongs to this list's artist.
  await expect(title).toHaveText(/^Pop Suggestion \d/);
});

test("repeat-all starts the list over with fresh suggestions, not the first round's", async ({ page }) => {
  await page.goto(APP_URL);
  const player = page.getByRole("region", { name: "Player" });
  const title = player.locator(".text-sm.font-medium.text-white").first();
  const next = player.getByRole("button", { name: "Next track", exact: true });

  const answer = similarAnswered(page, "Duo Artist");
  await playList(page, "Duo List");
  await answer;
  await player.getByRole("button", { name: "Repeat is off; turn on playlist repeat", exact: true }).click();

  await next.click();
  await expect(title).toHaveText(/^Duo (One|Two)$/);
  await next.click();
  await expect(title).toHaveText(/^Duo Suggestion \d/);
  // The row also carries the "Suggested" badge; keep the song title only.
  const firstRound = (await title.textContent())?.match(/^Duo Suggestion \d/)?.[0] ?? "";

  // The list ends here: repeat-all wraps to its start.
  await next.click();
  await expect(title).toHaveText(/^Duo (One|Two)$/);
  await next.click();
  await expect(title).toHaveText(/^Duo (One|Two)$/);
  await next.click();
  await expect(title).toHaveText(/^Duo Suggestion \d/);
  expect(firstRound).not.toBe("");
  await expect(title).not.toHaveText(new RegExp(`^${firstRound}`));
});

test("a failed suggestion request shows its real reason", async ({ page }) => {
  await page.goto(APP_URL);
  const player = page.getByRole("region", { name: "Player" });
  await playList(page, "Broken List");
  await expect(player.getByRole("alert")).toHaveText(
    "Couldn't load suggestions: Spotify sorguyu reddetti (429)",
  );
});
