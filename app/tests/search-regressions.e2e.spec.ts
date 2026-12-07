import { expect, test, type Page } from "@playwright/test";

const APP_URL =
  process.env.TURKIFY_E2E_URL ??
  process.env.TURKIFY_TEST_URL ?? `http://127.0.0.1:${process.env.TURKIFY_TEST_PORT ?? "3405"}`;

function results(start: number, count: number) {
  return Array.from({ length: count }, (_, index) => {
    const id = start + index;
    return {
      id: `spotify-track-${id}`,
      title: `TRAKELLA ${id + 1}`,
      artist: `Artist ${id + 1}`,
      album: "Album",
      duration: 185,
      cover: "/covers/demo-01.svg",
      source: "spotify",
      externalUrl: `https://open.spotify.com/track/t${id}`,
      previewUrl: null,
    };
  });
}

async function mockShell(page: Page) {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.route("**/api/library", (route) => route.fulfill({ status: 200, json: { state: null } }));
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: [] }));
  await page.route("**/api/suggest**", (route) =>
    route.fulfill({ status: 200, json: { suggestions: [] } }),
  );
}

async function openSearch(page: Page) {
  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator("#search-input")).toBeVisible();
}

function externalSection(page: Page) {
  return page
    .locator('section[aria-live="polite"]')
    .filter({ has: page.locator("#search-external-title") });
}

async function scrollToSentinel(page: Page) {
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
}

test("failed page turns stop at the sentinel until an explicit retry or a new query", async ({ page }) => {
  await mockShell(page);
  let pageTurns = 0;
  let failTurns = true;
  const cursors: string[] = [];

  await page.route("**/api/search**", (route) => {
    const url = new URL(route.request().url());
    const offset = url.searchParams.get("spotifyOffset");
    if (offset === null) {
      return route.fulfill({
        status: 200,
        json: { results: results(0, 20), nextSpotifyOffset: 20 },
      });
    }
    pageTurns += 1;
    cursors.push(offset);
    if (failTurns) {
      return route.fulfill({ status: 500, json: { error: "boom" } });
    }
    return route.fulfill({ status: 200, json: { results: results(20, 5) } });
  });

  await openSearch(page);
  const input = page.locator("#search-input");
  await input.fill("trakella");
  await input.press("Enter");
  await expect(page.locator("#search-external-title")).toHaveText("20 results");

  await expect.poll(async () => {
    await scrollToSentinel(page);
    return pageTurns;
  }, { timeout: 15_000 }).toBeGreaterThan(0);

  const retry = externalSection(page).getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeVisible();
  const turnsAfterFailure = pageTurns;
  await page.waitForTimeout(1_200);
  expect(pageTurns).toBe(turnsAfterFailure);
  expect(cursors.every((cursor) => cursor === "20")).toBe(true);

  failTurns = false;
  await retry.click();
  await expect(page.locator("#search-external-title")).toHaveText("25 results");
  expect(pageTurns).toBe(turnsAfterFailure + 1);
  expect(cursors[cursors.length - 1]).toBe("20");

  const beforeNewQuery = pageTurns;
  failTurns = true;
  await input.fill("new query");
  await input.press("Enter");
  await expect(page.locator("#search-external-title")).toHaveText("20 results");
  await expect.poll(async () => {
    await scrollToSentinel(page);
    return pageTurns;
  }, { timeout: 15_000 }).toBeGreaterThan(beforeNewQuery);
});

test("page-two metadata updates provider warnings, key, quota and backup-key notice", async ({ page }) => {
  await mockShell(page);
  let pageTurned = false;

  await page.route("**/api/search**", (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has("spotifyOffset") && !url.searchParams.has("youtubePageToken")) {
      return route.fulfill({
        status: 200,
        json: {
          results: results(0, 20),
          errors: ["Spotify first warning"],
          nextSpotifyOffset: 20,
          nextYoutubePageToken: "yt-page-2",
        },
      });
    }
    pageTurned = true;
    return route.fulfill({
      status: 200,
      json: {
        results: results(20, 5),
        errors: ["YouTube second warning"],
        needsYoutubeKey: true,
        youtubeQuotaExceeded: true,
        usedBackupKey: true,
      },
    });
  });

  await openSearch(page);
  const input = page.locator("#search-input");
  await input.fill("trakella");
  await input.press("Enter");
  await expect(page.locator("#search-external-title")).toHaveText("20 results");

  await expect.poll(async () => {
    await scrollToSentinel(page);
    return pageTurned;
  }, { timeout: 30_000 }).toBe(true);

  await expect(page.locator("#search-external-title")).toHaveText("25 results");
  const external = externalSection(page);
  await expect(external.getByText("Spotify first warning")).toBeVisible();
  await expect(external.getByText("YouTube second warning")).toBeVisible();
  await expect(external.getByText("YouTube backup key", { exact: true })).toBeVisible();
  await expect(external.getByText(/YouTube daily search quota exceeded/)).toBeVisible();
  await expect(
    page.getByText("The keyless YouTube road failed; the saved backup key was used."),
  ).toBeVisible();
});

test("an invalid JSON search response shows the invalid-response message", async ({ page }) => {
  await mockShell(page);
  await page.route("**/api/search**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<html>not json</html>" }),
  );

  await openSearch(page);
  const input = page.locator("#search-input");
  await input.fill("trakella");
  await input.press("Enter");

  await expect(
    page.getByText("Got an invalid response from the search server. Try again."),
  ).toBeVisible();
  await expect(page.getByText("Unknown error.", { exact: true })).toHaveCount(0);
});

test("a stale first-page response cannot paint over a newer query", async ({ page }) => {
  await mockShell(page);
  await page.addInitScript(() => {
    const state = window as unknown as {
      __staleSearchStarted?: boolean;
      __staleBodyRead?: boolean;
      __releaseStaleSearch?: () => void;
    };
    const originalFetch = window.fetch;
    let release: ((response: Response) => void) | undefined;
    state.__releaseStaleSearch = () => {
      if (!release) return;
      const response = new Response(JSON.stringify({
        results: [{
          id: "spotify-stale",
          title: "Stale search result",
          artist: "Stale artist",
          album: "Album",
          duration: 180,
          cover: "/covers/demo-01.svg",
          source: "spotify",
          externalUrl: "https://open.spotify.com/track/stale",
          previewUrl: null,
        }],
        errors: ["Stale warning"],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
      const readText = response.text.bind(response);
      Object.defineProperty(response, "text", {
        value: async () => {
          const body = await readText();
          state.__staleBodyRead = true;
          return body;
        },
      });
      release(response);
    };
    window.fetch = (input, init) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      if (url.includes("/api/search") && url.includes("q=stale-query")) {
        state.__staleSearchStarted = true;
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return originalFetch(input, init);
    };
  });
  await page.route("**/api/search**", (route) => {
    const q = new URL(route.request().url()).searchParams.get("q");
    if (q === "fresh-query") {
      return route.fulfill({
        status: 200,
        json: {
          results: [{
            id: "spotify-fresh",
            title: "Fresh search result",
            artist: "Fresh artist",
            album: "Album",
            duration: 180,
            cover: "/covers/demo-01.svg",
            source: "spotify",
            externalUrl: "https://open.spotify.com/track/fresh",
            previewUrl: null,
          }],
        },
      });
    }
    return route.fulfill({ status: 200, json: { results: [] } });
  });

  await openSearch(page);
  const input = page.locator("#search-input");
  await input.fill("stale-query");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __staleSearchStarted?: boolean }).__staleSearchStarted))).toBe(true);

  await input.fill("fresh-query");
  await input.press("Enter");
  await expect(page.getByText("Fresh search result", { exact: true })).toBeVisible();

  await page.evaluate(() => (window as unknown as { __releaseStaleSearch?: () => void }).__releaseStaleSearch?.());
  await page.waitForFunction(() => Boolean((window as unknown as { __staleBodyRead?: boolean }).__staleBodyRead));
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  await expect(page.getByText("Fresh search result", { exact: true })).toBeVisible();
  await expect(page.getByText("Stale search result", { exact: true })).toHaveCount(0);
});
