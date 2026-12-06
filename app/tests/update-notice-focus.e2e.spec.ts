import { expect, test } from "@playwright/test";

import { UPDATER_ENABLED } from "../src/lib/build-flavor";
import { MESSAGES } from "../src/lib/i18n";
import { APP_URL, AVAILABLE, markDesktop, serveStatus } from "./update-fixtures";

test.use({ channel: "chromium" });
test.skip(!UPDATER_ENABLED, "this build ships without the updater");

const NOTICE = { hasText: MESSAGES.tr.updates.noticeTitle } as const;

test("auto-dismiss waits while keyboard focus is inside the notice", async ({ page }) => {
  await markDesktop(page);
  await serveStatus(page, AVAILABLE);

  await page.goto(`${APP_URL}?update-check-now=1`);
  const notice = page.getByRole("status").filter(NOTICE);
  await expect(notice).toBeVisible({ timeout: 15_000 });

  const close = page.getByRole("button", { name: "Bildirimi kapat" });
  await close.focus();
  await expect(close).toBeFocused();

  // The 12 s auto-dismiss timer fires while focus is inside; the notice must
  // stay put rather than dropping focus to the body.
  await page.waitForTimeout(12_500);
  await expect(notice).toBeVisible();
  await expect(close).toBeFocused();

  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(notice).toHaveCount(0);
  expect(
    await page.evaluate(() => localStorage.getItem("turkify:update-notice-dismissed:v1")),
  ).toBe("1.1.0");
});