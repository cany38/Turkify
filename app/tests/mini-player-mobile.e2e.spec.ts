import { expect, test, type Page } from "@playwright/test";

/**
 * The mini-player's control row on a 390x844 phone.
 *
 * Six 44 px buttons plus the 48 px play button and the bar's padding used to
 * add up to more than the viewport: the row was `flex-wrap`, so the three-dot
 * button fell onto a second line and the seek row was pushed out of the bar.
 * The row is now `flex-nowrap` with `shrink-0` controls, which keeps every
 * button on one line. This test measures the real layout, not the classes.
 */

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://127.0.0.1:3404/pwa";

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

const files = [
  {
    fileName: "uzun.m4a",
    title: "Uzun Bir Sarki Basligi Buraya Gelsin Diye",
    artist: "Sanatci Adi",
    album: "Album",
    duration: 412,
    size: 4096,
    modifiedAt: 1,
    libraryId: "lib-uzun",
  },
];

async function openAllSongs(page: Page) {
  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  const playerBar = page.locator("[data-player-bar]");
  await playerBar.waitFor({ state: "visible", timeout: 30_000 });
  await page.getByText("All songs", { exact: false }).first().click();
  await expect(
    page.getByRole("list", { name: "Track list" }).first().getByRole("listitem").first(),
  ).toBeVisible({ timeout: 15_000 });
  return playerBar;
}

test.beforeEach(async ({ page }) => {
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
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: files }));
  await page.route("**/api/media?**", (route) => route.fulfill({ status: 200, body: "" }));
  await page.route("**/api/suggest**", (route) => route.fulfill({ status: 200, json: { suggestions: [] } }));
  await page.route("**/api/search**", (route) => route.fulfill({ status: 200, json: { results: [], query: "" } }));
});

test("the mini-player controls stay on one line at 390x844", async ({ page }) => {
  const playerBar = await openAllSongs(page);

  await page
    .getByRole("list", { name: "Track list" })
    .first()
    .getByRole("button", { name: "Play Uzun Bir Sarki Basligi Buraya Gelsin Diye" })
    .dispatchEvent("click");
  await expect(playerBar.getByText("Sanatci Adi")).toBeVisible();

  const layout = await playerBar.evaluate((bar) => {
    const box = (node: Element) => node.getBoundingClientRect();
    const row = bar.querySelector("[data-player-controls]");
    if (!row) return null;
    const rowBox = box(row);
    const controls = [...row.querySelectorAll("button")]
      .map((button) => ({ label: button.getAttribute("aria-label") ?? "", rect: box(button) }))
      .filter(({ rect }) => rect.width >= 43 && rect.width <= 49);
    const centers = controls.map(({ rect }) => rect.top + rect.height / 2);
    return {
      rowHeight: Math.round(rowBox.height),
      // A wrapped row is ~two buttons tall; one line stays at the tallest button.
      rowTop: Math.round(rowBox.top),
      rowBottom: Math.round(rowBox.bottom),
      tallestControl: Math.round(Math.max(...controls.map(({ rect }) => rect.height))),
      centerSpread: Math.round(Math.max(...centers) - Math.min(...centers)),
      rightmost: Math.max(...controls.map(({ rect }) => rect.right)),
      controls: controls.map(({ label, rect }) => ({
        label,
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        bottom: Math.round(rect.bottom),
        width: Math.round(rect.width),
      })),
      rowRight: Math.round(rowBox.right),
      rowLeft: Math.round(rowBox.left),
      viewportWidth: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      documentClientWidth: document.documentElement.clientWidth,
      barScrollWidth: bar.scrollWidth,
      barClientWidth: bar.clientWidth,
    };
  });
  expect(layout).not.toBeNull();

  // One line: the row is no taller than its tallest button, every control is
  // vertically centred on the same axis, and the last one is the three dots.
  expect(layout!.controls.length).toBeGreaterThanOrEqual(7);
  expect(layout!.rowHeight).toBeLessThanOrEqual(layout!.tallestControl + 4);
  expect(layout!.centerSpread).toBeLessThanOrEqual(4);
  expect(layout!.rightmost).toBeLessThanOrEqual(layout!.viewportWidth);
  expect(layout!.controls.at(-1)?.label).toBe("Song options");
  // The bar itself never grows a horizontal scroller.
  expect(layout!.documentScrollWidth).toBeLessThanOrEqual(layout!.documentClientWidth);
  expect(layout!.barScrollWidth).toBeLessThanOrEqual(layout!.barClientWidth);
});

test("the three-dot menu opens fully inside the viewport", async ({ page }) => {
  const playerBar = await openAllSongs(page);
  await page
    .getByRole("list", { name: "Track list" })
    .first()
    .getByRole("button", { name: "Play Uzun Bir Sarki Basligi Buraya Gelsin Diye" })
    .dispatchEvent("click");

  const menuButton = playerBar.getByRole("button", { name: "Song options" });
  await expect(menuButton).toBeEnabled();
  await menuButton.dispatchEvent("click");

  const panel = playerBar.getByRole("dialog", { name: "Song options" });
  await expect(panel).toBeVisible();
  const panelBox = await panel.boundingBox();
  expect(panelBox).not.toBeNull();
  expect(panelBox!.x).toBeGreaterThanOrEqual(0);
  expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(390);
  // Every row is inside the panel's own scroll area, never clipped sideways.
  const overflow = await panel.evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
