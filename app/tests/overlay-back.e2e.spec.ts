import { expect, test } from "@playwright/test";

import { browserBack, nav, openApp, trackExternalRequests } from "./back-navigation-fixtures";

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

let external: { count: number };
test.beforeEach(async ({ context }) => {
  external = await trackExternalRequests(context);
});
test.afterEach(() => {
  expect(external.count, "external network calls").toBe(0);
});

test("back closes a track picker before its detail page", async ({ page }) => {
  await openApp(page);
  await nav(page).getByRole("button", { name: "Library", exact: true }).click();
  await page.getByRole("button", { name: /^Road Trip/ }).click();
  await page.locator('button[title="Add to playlist"]').click();
  const choice = page.getByRole("button", { name: "Road Trip (1 song)", exact: true });
  await expect(choice).toBeVisible();

  await browserBack(page);
  await expect(choice).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Road Trip" })).toBeVisible();
});

test("back closes a search-result picker without losing the results", async ({ page }) => {
  await openApp(page);
  await page.route("**/api/format?**", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "no probe" }) }));
  await page.route("**/api/search?**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ results: [{
      id: "external-1",
      title: "External Song",
      artist: "External Artist",
      album: "External Album",
      duration: 120,
      cover: "/covers/demo-01.svg",
      source: "spotify",
      externalUrl: "https://example.invalid/song",
      previewUrl: null,
    }] }),
  }));
  await nav(page).getByRole("button", { name: "Search", exact: true }).click();
  await page.locator("#search-input").fill("external");
  await page.locator("#search-input").press("Enter");
  await page.locator('button[title="Add to playlist"]').click();
  const choice = page.getByRole("button", { name: "Road Trip (1 song)", exact: true });
  await expect(choice).toBeVisible();

  await browserBack(page);
  await expect(choice).toHaveCount(0);
  await expect(page.getByText("External Song", { exact: true })).toBeVisible();
  await expect(page.locator("#search-input")).toHaveValue("external");
});

test("back collapses the YouTube key steps before leaving Settings", async ({ page }) => {
  await openApp(page);
  await nav(page).getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "How do I get one?", exact: true }).click();
  await expect(page.getByRole("button", { name: "Hide the steps", exact: true })).toBeVisible();

  await browserBack(page);
  await expect(page.getByRole("button", { name: "How do I get one?", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
});
