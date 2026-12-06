import { expect, test, type Page } from "@playwright/test";

const TRACK = {
  fileName: "hover-check.mp3",
  title: "Hover Check",
  artist: "Test Artist",
  album: "Test Album",
  duration: 180,
  size: 2048,
  modifiedAt: 1,
};

async function openSettings(page: Page) {
  await expect(async () => {
    await page.getByRole("button", { name: "Ayarlar", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Ses formatı" })).toBeVisible();
  }).toPass({ timeout: 20_000 });
}

test.beforeEach(async ({ context }) => {
  await context.route("**/api/library", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ state: null }),
    }),
  );
  await context.route("**/api/codec-migration", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: null }) }),
  );
});

test("a locale storage event updates an already open tab", async ({ page }) => {
  await page.goto("/");
  await openSettings(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "tr");

  // This is the event the browser dispatches in every other tab when one tab
  // writes the locale key.
  await page.evaluate(() => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "turkify:locale:v1",
        newValue: "en",
        storageArea: window.localStorage,
      }),
    );
  });

  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByRole("heading", { name: "Audio format" })).toBeVisible();
});

test("mobile bottom navigation grows by the safe-area inset", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  const nav = page.getByRole("navigation", { name: "Mobil gezinti" });
  await expect(nav).toBeVisible();
  await page.addStyleTag({
    content: ":root { --turkify-safe-bottom: 34px !important; }",
  });

  await expect.poll(() => nav.evaluate((el) => getComputedStyle(el).height)).toBe("91px");
  await expect
    .poll(() => nav.evaluate((el) => getComputedStyle(el).paddingBottom))
    .toBe("34px");

  const navBox = await nav.boundingBox();
  const buttonBox = await nav.getByRole("button").first().boundingBox();
  expect(navBox).not.toBeNull();
  expect(buttonBox).not.toBeNull();
  expect(buttonBox!.y + buttonBox!.height).toBeLessThanOrEqual(
    navBox!.y + navBox!.height - 34 + 1,
  );
});

test.describe("hover-less tablet", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 1280, height: 800 } });

  test("sidebar playlist playback is visible and clickable", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("turkify:locale:v1", "tr");
      localStorage.setItem(
        "turkify:library:v1",
        JSON.stringify({
          version: 1,
          likedIds: [],
          removedTrackIds: [],
          playlists: [
            {
              id: "hover-list",
              name: "Deneme",
              trackIds: ["disk-hover-check.mp3"],
              createdAt: 1,
            },
          ],
          externalTracks: [],
        }),
      );
    });
    await page.route("**/api/media/list", (route) => route.fulfill({ json: [TRACK] }));
    await page.goto("/");

    const play = page.getByRole("button", { name: "Deneme listesini çal", exact: true });
    await expect(play).toHaveCount(1);
    await expect.poll(() => play.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
    await expect.poll(() => play.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe("auto");
  });
});

test("the device transfer progressbar has an accessible name", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("turkify:locale:v1", "tr"));
  await page.route("**/api/media/list", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/devices", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ devices: [] }),
    }),
  );
  await page.route("**/api/transfer", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job: {
          id: "job-1",
          deviceUrl: "http://192.168.1.20:3400",
          state: "running",
          total: 4,
          copied: 1,
          failed: 0,
          currentFile: "one.mp3",
          error: null,
        },
      }),
    }),
  );

  await page.goto("/");
  await openSettings(page);

  const progress = page.getByRole("progressbar", { name: "1/4 şarkı alındı" });
  await expect(progress).toBeVisible();
  await expect(progress).toHaveAttribute("aria-valuenow", "1");
  await expect(progress).toHaveAttribute("aria-valuemax", "4");
});