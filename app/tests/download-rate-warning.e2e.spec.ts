import { expect, test } from "@playwright/test";

const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3400";
const STORAGE_KEY = "turkify:download-rate-warning:v1";

test.use({ channel: "chromium", viewport: { width: 900, height: 700 } });

test("shows the saved rate warning and closes it without a second warning", async ({ page }) => {
  await page.addInitScript(({ key }) => {
    if (localStorage.getItem(key)) return;
    const now = Date.now();
    localStorage.setItem(key, JSON.stringify({
      downloads: Array.from({ length: 701 }, () => now),
      lastWarningAt: null,
      activeWarning: null,
    }));
  }, { key: STORAGE_KEY });

  await page.goto(APP_URL);
  const warning = page.locator('[role="alert"]').filter({ hasText: "701" });
  await expect(warning).toBeVisible({ timeout: 30_000 });
  await expect(warning).toContainText("800");

  await warning.getByRole("button").click();
  await expect(warning).toBeHidden();

  await page.reload();
  await expect(page.locator('[role="alert"]').filter({ hasText: "701" })).toHaveCount(0);
});
