import { expect, test } from "@playwright/test";

import { UPDATER_ENABLED } from "../src/lib/build-flavor";
import {
  APP_URL,
  AVAILABLE,
  markDesktop,
  openSettings,
  serveStatus,
  watchExternal,
} from "./update-fixtures";

test.use({ channel: "chromium" });
test.skip(!UPDATER_ENABLED, "this build ships without the updater");

const NOTICE = { hasText: "Güncelleme var" } as const;

// The startup check and the notice must not reach past this machine.
const externalByPage = new WeakMap<object, string[]>();
test.beforeEach(({ page }) => {
  externalByPage.set(page, watchExternal(page));
});
test.afterEach(({ page }) => {
  expect(externalByPage.get(page) ?? []).toEqual([]);
});

test("the startup check waits, announces once and the notice can be dismissed", async ({ page }) => {
  await markDesktop(page);
  const statusCalls = await serveStatus(page, AVAILABLE);

  // The test build turns the 15 s startup delay into 0 ms; the unit suite
  // proves the shipped delay stays 15 000 ms.
  await page.goto(`${APP_URL}?update-check-now=1`);
  const notice = page.getByRole("status").filter(NOTICE);
  await expect(notice).toBeVisible({ timeout: 15_000 });
  await expect(notice).toContainText("Turkify 1.1.0 çıktı.");
  const noticeBox = await notice.boundingBox();
  expect(noticeBox).not.toBeNull();
  expect(noticeBox!.x).toBeGreaterThan(640);
  expect(noticeBox!.y).toBeLessThan(140);
  expect(statusCalls()).toBe(1);

  // One check, not a poll.
  await page.waitForTimeout(600);
  expect(statusCalls()).toBe(1);

  await page.getByRole("button", { name: "Bildirimi kapat" }).click();
  await expect(notice).toHaveCount(0);
});

test("the notice opens Settings and leaves the card on the same answer", async ({ page }) => {
  await markDesktop(page);
  const statusCalls = await serveStatus(page, AVAILABLE);
  await page.goto(`${APP_URL}?update-check-now=1`);

  const notice = page.getByRole("status").filter(NOTICE);
  await expect(notice).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Güncellemeye git" }).click();

  await expect(page.getByRole("heading", { name: "Güncellemeler", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog")).toContainText("Yeni sürüm hazır: 1.1.0");
  await expect(notice).toHaveCount(0);
  expect(statusCalls()).toBe(1);
});

test("a plain browser (the iPhone PWA) never checks and never shows the card", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("turkify:locale:v1", "tr"));
  const statusCalls = await serveStatus(page, AVAILABLE);

  await page.goto(`${APP_URL}?update-check-now=1`);
  await page.waitForTimeout(1_200);
  await expect(page.getByRole("status").filter(NOTICE)).toHaveCount(0);
  await openSettings(page);
  await expect(page.getByRole("heading", { name: "Güncellemeler", exact: true })).toHaveCount(0);
  expect(statusCalls()).toBe(0);
});

test("an old package without the route shows neither notice nor card", async ({ page }) => {
  await markDesktop(page);
  const statusCalls = await serveStatus(page, { error: "not found" }, 404);

  await page.goto(`${APP_URL}?update-check-now=1`);
  await page.waitForTimeout(800);
  await expect(page.getByRole("status").filter(NOTICE)).toHaveCount(0);
  await openSettings(page);
  await expect(page.getByRole("heading", { name: "Güncellemeler", exact: true })).toHaveCount(0);
  expect(statusCalls()).toBe(1);
});
