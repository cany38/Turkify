import { expect, test } from "@playwright/test";

import {
  openApp,
  openRoomForBack,
  swipe,
  trackExternalRequests,
} from "./back-navigation-fixtures";

/*
 * R8b: the installed iOS app gets its own left-edge back swipe. A drag that
 * starts on a slider belongs to the slider and must never go back.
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

test("iOS edge swipe goes back; a swipe starting on a slider does not", async ({ page }) => {
  await openApp(page, { standalone: true });
  await openRoomForBack(page, { playerAndMenu: false });

  await swipe(page, "main");
  await expect(page.getByRole("heading", { name: "Road Trip" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Playlists" })).toBeVisible();

  // A drag that starts on a range slider is the slider's, never a back swipe.
  await page.getByRole("button", { name: "Remix settings" }).click();
  await expect(page.locator("#remix-speed")).toBeVisible();
  await swipe(page, "#remix-speed");
  await expect(page.locator("#remix-speed")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Playlists" })).toBeVisible();

  // Short or vertical drags do not go back either.
  await swipe(page, "main", 6, 60);
  await expect(page.getByRole("heading", { name: "Playlists" })).toBeVisible();
});
