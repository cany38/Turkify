import { expect, test } from "@playwright/test";

import type { LibraryState } from "../src/lib/types";

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://localhost:3405";

const state: LibraryState = {
  likedIds: ["download-native-alpha"],
  playlists: [],
  removedTrackIds: [],
  externalTracks: [],
};

const files = [
  {
    fileName: "Alpha.m4a",
    title: "Alpha",
    artist: "Alpha Artist",
    album: "",
    duration: 180,
    size: 4096,
    modifiedAt: 1000,
    libraryId: "native-alpha",
  },
];

test("a revisioned native library loads and saves without the red banner", async ({ page }) => {
  const saves: { baseRevision?: number; revision?: number }[] = [];
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "tr");
  });
  await page.route("**/api/**", (route) =>
    route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, json: {} }));
  await page.route("**/api/library", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, json: { state, revision: 7, exists: true } });
      return;
    }
    const body = route.request().postDataJSON() as { state: LibraryState; baseRevision: number };
    saves.push({ baseRevision: body.baseRevision });
    await route.fulfill({
      status: 200,
      json: { state: body.state, revision: 8, exists: true },
    });
  });
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: files }));
  await page.route("**/api/media?**", (route) => route.fulfill({ status: 200, body: "" }));

  await page.goto(APP_URL);
  await page.getByRole("button", { name: "Kitaplığım", exact: true }).click();
  const like = page.getByRole("button", { name: /Alpha.*beğen/i }).first();
  await expect(like).toBeVisible();
  await like.click();
  await expect.poll(() => saves.length).toBeGreaterThan(0);
  expect(saves[0]?.baseRevision).toBe(7);

  await expect(page.getByText(/Kütüphane dosyası okunamadı/)).toHaveCount(0);
  await expect(page.getByText(/Kütüphane kaydı sunucu boyut sınırını aştı/)).toHaveCount(0);
});