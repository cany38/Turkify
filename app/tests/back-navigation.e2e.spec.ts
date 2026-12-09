import { expect, test } from "@playwright/test";

import {
  browserBack,
  nav,
  openApp,
  openRoomForBack,
  playerDialog,
  trackExternalRequests,
} from "./back-navigation-fixtures";

/*
 * R8b: the iOS copy keeps one navigation stack. The browser back button (and
 * the Android bridge) closes the top level only; a close button leaves no
 * ghost entry behind.
 */

test.use({
  serviceWorkers: "block",
  viewport: { width: 390, height: 844 },
  hasTouch: true,
});

let external: { count: number };

test.beforeEach(async ({ context }) => {
  external = await trackExternalRequests(context);
});

test.afterEach(() => {
  expect(external.count, "external network calls").toBe(0);
});

test("back walks menu, player, detail, Library, Search (text kept), Home", async ({ page }) => {
  await openApp(page);
  await nav(page).getByRole("button", { name: "Search", exact: true }).click();
  await page.locator("#search-input").fill("trakella");
  await expect(page.locator("#search-input")).toHaveValue("trakella");

  await openRoomForBack(page, { playerAndMenu: true });

  await browserBack(page);
  await expect(page.getByRole("dialog", { name: "Song options" })).toHaveCount(0);
  await expect(playerDialog(page)).not.toHaveClass(/pointer-events-none/);

  await browserBack(page);
  await expect(playerDialog(page)).toHaveClass(/pointer-events-none/);
  await expect(page.getByRole("heading", { name: "Road Trip" })).toBeVisible();

  await browserBack(page);
  await expect(page.getByRole("heading", { name: "Road Trip" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Playlists" })).toBeVisible();

  await browserBack(page);
  await expect(page.locator("#search-input")).toHaveValue("trakella");

  await browserBack(page);
  await expect(page.locator("#home-title")).toBeVisible();
  await expect(page.locator("#search-input")).toHaveCount(0);

  // Root: iOS does nothing at all, the app stays where it is.
  await browserBack(page);
  await expect(page.locator("#home-title")).toBeVisible();
  expect(await page.evaluate(() => window.__turkifyBack?.() ?? null)).toBe(false);
});

test("a close button leaves no ghost history entry", async ({ page }) => {
  await openApp(page);
  await openRoomForBack(page, { playerAndMenu: true });

  // Close the menu with its own button: one back must close the player now.
  await playerDialog(page).getByRole("button", { name: "Song options" }).click();
  await expect(page.getByRole("dialog", { name: "Song options" })).toHaveCount(0);
  await browserBack(page);
  await expect(playerDialog(page)).toHaveClass(/pointer-events-none/);

  // Close the player with its chevron: one back must leave the detail page.
  await page.getByRole("button", { name: "Open the full-screen player" }).click();
  await expect(playerDialog(page)).not.toHaveClass(/pointer-events-none/);
  await page.getByRole("button", { name: "Close the player" }).click();
  await expect(playerDialog(page)).toHaveClass(/pointer-events-none/);
  await browserBack(page);
  await expect(page.getByRole("heading", { name: "Road Trip" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Playlists" })).toBeVisible();

  // The visible back button on the detail page also leaves one step only.
  await page.getByRole("button", { name: /^Road Trip/ }).click();
  await page.getByRole("button", { name: "Back to library" }).click();
  await expect(page.getByRole("heading", { name: "Playlists" })).toBeVisible();
  await browserBack(page);
  await expect(page.locator("#home-title")).toBeVisible();
});

test("a back step puts the old scroll position back", async ({ page }) => {
  await openApp(page);
  await nav(page).getByRole("button", { name: "Library", exact: true }).click();
  await page.evaluate(() => window.scrollTo(0, 180));
  const leftAt = await page.evaluate(() => window.scrollY);
  expect(leftAt).toBeGreaterThan(100);

  await page.getByRole("button", { name: /^Road Trip/ }).click();
  await expect(page.getByRole("heading", { name: "Road Trip" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(2);

  await page.getByRole("button", { name: "Back to library" }).click();
  await expect(page.getByRole("heading", { name: "Playlists" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(leftAt - 8);
});

test("the Android bridge reports whether a level was closed", async ({ page }) => {
  await openApp(page);
  const bridge = () => page.evaluate(() => window.__turkifyBack?.() ?? null);
  expect(await bridge()).toBe(false);
  await nav(page).getByRole("button", { name: "Library", exact: true }).click();
  expect(await bridge()).toBe(true);
  await expect(page.locator("#home-title")).toBeVisible();
  expect(await bridge()).toBe(false);
  await expect(page.locator("#home-title")).toBeVisible();
});
