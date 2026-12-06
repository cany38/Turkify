import { expect, test } from "@playwright/test";

import { trackExternalRequests } from "./back-navigation-fixtures";

/*
 * R8: the Android build is an update host through the native bridge. The card
 * reads the same JSON contract as the desktop build, and the install button
 * walks the permission hand-off before the system installer takes over.
 */

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

let external: { count: number };

test.beforeEach(async ({ context }) => {
  external = await trackExternalRequests(context);
});

test.afterEach(() => {
  expect(external.count, "external network calls").toBe(0);
});

test("the Android update card installs after the permission hand-off", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
    window.__TURKIFY_APP__ = { shell: "tauri", version: null, mode: "android" };
  });

  let installs = 0;
  let permissions = 0;
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await page.route("**/api/update/status", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        current: "1.1.103",
        available: true,
        supported: true,
        version: "1.1.104",
        notes: "Back navigation",
        date: null,
      }),
    }));
  await page.route("**/api/update/install", (route) => {
    installs += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(installs === 1
        ? { ok: false, needsPermission: true }
        : { ok: true, needsPermission: false, openedBrowser: true }),
    });
  });
  await page.route("**/api/update/permission", (route) => {
    permissions += 1;
    return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });

  await page.goto("/");
  await page.getByRole("navigation", { name: "Mobile navigation" })
    .getByRole("button", { name: "Settings", exact: true }).click();

  await expect(page.getByRole("heading", { name: "Updates" })).toBeVisible();
  await expect(page.getByText("1.1.103")).toBeVisible();
  await expect(page.getByText("New version ready: 1.1.104")).toBeVisible();

  const install = page.getByRole("button", { name: "Update", exact: true });
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await install.scrollIntoViewIfNeeded();
  await install.click();
  await expect(page.getByRole("alert").filter({ hasText: "Install permission is required" })).toBeVisible();
  expect(permissions).toBe(1);

  await install.scrollIntoViewIfNeeded();
  await install.click();
  await expect(page.getByText("The download page opened in your browser. Download and install the APK to update.")).toBeVisible();
  await expect(page.getByText("Installation started. The app will reopen in a moment.")).toHaveCount(0);
  await expect(install).toBeVisible();
  await expect(page.getByRole("button", { name: "Check for updates" })).toBeEnabled();
  expect(installs).toBe(2);
});
