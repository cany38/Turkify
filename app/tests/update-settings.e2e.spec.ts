import { expect, test } from "@playwright/test";

import { UPDATER_ENABLED } from "../src/lib/build-flavor";
import {
  APP_URL,
  AVAILABLE,
  markDesktop,
  openSettings,
  RELEASES_URL,
  serveStatus,
  watchExternal,
} from "./update-fixtures";

test.use({ channel: "chromium" });
test.skip(!UPDATER_ENABLED, "this build ships without the updater");

const CARD = { name: "Güncellemeler", exact: true } as const;

// Every state below must stay on this machine: the card may point at the
// public Releases page, but no test or click may fetch it.
const externalByPage = new WeakMap<object, string[]>();
test.beforeEach(({ page }) => {
  externalByPage.set(page, watchExternal(page));
});
test.afterEach(({ page }) => {
  expect(externalByPage.get(page) ?? []).toEqual([]);
});

test("an available release shows its notes, current version and install progress", async ({ page }) => {
  await markDesktop(page);
  const statusCalls = await serveStatus(page, AVAILABLE);

  let releaseInstall: () => void = () => {};
  const installGate = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  let installCalls = 0;
  await page.route("**/api/update/install", async (route) => {
    installCalls += 1;
    await installGate;
    await route.fulfill({
      status: 200,
      contentType: "application/x-ndjson",
      body: '{"phase":"download","downloaded":40,"total":100}\n{"phase":"done"}\n',
    });
  });

  await page.goto(APP_URL);
  await openSettings(page);

  await expect(page.getByRole("heading", CARD)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Mevcut sürüm:", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("1.0.0", { exact: true })).toBeVisible();
  expect(statusCalls()).toBe(1);

  // The manual button works after the automatic first read.
  await page.getByRole("button", { name: "Güncellemeyi kontrol et" }).click();
  await expect.poll(statusCalls).toBe(2);

  await page.getByRole("button", { name: "Güncelle", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(AVAILABLE.notes!, { exact: true })).toBeVisible();

  await dialog.getByRole("button", { name: "Güncelle", exact: true }).click();
  await expect(page.getByRole("progressbar")).toBeVisible();
  expect(installCalls).toBe(1);

  releaseInstall();
  await expect(
    page.getByText("Kurulum başladı. Uygulama birazdan yeniden açılacak."),
  ).toBeVisible();
  await expect(page.getByRole("progressbar")).toHaveCount(0);
});

test("release notes follow the selected language", async ({ page }) => {
  await markDesktop(page);
  await page.addInitScript(() => localStorage.setItem("turkify:locale:v1", "en"));
  await serveStatus(page, {
    ...AVAILABLE,
    notes: "English fallback",
    notes_i18n: {
      tr: "Türkçe not",
      en: "English notes",
      az: "Azərbaycan notu",
    },
  });
  await page.goto(APP_URL);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Audio format" })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Update", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("English notes", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Türkçe not", { exact: true })).toHaveCount(0);
});

test("the latest version says so and offers no install button", async ({ page }) => {
  await markDesktop(page);
  await serveStatus(page, {
    current: "1.1.0",
    available: false,
    version: null,
    notes: null,
    date: null,
    supported: true,
  });
  await page.goto(APP_URL);
  await openSettings(page);

  await expect(page.getByRole("heading", CARD)).toBeVisible({ timeout: 15_000 });
  const badge = page.getByText("Sürümün güncel. Keyfine bak.");
  await expect(badge).toBeVisible();
  await expect(badge).toHaveCSS("color", "rgb(255, 255, 255)");
  await expect(badge).toHaveCSS("background-color", "rgb(30, 94, 58)");
  await expect(badge).toHaveCSS("box-shadow", "none");
  await expect(page.getByRole("button", { name: "Güncelle", exact: true })).toHaveCount(0);
});

test("the update menu sits under the YouTube backup key", async ({ page }) => {
  await markDesktop(page);
  await serveStatus(page, {
    current: "1.1.0",
    available: false,
    version: null,
    notes: null,
    date: null,
    supported: true,
  });
  await page.goto(APP_URL);
  await openSettings(page);

  const keyHeading = page.getByRole("heading", { name: "YouTube yedek anahtarı", exact: true });
  const updateHeading = page.getByRole("heading", CARD);
  await expect(keyHeading).toBeVisible({ timeout: 15_000 });
  const keyBox = await keyHeading.boundingBox();
  const updateBox = await updateHeading.boundingBox();
  expect(keyBox).not.toBeNull();
  expect(updateBox).not.toBeNull();
  expect(updateBox!.y).toBeGreaterThan(keyBox!.y);
});

test("a platform without an artifact keeps the card and opens Releases instead", async ({ page }) => {
  await markDesktop(page);
  await serveStatus(page, {
    current: "1.1.0",
    available: false,
    version: null,
    notes: null,
    date: null,
    supported: false,
  });
  await page.goto(APP_URL);
  await openSettings(page);

  await expect(page.getByRole("heading", CARD)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Bu platformda uygulama içi güncelleme yok.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Güncelle", exact: true })).toHaveCount(0);
  const releases = page.getByRole("link", { name: "Releases sayfasını aç" });
  await expect(releases).toBeVisible();
  await expect(releases).toHaveAttribute("href", RELEASES_URL);
});

test("a failed check shows the server's real error text", async ({ page }) => {
  await markDesktop(page);
  await serveStatus(page, { error: "feed unavailable" }, 500);
  await page.goto(APP_URL);
  await openSettings(page);

  await expect(page.getByRole("heading", CARD)).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByRole("alert").filter({ hasText: "feed unavailable" }),
  ).toBeVisible();
  await expect(page.getByText("Sürümün güncel. Keyfine bak.")).toHaveCount(0);
});

test("a failed install keeps the exact reason on screen and drops the progress bar", async ({ page }) => {
  await markDesktop(page);
  await serveStatus(page, AVAILABLE);
  await page.route("**/api/update/install", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/x-ndjson",
      body: '{"phase":"error","error":"signature verification failed"}\n',
    }),
  );
  await page.goto(APP_URL);
  await openSettings(page);

  await expect(page.getByRole("heading", CARD)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Güncelle", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Güncelle", exact: true }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "signature verification failed" }),
  ).toBeVisible();
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Güncelle", exact: true })).toBeVisible();
});

test("an install stream without a terminal event is not success", async ({ page }) => {
  await markDesktop(page);
  await serveStatus(page, AVAILABLE);
  await page.route("**/api/update/install", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/x-ndjson",
      body: '{"phase":"download","downloaded":40,"total":100}\n',
    }),
  );
  await page.goto(APP_URL);
  await openSettings(page);

  await expect(page.getByRole("heading", CARD)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Güncelle", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Güncelle", exact: true }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Update response ended before completion." }),
  ).toBeVisible();
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Güncelle", exact: true })).toBeVisible();
});

test("a schema-less success response is not treated as installed", async ({ page }) => {
  await markDesktop(page);
  await serveStatus(page, AVAILABLE);
  await page.route("**/api/update/install", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
  );
  await page.goto(APP_URL);
  await openSettings(page);

  await expect(page.getByRole("heading", CARD)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Güncelle", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Güncelle", exact: true }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Update response was not recognized." }),
  ).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Güncelle", exact: true })).toBeVisible();
});

test("a missing update route hides the card instead of showing a broken one", async ({ page }) => {
  await markDesktop(page);
  await serveStatus(page, { error: "not found" }, 404);
  await page.goto(APP_URL);
  await openSettings(page);

  await expect(page.getByRole("heading", { name: "Ses formatı" })).toBeVisible();
  await expect(page.getByRole("heading", CARD)).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: "not found" })).toHaveCount(0);
});
