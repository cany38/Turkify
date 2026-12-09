import { expect, test } from "@playwright/test";

import { nav, trackExternalRequests } from "./back-navigation-fixtures";

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

let external: { count: number };
test.beforeEach(async ({ context }) => {
  external = await trackExternalRequests(context);
});
test.afterEach(() => {
  expect(external.count, "external network calls").toBe(0);
});

test("startup checks once and the update card is localized in all three languages", async ({ page }) => {
  let checks = 0;
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
    window.__TURKIFY_APP__ = { shell: "tauri", version: null, mode: "android" };
  });
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await page.route("**/api/update/status", (route) => {
    checks += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        current: "1.6.5",
        currentVersionCode: 160,
        available: true,
        supported: true,
        version: "1.6.2",
        versionCode: 161,
        notes: "Back navigation",
        url: "https://example.invalid/Turkify-Android.apk",
        sha256: "a".repeat(64),
        size: 1234,
        date: null,
      }),
    });
  });

  await page.goto("/?update-check-now=1");
  await nav(page).getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Updates", exact: true })).toBeVisible();
  await expect(page.getByText("Back navigation", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  expect(checks).toBe(1);

  await page.locator("button").filter({ hasText: /^AZ$/ }).click();
  await expect(page.getByRole("heading", { name: "Yeniləmələr", exact: true })).toBeVisible();
  await page.locator("button").filter({ hasText: /^TR$/ }).click();
  await expect(page.getByRole("heading", { name: "Güncellemeler", exact: true })).toBeVisible();
  await page.locator("button").filter({ hasText: /^EN$/ }).click();
  await expect(page.getByRole("heading", { name: "Updates", exact: true })).toBeVisible();
  expect(checks).toBe(1);
});
