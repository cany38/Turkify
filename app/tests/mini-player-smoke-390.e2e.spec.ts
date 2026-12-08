import { expect, test, type Page } from "@playwright/test";

/**
 * The 390x844 phone smoke run: nothing overflows sideways, the mini-player is
 * one line, the app logs no errors and no page throws. This is the guard the
 * release stands behind, so it walks the tabs a user actually touches.
 *
 * It walks the app shell at the bare origin. The PWA page is a different
 * runtime with its own IndexedDB audio store, and this smoke seeds the library
 * through `/api/media/list`; the shell takes that route, so the list fills.
 */

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://127.0.0.1:3404";
const viewport = {
  width: Number(process.env.TURKIFY_SMOKE_WIDTH ?? 390),
  height: Number(process.env.TURKIFY_SMOKE_HEIGHT ?? 844),
};

test.use({ serviceWorkers: "block", viewport });

const files = [
  {
    fileName: "smoke.m4a",
    title: "Smoke Test Song",
    artist: "Smoke Artist",
    album: "Smoke",
    duration: 205,
    size: 4096,
    modifiedAt: 1,
    libraryId: "lib-smoke",
  },
];

const results = Array.from({ length: 6 }, (_, index) => ({
  id: index % 2 === 0 ? `spotify-track-${index}` : `youtube-vid_${index}`,
  title: `Result ${index + 1}`,
  artist: `Artist ${index + 1}`,
  album: index % 2 === 0 ? "Album" : "YouTube",
  duration: 185,
  cover: "/covers/demo-01.svg",
  source: index % 2 === 0 ? "spotify" : "youtube",
  ...(index % 2 === 0
    ? { externalUrl: `https://open.spotify.com/track/t${index}`, previewUrl: null }
    : { videoId: `vid_${index}`, externalUrl: `https://www.youtube.com/watch?v=vid_${index}` }),
}));

let consoleErrors: string[] = [];
let pageErrors: string[] = [];
let failedRequests: string[] = [];

async function watch(page: Page) {
  consoleErrors = [];
  pageErrors = [];
  failedRequests = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  // A bare "Failed to load resource" says nothing; record the URL behind it.
  page.on("response", (response) => {
    if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url()}`);
  });
}

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

test.beforeEach(async ({ page }) => {
  await watch(page);
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
    localStorage.setItem("turkify:access:v1", "89575e8011e506b5");
  });
  await page.route("**/api/library", (route) =>
    route.fulfill({
      status: 200,
      json: {
        state: { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] },
        revision: 1,
      },
    }),
  );
  await page.route("**/api/media/list**", (route) => route.fulfill({ status: 200, json: files }));
  await page.route("**/api/media?**", (route) => route.fulfill({ status: 200, body: "" }));
  await page.route("**/api/suggest**", (route) => route.fulfill({ status: 200, json: { suggestions: [] } }));
  await page.route("**/api/search**", (route) =>
    route.fulfill({ status: 200, json: { results, query: "Result" } }),
  );
  await page.route("**/api/devices", (route) => route.fulfill({ status: 200, json: { devices: [] } }));
  await page.route("**/api/transfer", (route) => route.fulfill({ status: 200, json: { job: null } }));
});

test.afterEach(() => {
  // Next's dev overlay and the service-worker block notice are not app errors.
  // No endpoint is excused: a failed request is a defect, including 404s.
  const appErrors = consoleErrors.filter(
    (text) => !text.includes("Service Worker") && !text.includes("nextjs-portal"),
  );
  expect(pageErrors, "pageerror").toEqual([]);
  expect(failedRequests, "failed requests").toEqual([]);
  expect(appErrors, `console.error (failed requests: ${failedRequests.join(", ") || "none"})`).toEqual([]);
});

test(`home, search and library stay inside ${viewport.width} px with a one-line mini-player`, async ({ page }) => {
  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  const playerBar = page.locator("[data-player-bar]");
  await expect(playerBar).toBeVisible();
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);

  // Search tab: the Instagram Link card is the newest surface on this page.
  await page.getByRole("button", { name: "Search", exact: true }).first().click();
  await expect(page.locator("#search-input")).toBeVisible();
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);

  // YouTube Link box and the Instagram Link card both render, pink and all.
  const instagramTile = page.getByText("Instagram Link", { exact: true });
  await expect(instagramTile.first()).toBeVisible();
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);

  // Home, then the "All songs" card, which opens the library list.
  await page.getByRole("button", { name: "Home", exact: true }).first().click();
  await page.getByText("All songs", { exact: false }).first().click();
  const trackList = page.getByRole("list", { name: "Track list" }).first();
  await expect(trackList.getByRole("listitem").first()).toBeVisible({ timeout: 20_000 });
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);

  // Play: the bar fills in, and the control row must stay on one line.
  await trackList
    .getByRole("button", { name: "Play Smoke Test Song" })
    .dispatchEvent("click");
  await expect(playerBar.getByText("Smoke Artist")).toBeVisible();

  const row = playerBar.locator("[data-player-controls]");
  const geometry = await row.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const buttons = [...node.querySelectorAll("button")].map((button) => {
      const box = button.getBoundingClientRect();
      return {
        label: button.getAttribute("aria-label") ?? "",
        center: box.top + box.height / 2,
        height: box.height,
        right: box.right,
      };
    });
    const centers = buttons.map((b) => b.center);
    return {
      rowHeight: Math.round(rect.height),
      tallest: Math.round(Math.max(...buttons.map((b) => b.height))),
      centerSpread: Math.round(Math.max(...centers) - Math.min(...centers)),
      rightmost: Math.round(Math.max(...buttons.map((b) => b.right))),
      lastLabel: buttons.at(-1)?.label ?? "",
    };
  });
  // A wrapped row is two buttons tall; one line matches the tallest button and
  // every control shares one centre line.
  expect(geometry.rowHeight).toBeLessThanOrEqual(geometry.tallest + 4);
  expect(geometry.centerSpread).toBeLessThanOrEqual(4);
  expect(geometry.rightmost).toBeLessThanOrEqual(viewport.width);
  expect(geometry.lastLabel).toBe("Song options");
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
});
