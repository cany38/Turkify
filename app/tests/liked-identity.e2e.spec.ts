import { expect, test } from "@playwright/test";

import type { LibraryState } from "../src/lib/types";

test.use({ serviceWorkers: "block" });

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://127.0.0.1:3400";

test.beforeEach(async ({ page }) => {
  // The labels asserted here are English; pin the locale instead of relying on
  // the default one.
  await page.addInitScript(() => localStorage.setItem("turkify:locale:v1", "en"));
});

const externalTracks = Array.from({ length: 10 }, (_, index) => {
  const number = index + 1;
  return {
    id: `youtube-liked-${number}`,
    title: number === 1 ? "Downloaded Match" : `External Like ${number}`,
    artist: "Fixture Artist",
    album: "Fixture Album",
    duration: 180,
    cover: "/covers/demo-01.svg",
    source: "youtube" as const,
    videoId: `liked-${number}`,
    externalUrl: `https://www.youtube.com/watch?v=liked-${number}`,
  };
});

test("home and local search share the complete external like state", async ({
  page,
}) => {
  const state: LibraryState = {
    likedIds: externalTracks.map((track) => track.id),
    playlists: [],
    removedTrackIds: [],
    externalTracks,
  };
  const savedStates: LibraryState[] = [];

  await page.route("**/api/library", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { state?: LibraryState };
      savedStates.push(body.state as LibraryState);
      await route.fulfill({
        status: 200,
        json: { state: body.state, revision: 2, exists: true },
      });
      return;
    }
    await route.fulfill({ status: 200, json: { state, revision: 1, exists: true } });
  });
  await page.route("**/api/media/list", (route) =>
    route.fulfill({
      status: 200,
      json: [
        {
          fileName: "downloaded-match.m4a",
          title: "Downloaded Match",
          artist: "Fixture Artist",
          album: "Fixture Album",
          origin: "youtube",
          externalId: "youtube-liked-1",
          libraryId: "copy-123",
          size: 1024,
          modifiedAt: 1,
        },
      ],
    }),
  );
  await page.route("**/api/search**", (route) =>
    route.fulfill({
      status: 200,
      json: { source: "mixed", query: "Downloaded Match", results: [] },
    }),
  );
  await page.route("**/api/suggest**", (route) =>
    route.fulfill({ status: 200, json: { suggestions: [] } }),
  );

  const libraryHydrated = page.waitForRequest(
    (request) =>
      request.method() === "GET" && request.url().endsWith("/api/library"),
  );
  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
  await page.locator("#home-title").waitFor();
  await libraryHydrated;

  const homeList = page
    .locator('section[aria-labelledby="home-all-title"]')
    .getByRole("list")
    .first();
  await expect(homeList.getByRole("listitem")).toHaveCount(10);

  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Search", exact: true })
    .click();
  await page.locator("#search-input").fill("Downloaded Match");
  await page.locator("#search-input").press("Enter");

  const localResults = page.locator(
    'section[aria-labelledby="search-results-title"]',
  );
  const localHeart = localResults.getByRole("button", {
    name: "Remove Downloaded Match from likes",
  });
  await expect(localHeart).toHaveAttribute("aria-pressed", "true");

  await localHeart.click();
  await expect.poll(() => savedStates.at(-1)?.likedIds).not.toContain(
    "youtube-liked-1",
  );
});
