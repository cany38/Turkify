import { expect, test, type Page } from "@playwright/test";

const APP_URL =
  process.env.TURKIFY_E2E_URL ??
  process.env.TURKIFY_TEST_URL ??
  `http://127.0.0.1:${process.env.TURKIFY_TEST_PORT ?? "3400"}`;

const VALID_KEY = `AIza${"a".repeat(35)}`;
const OTHER_KEY = `AIza${"b".repeat(35)}`;
const KEY_STORAGE = "turkify:youtube-key:v1";

async function mockShell(page: Page, storedKey?: string) {
  await page.addInitScript(({ storageKey, apiKey }) => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
    if (apiKey) localStorage.setItem(storageKey, JSON.stringify({ apiKey }));
  }, { storageKey: KEY_STORAGE, apiKey: storedKey });
  await page.route("**/api/library", (route) => route.fulfill({ status: 200, json: { state: null } }));
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: [] }));
  await page.route("**/api/suggest**", (route) =>
    route.fulfill({ status: 200, json: { suggestions: [] } }),
  );
  await page.route("**/api/search**", (route) =>
    route.fulfill({ status: 200, json: { results: [] } }),
  );
}

async function openSearch(page: Page) {
  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator("#search-input")).toBeVisible();
}

async function openSettings(page: Page) {
  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.locator("#youtube-api-key")).toBeVisible();
}

async function openSavedSettings(page: Page) {
  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByText("Backup key is saved.", { exact: true })).toBeVisible();
}

test("bare video ids are accepted and a changed input never paints the old link result", async ({ page }) => {
  await mockShell(page);
  let releaseFirst: (() => void) | undefined;
  let firstSeen = false;
  await page.route("**/api/youtube/link**", async (route) => {
    const url = new URL(route.request().url());
    const raw = url.searchParams.get("url") ?? "";
    if (raw === "dQw4w9WgXcQ") {
      firstSeen = true;
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return route.fulfill({
        status: 200,
        json: {
          track: {
            id: "youtube-dQw4w9WgXcQ",
            title: "Old result",
            artist: "Old artist",
            album: "YouTube",
            duration: 210,
            cover: "/covers/demo-01.svg",
            source: "youtube",
            videoId: "dQw4w9WgXcQ",
            externalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          },
        },
      });
    }
    return route.fulfill({
      status: 200,
      json: {
        track: {
          id: "youtube-aaaaaaaaaaa",
          title: "Current result",
          artist: "Current artist",
          album: "YouTube",
          duration: 180,
          cover: "/covers/demo-01.svg",
          source: "youtube",
          videoId: "aaaaaaaaaaa",
          externalUrl: "https://www.youtube.com/watch?v=aaaaaaaaaaa",
        },
      },
    });
  });

  await openSearch(page);
  await page.getByRole("checkbox", { name: "YouTube link" }).check({ force: true });
  const input = page.locator("#youtube-link-input");
  await input.fill("dQw4w9WgXcQ");
  await page.getByRole("button", { name: "Find", exact: true }).click();
  await expect.poll(() => firstSeen).toBe(true);

  await input.fill("aaaaaaaaaaa");
  releaseFirst?.();
  await expect(page.getByText("Old result", { exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: "Find", exact: true }).click();
  await expect(page.getByText("Current result", { exact: true })).toBeVisible();

  const row = page.locator('li[data-format-track-id="youtube-aaaaaaaaaaa"]');
  await expect(row.getByRole("img", { name: "YouTube", exact: true })).toBeVisible();

  // Music and Videos keep separate source selections; pick the link source
  // again in Videos mode and confirm the row wears the Video badge.
  await page.getByRole("button", { name: "Search type" }).click();
  await page.getByRole("option", { name: "Videos", exact: true }).click();
  await page.getByRole("checkbox", { name: "YouTube Link" }).check({ force: true });
  await page.locator("#youtube-link-input").fill("aaaaaaaaaaa");
  await page.getByRole("button", { name: "Find", exact: true }).click();
  await expect(page.getByText("Current result", { exact: true })).toBeVisible();
  await expect(row.getByRole("img", { name: "Video", exact: true })).toBeVisible();
});

test("a verified key is persisted and shows the saved-key card", async ({ page }) => {
  await mockShell(page);
  await page.route("**/api/youtube/verify", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/x-ndjson",
      body: '{"step":"key","status":"ok"}\n',
    }),
  );

  await openSettings(page);
  await page.locator("#youtube-api-key").fill(VALID_KEY);
  await page.getByRole("button", { name: "Verify and save", exact: true }).click();

  await expect(page.getByText("Backup key is saved.", { exact: true })).toBeVisible();
  await expect(
    page.getByText("The key could not be saved in this browser. Storage may be full or blocked."),
  ).toHaveCount(0);
  const stored = await page.evaluate((key) => localStorage.getItem(key), KEY_STORAGE);
  expect(stored).toBe(JSON.stringify({ apiKey: VALID_KEY }));
});

test("key save failure shows an error instead of a saved message", async ({ page }) => {
  await mockShell(page);
  await page.addInitScript((storageKey) => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === storageKey) throw new DOMException("QuotaExceededError", "QuotaExceededError");
      return original.call(this, key, value);
    };
  }, KEY_STORAGE);
  await page.route("**/api/youtube/verify", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/x-ndjson",
      body: '{"step":"key","status":"ok"}\n',
    }),
  );

  await openSettings(page);
  await page.locator("#youtube-api-key").fill(VALID_KEY);
  await page.getByRole("button", { name: "Verify and save", exact: true }).click();

  await expect(
    page.getByText("The key could not be saved in this browser. Storage may be full or blocked."),
  ).toBeVisible();
  await expect(page.getByText("Key verified by YouTube and saved in this browser.")).toHaveCount(0);
});

test("a saved key can be removed", async ({ page }) => {
  await mockShell(page, VALID_KEY);
  await openSavedSettings(page);
  await page.getByRole("button", { name: "Remove", exact: true }).click();

  await expect(page.locator("#youtube-api-key")).toBeVisible();
  const stored = await page.evaluate((key) => localStorage.getItem(key), KEY_STORAGE);
  expect(stored).toBeNull();
});

test("a failed key removal keeps the saved key and shows an error", async ({ page }) => {
  await mockShell(page, VALID_KEY);
  await page.addInitScript((storageKey) => {
    const original = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (key: string) {
      if (key === storageKey) throw new DOMException("SecurityError", "SecurityError");
      return original.call(this, key);
    };
  }, KEY_STORAGE);

  await openSavedSettings(page);
  await page.getByRole("button", { name: "Remove", exact: true }).click();

  await expect(
    page.getByText("The key could not be removed from this browser. Storage access may be blocked."),
  ).toBeVisible();
  await expect(page.getByText("Backup key is saved.", { exact: true })).toBeVisible();
  const stored = await page.evaluate((key) => localStorage.getItem(key), KEY_STORAGE);
  expect(stored).toBe(JSON.stringify({ apiKey: VALID_KEY }));

  await page.reload();
  await openSavedSettings(page);
});

test("a verification stream that ends early settles the key step as failed", async ({ page }) => {
  await mockShell(page);
  await page.route("**/api/youtube/verify", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/x-ndjson",
      body: '{"step":"key","status":"running"}\n',
    }),
  );

  await openSettings(page);
  await page.locator("#youtube-api-key").fill(VALID_KEY);
  await page.getByRole("button", { name: "Verify and save", exact: true }).click();

  await expect(page.getByRole("img", { name: "failed", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Verify and save", exact: true })).toBeEnabled();
});

test("editing the key during verification aborts the old save", async ({ page }) => {
  await mockShell(page);
  let release: (() => void) | undefined;
  await page.route("**/api/youtube/verify", async (route) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    await route.fulfill({
      status: 200,
      contentType: "application/x-ndjson",
      body: '{"step":"key","status":"ok"}\n',
    });
  });

  await openSettings(page);
  const input = page.locator("#youtube-api-key");
  await input.fill(VALID_KEY);
  await page.getByRole("button", { name: "Verify and save", exact: true }).click();
  await expect.poll(() => release !== undefined).toBe(true);

  await input.fill(OTHER_KEY);
  release?.();
  await expect(page.getByText("Key verified by YouTube and saved in this browser.")).toHaveCount(0);
  const stored = await page.evaluate((key) => localStorage.getItem(key), KEY_STORAGE);
  expect(stored).toBeNull();
  await expect(input).toHaveValue(OTHER_KEY);
});
