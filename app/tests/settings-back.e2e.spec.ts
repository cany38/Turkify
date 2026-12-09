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

test("back closes a Settings subpage before leaving Settings", async ({ page }) => {
  await openApp(page);
  await nav(page).getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Add device", exact: true }).click();
  await expect(page.getByPlaceholder("Living room PC")).toBeVisible();

  await browserBack(page);
  await expect(page.getByPlaceholder("Living room PC")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();

  await browserBack(page);
  await expect(page.locator("#home-title")).toBeVisible();
});
