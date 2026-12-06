import { expect, test } from "@playwright/test";

import { UPDATER_ENABLED } from "../src/lib/build-flavor";
import { APP_URL, AVAILABLE, markDesktop, openSettings, serveStatus } from "./update-fixtures";

test.use({ channel: "chromium" });
test.skip(!UPDATER_ENABLED, "this build ships without the updater");

test("update dialog takes focus, contains Tab and restores its opener", async ({ page }) => {
  await markDesktop(page);
  await serveStatus(page, AVAILABLE);
  await page.goto(APP_URL);
  await openSettings(page);

  const opener = page.getByRole("button", { name: "Güncelle", exact: true });
  await opener.click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const close = dialog.getByRole("button", { name: "Kapat", exact: true }).first();
  await expect(close).toBeFocused();

  await page.keyboard.press("Shift+Tab");
  const buttons = dialog.getByRole("button");
  await expect(buttons.last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});