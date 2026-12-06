import { expect, test } from "@playwright/test";

import { UPDATER_ENABLED } from "../src/lib/build-flavor";
import { MESSAGES } from "../src/lib/i18n";
import { APP_URL, AVAILABLE, markDesktop, serveStatus } from "./update-fixtures";

test.use({ channel: "chromium" });
test.skip(!UPDATER_ENABLED, "this build ships without the updater");

const NOTICE = { hasText: MESSAGES.tr.updates.noticeTitle } as const;

test("dismissal is remembered for the same version across reloads", async ({ page }) => {
  await markDesktop(page);
  const statusCalls = await serveStatus(page, AVAILABLE);

  await page.goto(`${APP_URL}?update-check-now=1`);
  const notice = page.getByRole("status").filter(NOTICE);
  await expect(notice).toBeVisible({ timeout: 15_000 });

  await page.getByRole("button", { name: "Bildirimi kapat" }).click();
  await expect(notice).toHaveCount(0);
  expect(
    await page.evaluate(() => localStorage.getItem("turkify:update-notice-dismissed:v1")),
  ).toBe("1.1.0");

  await page.reload();
  await expect.poll(statusCalls).toBeGreaterThan(1);
  await page.waitForTimeout(500);
  await expect(page.getByRole("status").filter(NOTICE)).toHaveCount(0);
});