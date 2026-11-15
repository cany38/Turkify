import { expect, test } from "@playwright/test";

const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3400";

test.use({ channel: "msedge" });

test.beforeEach(async ({ page }) => {
  // The labels asserted here are English; pin the locale instead of relying on
  // the default one.
  await page.addInitScript(() => localStorage.setItem("turkify:locale:v1", "en"));
});

test("Edge exposes the playing and restored track through its native media session", async ({ page }) => {
  await page.route("**/api/media/list", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/library", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: null }) }),
  );

  await page.goto(APP_URL);
  await page.getByRole("tab", { name: "All songs", exact: true }).click();
  await page.getByRole("button", { name: "Play Aria Math", exact: true }).click();

  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe("Aria Math");
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.playbackState)).toBe("playing");

  await page.reload();
  await expect(page.getByText("Aria Math", { exact: true }).last()).toBeVisible();
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe("Aria Math");
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.playbackState)).toBe("paused");
});
