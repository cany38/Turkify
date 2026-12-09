import { expect, test, type Page } from "@playwright/test";

import { ACCESS_STORAGE_KEY } from "../src/lib/access-gate";
import { makeAccessGateTestParams, TEST_ACCESS_PASSWORD } from "./access-gate-fixtures";

const GATE_URL = process.env.TURKIFY_ACCESS_GATE_URL ?? "http://localhost:3400/?access-gate-e2e=1";
let externalRequests: string[];

test.beforeEach(async ({ page }) => {
  externalRequests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
      externalRequests.push(request.url());
    }
  });
  const params = await makeAccessGateTestParams();
  await page.addInitScript((testParams) => {
    (window as unknown as { __TURKIFY_ACCESS_GATE_TEST_PARAMS__: typeof testParams })
      .__TURKIFY_ACCESS_GATE_TEST_PARAMS__ = testParams;
  }, params);
});

test.afterEach(() => {
  expect(externalRequests).toEqual([]);
});

async function unlock(page: Page) {
  await page.goto(GATE_URL);
  await page.getByLabel("Şifre").fill(TEST_ACCESS_PASSWORD);
  await page.getByRole("button", { name: "Aç", exact: true }).click();
  await page.locator("nav").first().waitFor({ timeout: 30_000 });
}

test("closed gate mounts no app and makes no API request", async ({ page }) => {
  const apiRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) apiRequests.push(request.url());
  });
  await page.goto(GATE_URL);
  await expect(page.getByLabel("Şifre")).toBeVisible();
  await expect(page.locator("nav")).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(apiRequests).toEqual([]);
});

test("wrong password shows an error and locks the button", async ({ page }) => {
  await page.goto(GATE_URL);
  await page.getByLabel("Şifre").fill("wrong-pass-456");
  await page.getByRole("button", { name: "Aç", exact: true }).click();
  await expect(page.getByText("Şifre yanlış", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Aç", exact: true })).toBeDisabled();
  await expect(page.locator("nav")).toHaveCount(0);
});

test("correct password opens the app and stores only the fingerprint", async ({ page }) => {
  const params = await makeAccessGateTestParams();
  await unlock(page);
  const stored = await page.evaluate((key) => localStorage.getItem(key), ACCESS_STORAGE_KEY);
  expect(stored).toBe(params.fingerprint);
  expect(stored).not.toBe(TEST_ACCESS_PASSWORD);
});

test("a granted record survives reload", async ({ page }) => {
  await unlock(page);
  await page.reload();
  await page.locator("nav").first().waitFor({ timeout: 30_000 });
  await expect(page.getByLabel("Şifre")).toHaveCount(0);
});

test("deleting the access record brings the gate back", async ({ page }) => {
  await unlock(page);
  await page.evaluate((key) => localStorage.removeItem(key), ACCESS_STORAGE_KEY);
  await page.reload();
  await expect(page.getByLabel("Şifre")).toBeVisible();
  await expect(page.locator("nav")).toHaveCount(0);
});

test("an already-open native vault skips the second password screen", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as {
      __turkifyUiNative: { status: () => Promise<string> };
    }).__turkifyUiNative = {
      // The iOS bridge is a WKScriptMessageHandlerWithReply: status answers
      // with a promise, not a plain value.
      status: async () => JSON.stringify({ locked: false, version: "1.6.5" }),
    };
  });
  await page.goto(GATE_URL);
  await page.locator("nav").first().waitFor({ timeout: 30_000 });
  await expect(page.getByLabel("Şifre")).toHaveCount(0);
});

test("a locked native vault never bypasses the web gate", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as {
      __turkifyUiNative: { status: () => Promise<string> };
    }).__turkifyUiNative = {
      status: async () => JSON.stringify({ locked: true, version: "1.6.5" }),
    };
  });
  await page.goto(GATE_URL);
  await expect(page.getByLabel("Şifre")).toBeVisible();
  await expect(page.locator("nav")).toHaveCount(0);
});
