import { expect, test, type Page } from "@playwright/test";

const APP_URL = process.env.TURKIFY_TEST_URL ?? `http://127.0.0.1:${process.env.TURKIFY_TEST_PORT ?? "3400"}`;
const TRACKS = [
  ["gece.mp3", "Gece", "Aylin", "Neon", 220],
  ["sokak.mp3", "Sokak", "Bora", "Beton", 200],
  ["yaz.mp3", "Yaz", "Ceren", "Sahil", 210],
] as const;
const HISTORY = Object.fromEntries(TRACKS.map(([file], index) => [
  `disk-${file}`,
  { count: 20 - index * 2, lastPlayed: new Date(2026, 11, 10 - index, 22).getTime() },
]));

async function prepare(page: Page) {
  await page.clock.setFixedTime(new Date("2026-12-15T20:30:00"));
  await page.addInitScript((listening) => {
    if (sessionStorage.getItem("twin-seeded")) return;
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "tr");
    localStorage.setItem("turkify:listening-history:v1", JSON.stringify(listening));
    sessionStorage.setItem("twin-seeded", "1");
  }, HISTORY);
  await page.route("**/api/media/list", (route) => route.fulfill({
    status: 200,
    json: TRACKS.map(([fileName, title, artist, album, duration], index) => ({
      fileName, title, artist, album, duration, size: 2_000_000 + index, modifiedAt: Date.now(),
    })),
  }));
  await page.route("**/api/media?f=*.mp3", (route) => route.fulfill({ status: 204 }));
  await page.route("**/api/device-keys?pulled=1", (route) => route.fulfill({ status: 200, json: { bundle: null } }));
  await page.route("**/api/library", (route) => route.fulfill({
    status: 200,
    json: { state: { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] }, revision: 1 },
  }));
  await page.route("https://itunes.apple.com/**", (route) => route.fulfill({ status: 200, json: { resultCount: 0, results: [] } }));
  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
}

async function openWrapped(page: Page) {
  const entry = page.getByTestId("wrapped-entry");
  await expect(entry).toBeVisible({ timeout: 30_000 });
  await entry.click();
  await expect(page.getByRole("dialog", { name: "Turkify Wrapped yıllık özeti" })).toBeVisible();
}

async function openTwin(page: Page) {
  await openWrapped(page);
  for (let index = 1; index < 7; index += 1) {
    await page.getByRole("button", { name: "Sonraki kart" }).click();
  }
  await expect(page.getByTestId("wrapped-audio-twin")).toBeVisible({ timeout: 20_000 });
}

test.use({ channel: "chromium", serviceWorkers: "block", viewport: { width: 390, height: 844 } });

test("a real twin appears as slide seven, previews a gift, then uses its cache", async ({ page }) => {
  let twinCalls = 0;
  const resolveCalls: string[] = [];
  await page.route("**/api/wrapped/audio-twin", async (route) => {
    twinCalls += 1;
    const body = route.request().postDataJSON() as { topArtists?: unknown[]; userPeakHour?: number };
    expect(body.topArtists?.length).toBeGreaterThan(0);
    expect(body.userPeakHour).toBe(22);
    await route.fulfill({
      status: 200,
      json: {
        available: true,
        year: 2026,
        sharedArtists: ["Aylin"],
        city: { city: "Berlin", country: "Germany", region: "", artistCount: 1 },
        peakHours: { start: 22, end: 1 },
        userPeakHour: 22,
        gift: { trackName: "Gift Song", artistName: "Real Artist", releaseName: "Album", caaReleaseMbid: "mbid" },
      },
    });
  });
  await page.route("**/api/stream/resolve?*", async (route) => {
    resolveCalls.push(route.request().url());
    await route.fulfill({ status: 200, json: { ready: true, cached: true } });
  });
  await page.route("**/api/stream?*", (route) => route.fulfill({ status: 204 }));
  await prepare(page);
  await openTwin(page);
  await expect(page.getByText("Müzik İkizin")).toBeVisible();
  await expect(page.getByText(/Berlin, Germany/)).toBeVisible();
  await expect(page.getByText(/22:00 – 01:00/)).toBeVisible();
  await expect(page.getByText("Gift Song")).toBeVisible();
  await expect(page.getByTestId("wrapped-audio-twin")).not.toContainText(/burç|zodiac/i);
  expect(twinCalls).toBe(1);
  await page.getByTestId("wrapped-audio-twin-play").click();
  await expect.poll(() => resolveCalls.length).toBeGreaterThan(0);
  expect(resolveCalls.some((url) => url.includes("title=Gift+Song") && url.includes("artist=Real+Artist"))).toBe(true);

  await page.getByRole("button", { name: "Kapat" }).click();
  await openTwin(page);
  expect(twinCalls).toBe(1);
});

test("no real intersection hides the Audio Twin slide completely", async ({ page }) => {
  await page.route("**/api/wrapped/audio-twin", (route) => route.fulfill({ status: 200, json: { available: false } }));
  await prepare(page);
  await openWrapped(page);
  await expect(page.getByTestId("wrapped-audio-twin")).toHaveCount(0);
  await expect(page.getByTestId("wrapped-slide-7")).toHaveCount(0);
  await expect(page.locator(".wrapped-progress__segment")).toHaveCount(6);
  await expect(page.locator(".wrapped-counter")).toHaveText("1 / 6");
});
