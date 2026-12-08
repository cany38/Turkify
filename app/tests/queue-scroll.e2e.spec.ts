import { expect, test, type Locator, type Page } from "@playwright/test";

import type { LibraryState } from "../src/lib/types";

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://127.0.0.1:3404/pwa";

test.use({ serviceWorkers: "block" });

const files = ["Alpha", "Bravo", "Charlie", "Delta"].map((title, index) => ({
  fileName: `${title}.m4a`,
  title,
  artist: `${title} Artist`,
  album: "",
  duration: 180 + index,
  size: 4096,
  modifiedAt: 1000 - index,
  libraryId: `menu-${title.toLowerCase()}`,
}));

const state: LibraryState = {
  likedIds: files.map((file) => `download-${file.libraryId}`),
  playlists: [],
  removedTrackIds: [],
  externalTracks: [],
};

function row(page: Page, title: string): Locator {
  return page.getByRole("list", { name: "Track list" }).first().getByRole("listitem").filter({ hasText: title });
}

async function openMenu(page: Page, title: string): Promise<Locator> {
  const target = row(page, title);
  const menu = page.getByRole("dialog", { name: `Options for ${title}` });
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (!box) throw new Error(`row ${title} has no box`);
  const at = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
  await expect(async () => {
    await target.scrollIntoViewIfNeeded();
    // The scroll event can land after the menu mounted; let it settle so
    // the menu does not open and vanish in the same frame.
    await page.waitForTimeout(120);
    await target.dispatchEvent("contextmenu", at);
    await expect(menu).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 15_000 });
  return menu;
}

async function enqueue(page: Page, title: string) {
  const menu = await openMenu(page, title);
  await menu.getByRole("button", { name: "Add to queue" }).dispatchEvent("click");
  await expect(menu).toBeHidden();
}

async function expandQueue(page: Page): Promise<void> {
  const panel = page.getByRole("region", { name: "Queue" });
  if (await panel.isVisible()) return;
  await page.getByRole("button", { name: /^Queue:/ }).dispatchEvent("click");
  await expect(panel).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.route("**/api/**", (route) =>
    route.request().method() === "GET"
      ? route.continue()
      : route.fulfill({ status: 200, json: {} }),
  );
  await page.route("**/api/library", (route) =>
    route.fulfill({ status: 200, json: { state, revision: 1 } }),
  );
  await page.route("**/api/media/list", (route) =>
    route.fulfill({ status: 200, json: files }),
  );
  await page.route("**/api/media?**", (route) =>
    route.fulfill({ status: 200, body: "" }),
  );
});

test("the mobile queue keeps its scroll offset across collapse and updates", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 360 });
  await page.goto(APP_URL);
  const list = page.getByRole("list", { name: "Track list" }).first();
  await expect(list.getByRole("listitem")).toHaveCount(files.length);
  await row(page, "Alpha").getByRole("button", { name: "Play Alpha" }).dispatchEvent("click");
  await enqueue(page, "Bravo");
  await enqueue(page, "Charlie");
  await enqueue(page, "Delta");
  await expandQueue(page);

  const panel = page.getByRole("region", { name: "Queue" });
  const scroller = panel.locator("ol");
  await expect(panel.getByRole("listitem")).toHaveCount(3);
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true);
  await scroller.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  const savedScrollTop = await scroller.evaluate((el) => el.scrollTop);
  expect(savedScrollTop).toBeGreaterThan(0);

  await panel.getByRole("button", { name: "Collapse queue" }).dispatchEvent("click");
  await page.getByRole("button", { name: /^Queue:/ }).dispatchEvent("click");
  await expect(panel.getByRole("listitem")).toHaveCount(3);
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(savedScrollTop);

  await panel.getByRole("button", { name: "Collapse queue" }).dispatchEvent("click");
  await enqueue(page, "Charlie");
  await page.getByRole("button", { name: /^Queue:/ }).dispatchEvent("click");
  await expect(panel.getByRole("listitem")).toHaveCount(3);
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});