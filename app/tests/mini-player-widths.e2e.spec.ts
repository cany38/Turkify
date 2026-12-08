import { expect, test, type Page } from "@playwright/test";

/**
 * The mini-player control row across the phone widths the app supports.
 *
 * At 390 px the row is six 44 px buttons plus the 48 px play button; at 320 px
 * that overflows, so the row tightens to 40/44 px below 360 px. Both ends must
 * keep every control on one line, inside the viewport, with no sideways
 * scrolling - this measures the real boxes at each width.
 */

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://127.0.0.1:3404/pwa";
test.use({ serviceWorkers: "block" });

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

async function playFirstTrack(page: Page) {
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
  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  const playerBar = page.locator("[data-player-bar]");
  await playerBar.waitFor({ state: "visible", timeout: 30_000 });
  await page.getByText("All songs", { exact: false }).first().click();
  const trackList = page.getByRole("list", { name: "Track list" }).first();
  await trackList
    .getByRole("button", { name: "Play Smoke Test Song" })
    .dispatchEvent("click");
  await expect(playerBar.getByText("Smoke Artist")).toBeVisible();
  return playerBar;
}

for (const width of [320, 359, 360, 390, 430]) {
  test(`the control row fits ${width} px on one line`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const playerBar = await playFirstTrack(page);

    const geometry = await playerBar.locator("[data-player-controls]").evaluate((node) => {
      const rowBox = node.getBoundingClientRect();
      const buttons = [...node.querySelectorAll("button")].map((button) => {
        const box = button.getBoundingClientRect();
        return {
          label: button.getAttribute("aria-label") ?? "",
          width: box.width,
          right: box.right,
          center: box.top + box.height / 2,
        };
      });
      return {
        rowHeight: Math.round(rowBox.height),
        tallest: Math.round(Math.max(...buttons.map((b) => b.width))),
        centerSpread: Math.round(
          Math.max(...buttons.map((b) => b.center)) - Math.min(...buttons.map((b) => b.center)),
        ),
        rightmost: Math.round(Math.max(...buttons.map((b) => b.right))),
        firstWidth: Math.round(buttons[0]?.width ?? 0),
        lastLabel: buttons.at(-1)?.label ?? "",
        docOverflow:
          document.documentElement.scrollWidth - document.documentElement.clientWidth,
        rowOverflow: node.scrollWidth - node.clientWidth,
      };
    });

    // One line, every control inside the screen, no sideways scroll anywhere.
    expect(geometry.rowHeight).toBeLessThanOrEqual(geometry.tallest + 4);
    expect(geometry.centerSpread).toBeLessThanOrEqual(4);
    expect(geometry.rightmost).toBeLessThanOrEqual(width);
    expect(geometry.lastLabel).toBe("Song options");
    expect(geometry.docOverflow).toBeLessThanOrEqual(1);
    expect(geometry.rowOverflow).toBeLessThanOrEqual(1);

    // Below 360 px the buttons tighten; at 360 px and up they keep 44 px.
    if (width < 360) {
      expect(geometry.firstWidth).toBeLessThanOrEqual(40);
    } else {
      expect(geometry.firstWidth).toBeGreaterThanOrEqual(44);
    }
  });
}
