import { expect, test, type Page } from "@playwright/test";

import { ACCESS_STORAGE_KEY } from "../src/lib/access-gate";
import { makeAccessGateTestParams, TEST_ACCESS_PASSWORD } from "./access-gate-fixtures";

const GATE_URL =
  process.env.TURKIFY_ACCESS_GATE_URL ?? "http://localhost:3400/?access-gate-e2e=1";

test.setTimeout(60_000);

async function gotoGate(page: Page) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await page.goto(GATE_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
      return;
    } catch (error) {
      lastError = error;
      await page.waitForTimeout(1000);
    }
  }
  throw lastError;
}

async function openGate(page: Page) {
  const params = await makeAccessGateTestParams();
  await page.addInitScript((testParams) => {
    (window as unknown as { __TURKIFY_ACCESS_GATE_TEST_PARAMS__: typeof testParams })
      .__TURKIFY_ACCESS_GATE_TEST_PARAMS__ = testParams;
  }, params);
  await gotoGate(page);
  await expect(page.getByLabel("Şifre")).toBeVisible({ timeout: 30_000 });
}

async function submitPassword(page: Page) {
  await page.getByLabel("Şifre").fill(TEST_ACCESS_PASSWORD);
  await page.getByRole("button", { name: "Aç", exact: true }).click();
}

test("storage read failure leaves the gate usable with a non-password error", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Storage.prototype, "getItem", {
      configurable: true,
      value: () => {
        throw new DOMException("Storage blocked", "SecurityError");
      },
    });
  });
  await openGate(page);
  const alert = page.locator('p[role="alert"]');
  await expect(alert).toBeVisible();
  await expect(alert).not.toHaveText("Şifre yanlış");
  await expect(alert).toContainText("depolama");
});

test("storage write failure after the right password is not a wrong password", async ({ page }) => {
  await page.addInitScript(() => {
    const original = Storage.prototype.setItem;
    Object.defineProperty(Storage.prototype, "setItem", {
      configurable: true,
      value: function (key: string, value: string) {
        if (key === "turkify:access:v1") {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        original.call(this, key, value);
      },
    });
  });
  await openGate(page);
  await submitPassword(page);
  const alert = page.locator('p[role="alert"]');
  await expect(alert).toBeVisible();
  await expect(alert).not.toHaveText("Şifre yanlış");
  await expect(alert).toContainText("depolama");
  await expect(page.getByRole("button", { name: "Aç", exact: true })).toBeEnabled();
  await expect(page.locator("nav")).toHaveCount(0);
});

test("correct password opens the gate when WebCrypto subtle is unavailable", async ({ page }) => {
  const params = await makeAccessGateTestParams();
  // The gate is the subject here; keep the unlocked app from hitting the
  // platform's API routes (Android's library scan can block the dev server).
  await page.route("**/api/**", (route) => route.abort());
  await page.addInitScript((testParams) => {
    (window as unknown as { __TURKIFY_ACCESS_GATE_TEST_PARAMS__: typeof testParams })
      .__TURKIFY_ACCESS_GATE_TEST_PARAMS__ = testParams;
    Object.defineProperty(window.crypto, "subtle", {
      configurable: true,
      get: () => undefined,
    });
  }, params);
  await gotoGate(page);
  await submitPassword(page);
  await page.locator("nav").first().waitFor({ timeout: 30_000 });
  const stored = await page.evaluate((key) => localStorage.getItem(key), ACCESS_STORAGE_KEY);
  expect(stored).toBe(params.fingerprint);
  // Let the freshly unlocked app settle before the context is torn down;
  // otherwise the next test's navigation can be aborted on slow Android runs.
  await page.waitForTimeout(1000);
});

test("a crypto failure is not shown as a wrong password", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window.crypto, "subtle", {
      configurable: true,
      value: {
        importKey: () => Promise.reject(new Error("crypto unavailable")),
        deriveBits: () => Promise.reject(new Error("crypto unavailable")),
      },
    });
  });
  await openGate(page);
  await submitPassword(page);
  const alert = page.locator('p[role="alert"]');
  await expect(alert).toBeVisible();
  await expect(alert).not.toHaveText("Şifre yanlış");
  await expect(alert).toContainText("doğrulanamadı");
});