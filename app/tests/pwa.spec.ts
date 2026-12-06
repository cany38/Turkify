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
  "AAAAHGZ0eXBNNEEgAAACAE00QSBpc29taXNvMgAAAyttb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAA+gABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACVXRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAA+gAAAAAAAAAAAAAAAQEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAPoAAAQAAAEAAAAAAc1tZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAKxEAAAvEVXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAAF4bWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAE8c3RibAAAAGpzdHNkAAAAAAAAAAEAAABabXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAAKxEAAAAAAA2ZXNkcwAAAAADgICAJQABAASAgIAXQBUAAAAAAPoAAAAKLQWAgIAFEhBW5QAGgICAAQIAAAAgc3R0cwAAAAAAAAACAAAACwAABAAAAAABAAADEQAAABxzdHNjAAAAAAAAAAEAAAABAAAADAAAAAEAAABEc3RzegAAAAAAAAAAAAAADAAAABcAAAAGAAAABgAAAAYAAAAGAAAABgAAAAYAAAAGAAAABgAAAAYAAAAGAAAABgAAABRzdGNvAAAAAAAAAAEAAANXAAAAGnNncGQBAAAAcm9sbAAAAAIAAAAB//8AAAAcc2JncAAAAAByb2xsAAAAAQAAAAwAAAABAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY2MC4xNi4xMDAAAAAIZnJlZQAAAGFtZGF03gIATGF2YzYwLjMxLjEwMgBCIAjBGDghEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBw=",
  "base64",
);

async function openLibrary(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Your Library", exact: true }).first().click();
  await expect(page.locator("#local-files")).toBeAttached();
}

test("the PWA viewport opts into iPhone safe-area insets", async ({ page }) => {
  await page.goto("/pwa");
  const viewport = await page.locator('meta[name="viewport"]').getAttribute("content");
  expect(viewport).toContain("viewport-fit=cover");
});

test("imported AAC remains playable offline after a full reload", async ({ page, context }) => {
  await page.addInitScript(() => {
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.goto("/pwa");
  await openLibrary(page);

  await page.locator("#local-files").setInputFiles({
    name: "received.m4a",
    mimeType: "audio/mp4",
    buffer: TINY_M4A,
  });
  await expect(page.getByText("received", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Download/ })).toHaveCount(0);

  await page.reload();
  await openLibrary(page);
  await expect(page.getByText("received", { exact: true })).toBeVisible();
  await context.setOffline(true);
  await page.getByRole("button", { name: "Play received" }).click();
  await expect(page.getByRole("region", { name: "Player" })).toContainText("received");
});

test("installed PWA shell reopens on the first offline reload after install", async ({ page, context }) => {
  // The first page load is not controlled by the worker; disable the HTTP
  // cache so the offline reload has to use the worker's precache.
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await page.goto("/pwa");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole("main")).toBeVisible();
});

test("PWA hides computer-transfer and download-only settings", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.goto("/pwa");

  await page.getByRole("button", { name: "Search", exact: true }).first().click();
  await expect(page.getByText(/Download button saves it to your library/)).toHaveCount(0);

  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "Audio format" })).toHaveCount(0);
  // The PWA keeps a Devices section, but only for the file import: the
  // paired-device list and its "Add device" form stay on the computer.
  await expect(page.getByText("Your paired Turkify devices.")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add device" })).toHaveCount(0);
});

test("PWA opens an online result in a visible YouTube player", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.route("**/api/search?*", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        source: "youtube",
        query: "example",
        results: [{
          id: "youtube-dQw4w9WgXcQ",
          source: "youtube",
          videoId: "dQw4w9WgXcQ",
          externalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          title: "Example song",
          artist: "Example artist",
          album: "YouTube",
          duration: 212,
          cover: "/covers/demo-01.svg",
        }],
      }),
    });
  });
  await page.goto("/pwa");
  await page.getByRole("button", { name: "Search", exact: true }).first().click();
  const search = page.getByRole("combobox", { name: "Search songs or artists" });
  await search.fill("example");
  await search.press("Enter");

  await page.getByRole("button", { name: "Play Example song" }).click();
  await expect(page.getByTitle("Example song — YouTube")).toBeVisible();
  await expect(page.getByText("Tap a row to open it in the visible YouTube player.")).toBeVisible();
});
