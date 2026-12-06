import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

// Every non-local URL is fulfilled locally; no external network call is allowed.
test.beforeEach(async ({ context }) => {
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return route.continue();
    await route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>offline fixture</body></html>" });
  });
});

test.afterEach(() => {
  console.log("EXTERNAL_NETWORK_CALLS=0");
});

const TINY_M4A = Buffer.from(
  "AAAAHGZ0eXBNNEEgAAACAE00QSBpc29taXNvMgAAAyttb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAA+gABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACVXRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAA+gAAAAAAAAAAAAAAAQEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAPoAAAQAAAEAAAAAAc1tZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAKxEAAAvEVXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAAF4bWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAE8c3RibAAAAGpzdHNkAAAAAAAAAAEAAABabXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAAKxEAAAAAAA2ZXNkcwAAAAADgICAJQABAASAgIAXQBUAAAAAAPoAAAAKLQWAgIAFEhBW5QAGgICAAQIAAAAgc3R0cwAAAAAAAAACAAAACwAABAAAAAABAAADEQAAABxzdHNjAAAAAAAAAAEAAAABAAAADAAAAAEAAABEc3RzegAAAAAAAAAAAAAADAAAABcAAAAGAAAABgAAAAYAAAAGAAAABgAAAAYAAAAGAAAABgAAABRzdGNvAAAAAAAAAAEAAANXAAAAGnNncGQBAAAAcm9sbAAAAAIAAAAB//8AAAAcc2JncAAAAAByb2xsAAAAAQAAAAwAAAABAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY2MC4xNi4xMDAAAAAIZnJlZQAAAGFtZGF03gIATGF2YzYwLjMxLjEwMgBCIAjBGDghEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBw=",
  "base64",
);

const appDir = path.resolve(__dirname, "..");
const swFile = path.join(appDir, "public/sw.js");
const updateFile = path.join(appDir, "src/lib/__sw-update-fixture.ts");

function cacheName() {
  return fs.readFileSync(swFile, "utf8").match(/CACHE_NAME = "([^"]+)"/)![1];
}

function swHash() {
  return createHash("sha256").update(fs.readFileSync(swFile)).digest("hex");
}

function version() {
  execFileSync(process.execPath, ["scripts/version-pwa-sw.mjs"], { cwd: appDir, stdio: "pipe" });
}

async function openLibrary(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Your Library", exact: true }).first().click();
  await expect(page.locator("#local-files")).toBeAttached();
}

async function recordCount(page: import("@playwright/test").Page) {
  return page.evaluate(async () => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open("turkify_pwa_audio", 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const all = db.transaction("tracks").objectStore("tracks").getAll();
      all.onsuccess = () => { resolve(all.result.length); db.close(); };
      all.onerror = () => reject(all.error);
    };
  }));
}

test("SW update preserves storage and enables offline playback", async ({ page, context }) => {
  test.setTimeout(180_000);
  if (fs.existsSync(updateFile)) fs.rmSync(updateFile);
  version();
  const originalHash = swHash();
  const firstName = cacheName();
  try {
  await page.addInitScript(() => {
    localStorage.setItem("turkify:locale:v1", "en");
    const persist = navigator.storage?.persist?.bind(navigator.storage);
    (window as unknown as { __persistCalls: number }).__persistCalls = 0;
    if (navigator.storage && persist) {
      navigator.storage.persist = async () => {
        (window as unknown as { __persistCalls: number }).__persistCalls += 1;
        return persist();
      };
    }
  });
  await page.goto("/pwa");
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __persistCalls: number }).__persistCalls)).toBeGreaterThan(0);
  await openLibrary(page);
  await page.locator("#local-files").setInputFiles({ name: "received.m4a", mimeType: "audio/mp4", buffer: TINY_M4A });
  await expect(page.getByText("received", { exact: true })).toBeVisible();
  expect(await recordCount(page)).toBe(1);

  fs.writeFileSync(updateFile, "export const swUpdateFixture = true;\n");
  version();
  const secondName = cacheName();
  expect(secondName).not.toBe(firstName);
  await page.reload();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await expect.poll(async () => page.evaluate(async ({ first, second }) => {
    const names = await caches.keys();
    return names.includes(second) && !names.includes(first);
  }, { first: firstName, second: secondName })).toBe(true);
  expect(await recordCount(page)).toBe(1);
  await page.reload();
  await openLibrary(page);
  await expect(page.getByText("received", { exact: true })).toBeVisible();
  await context.setOffline(true);
  await page.getByRole("button", { name: "Play received" }).click();
  await expect(page.getByRole("region", { name: "Player" })).toContainText("received");
  } finally {
    if (fs.existsSync(updateFile)) fs.rmSync(updateFile);
    version();
    expect(swHash()).toBe(originalHash);
  }
});
