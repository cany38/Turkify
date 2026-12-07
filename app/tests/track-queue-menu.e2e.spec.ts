import { expect, test, type Locator, type Page } from "@playwright/test";

import type { LibraryState } from "../src/lib/types";

// localhost: the dev server serves its client code to localhost only.
const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://localhost:3405";
const SHOTS = process.env.TURKIFY_E2E_SHOTS;

// Headless hides scrollbars by default; the queue panel's own one is part of what is checked.
test.use({ serviceWorkers: "block", launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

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

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");

    class FakeAudio extends EventTarget {
      paused = true;
      ended = false;
      seeking = false;
      readyState = 4;
      duration = 180;
      currentTime = 0;
      volume = 0.9;
      muted = false;
      playbackRate = 1;
      preservesPitch = true;
      error: MediaError | null = null;
      currentSrc = "";
      private source = "";

      get src() { return this.source; }
      set src(value: string) {
        this.source = value;
        this.currentSrc = new URL(value, window.location.href).href;
      }
      getAttribute(name: string) { return name === "src" && this.source ? this.source : null; }
      removeAttribute(name: string) {
        if (name !== "src") return;
        this.source = "";
        this.currentSrc = "";
      }
      load() {
        if (this.source) queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
      }
      play() {
        this.paused = false;
        this.dispatchEvent(new Event("play"));
        return Promise.resolve();
      }
      pause() {
        if (this.paused) return;
        this.paused = true;
        this.dispatchEvent(new Event("pause"));
      }
    }

    Object.defineProperty(window, "Audio", { configurable: true, value: FakeAudio });
  });

  // The run drives the developer's own server: nothing it does may write
  // there. Reads pass, every write is answered here (later routes win).
  await page.route("**/api/**", (route) =>
    route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, json: {} }));
  await page.route("**/api/library", (route) => route.fulfill({ status: 200, json: { state, revision: 1 } }));
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: files }));
  await page.route("**/api/media?**", (route) => route.fulfill({ status: 200, body: "" }));
});

function row(page: Page, title: string): Locator {
  return page.getByRole("list", { name: "Track list" }).first().getByRole("listitem").filter({ hasText: title });
}

function player(page: Page): Locator {
  return page.getByRole("region", { name: "Player" });
}

/**
 * Opens a row's menu and returns it.
 *
 * The menu closes itself on any scroll. A real right click makes Playwright
 * scroll the row into view first, and that scroll lands after the menu
 * mounted, so it opened and vanished in the same breath. Sending the
 * contextmenu event at the row's own coordinates runs the same handler with
 * no scroll at all, which is why this copy cannot use `click({ button:
 * "right" })` the way the desktop copies do.
 */
async function openMenu(page: Page, title: string): Promise<Locator> {
  const target = row(page, title);
  const menu = page.getByRole("dialog", { name: `Options for ${title}` });
  await target.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  const box = await target.boundingBox();
  if (!box) throw new Error(`row ${title} has no box`);
  const at = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
  await expect(async () => {
    await target.dispatchEvent("contextmenu", at);
    await expect(menu).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 15_000 });
  return menu;
}

test("a right click opens the song menu, and Add to queue plays it next", async ({ page }) => {
  await page.goto(APP_URL);
  const list = page.getByRole("list", { name: "Track list" }).first();
  await expect(list.getByRole("listitem")).toHaveCount(files.length);
  // The order on screen (Liked lists the newest like first).
  const shown = (await list.getByRole("listitem").allInnerTexts())
    .map((text) => files.find((file) => text.includes(file.title))?.title ?? "");
  const [first, second, , last] = shown;
  if (!first || !second || !last) throw new Error(`unexpected list: ${shown.join(", ")}`);

  await row(page, first).getByRole("button", { name: `Play ${first}` }).click();
  await expect(player(page)).toContainText(first);

  const menu = await openMenu(page, last);
  await expect(menu).toContainText(`${last} Artist`);
  const lastFile = files.find((file) => file.title === last);
  await expect(menu).toContainText(`3:0${(lastFile?.duration ?? 180) - 180}`);
  await expect(menu.getByRole("button", { name: "Unlike" })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Add to playlist" })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Remove from library" })).toBeVisible();
  // The purple button is the leftmost one.
  const queueButton = menu.getByRole("button", { name: "Add to queue" });
  const queueBox = await queueButton.boundingBox();
  const likeBox = await menu.getByRole("button", { name: "Unlike" }).boundingBox();
  expect(queueBox && likeBox && queueBox.x < likeBox.x).toBe(true);
  if (SHOTS) await menu.screenshot({ path: `${SHOTS}/menu-desktop.png` });

  await queueButton.click();
  await expect(menu).toContainText("Added");
  await expect(menu).toBeHidden();

  // Next goes to the queued song, then the list carries on where it was.
  await page.getByRole("button", { name: "Next track" }).click();
  await expect(player(page)).toContainText(last);
  await page.getByRole("button", { name: "Next track" }).click();
  await expect(player(page)).toContainText(second);
});

async function shownTitles(page: Page): Promise<string[]> {
  const list = page.getByRole("list", { name: "Track list" }).first();
  await expect(list.getByRole("listitem")).toHaveCount(files.length);
  return (await list.getByRole("listitem").allInnerTexts())
    .map((text) => files.find((file) => text.includes(file.title))?.title ?? "");
}

async function enqueue(page: Page, title: string) {
  const menu = await openMenu(page, title);
  await menu.getByRole("button", { name: "Add to queue" }).dispatchEvent("click");
  await expect(menu).toBeHidden();
}

function queueRow(panel: Locator, title: string): Locator {
  return panel.getByRole("listitem").filter({ hasText: title });
}

/**
 * This copy's queue panel starts collapsed behind a pill, so it has to be
 * opened before the panel itself can be inspected. On the desktop copies the
 * panel is already open and this is a no-op.
 */
async function expandQueue(page: Page): Promise<void> {
  const panel = page.getByRole("region", { name: "Queue" });
  if (await panel.isVisible()) return;
  await page.getByRole("button", { name: /^Queue:/ }).click();
  await expect(panel).toBeVisible();
}

test("the queue panel follows the queue, and the list resumes from the song it interrupted", async ({ page }) => {
  await page.goto(APP_URL);
  const [first, second, third, fourth] = await shownTitles(page);
  if (!first || !second || !third || !fourth) throw new Error("unexpected list");
  const next = page.getByRole("button", { name: "Next track" });
  const prev = page.getByRole("button", { name: "Previous track" });
  const panel = page.getByRole("region", { name: "Queue" });

  await row(page, first).getByRole("button", { name: `Play ${first}` }).click();
  await expect(panel).toBeHidden();
  await enqueue(page, fourth);
  await enqueue(page, third);
  await expandQueue(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("listitem")).toHaveCount(2);
  if (SHOTS) await panel.screenshot({ path: `${SHOTS}/queue-waiting.png` });

  await next.click();
  await expect(player(page)).toContainText(fourth);
  await expect(queueRow(panel, fourth)).toHaveAttribute("aria-current", "true");
  await next.click();
  await expect(player(page)).toContainText(third);
  await expect(queueRow(panel, third)).toHaveAttribute("aria-current", "true");
  await expect(queueRow(panel, fourth)).not.toHaveAttribute("aria-current", "true");
  if (SHOTS) await panel.screenshot({ path: `${SHOTS}/queue-playing.png` });

  // Previous walks back through the queue, then to the list song.
  await prev.click();
  await expect(player(page)).toContainText(fourth);
  await prev.click();
  await expect(player(page)).toContainText(first);
  await expect(panel.locator("[aria-current]")).toHaveCount(0);

  await next.click();
  await next.click();
  await expect(player(page)).toContainText(third);
  // Queue done: the list goes on right after the song the queue interrupted.
  await next.click();
  await expect(player(page)).toContainText(second);
  await expect(panel).toBeHidden();
});

test("with shuffle on the queue still plays in the order it was added", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("turkify:shuffle-mode:v1", "on"));
  await page.goto(APP_URL);
  const [first, , third, fourth] = await shownTitles(page);
  if (!first || !third || !fourth) throw new Error("unexpected list");
  const next = page.getByRole("button", { name: "Next track" });

  await row(page, first).getByRole("button", { name: `Play ${first}` }).click();
  await enqueue(page, fourth);
  await enqueue(page, third);
  await next.click();
  await expect(player(page)).toContainText(fourth);
  await next.click();
  await expect(player(page)).toContainText(third);
});

test("a long queue stays in the top half of the screen and scrolls", async ({ page }) => {
  await page.goto(APP_URL);
  const [first, second, third, fourth] = await shownTitles(page);
  if (!first || !second || !third || !fourth) throw new Error("unexpected list");
  const panel = page.getByRole("region", { name: "Queue" });

  await row(page, first).getByRole("button", { name: `Play ${first}` }).click();
  await enqueue(page, second);
  await enqueue(page, third);
  await enqueue(page, fourth);
  await expandQueue(page);
  await expect(panel.getByRole("listitem")).toHaveCount(3);
  // A short window: three rows no longer fit in its top half.
  await page.setViewportSize({ width: 1280, height: 420 });
  const box = await panel.boundingBox();
  expect(box && box.y + box.height <= 420 / 2 + 1).toBe(true);
  const scroller = panel.locator("ol");
  expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  if (SHOTS) await panel.screenshot({ path: `${SHOTS}/queue-scroll.png` });
  await scroller.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expect(queueRow(panel, fourth)).toBeInViewport();
  const savedScrollTop = await scroller.evaluate((el) => el.scrollTop);
  expect(savedScrollTop).toBeGreaterThan(0);

  // Collapsing unmounts the list; expanding must put it back where it was.
  await panel.getByRole("button", { name: "Collapse queue" }).click();
  await expect(panel.getByRole("listitem")).toHaveCount(0);
  await page.getByRole("button", { name: "Expand queue" }).click();
  await expect(panel.getByRole("listitem")).toHaveCount(3);
  await expect
    .poll(() => panel.locator("ol").evaluate((el) => el.scrollTop))
    .toBe(savedScrollTop);

  // A queue update while collapsed also keeps the saved offset on reopen.
  await panel.getByRole("button", { name: "Collapse queue" }).click();
  await enqueue(page, third);
  await page.getByRole("button", { name: "Expand queue" }).click();
  await expect(panel.getByRole("listitem")).toHaveCount(3);
  await expect
    .poll(() => panel.locator("ol").evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
});

test("collapsing the queue panel keeps only its header", async ({ page }) => {
  await page.goto(APP_URL);
  const [first, , , fourth] = await shownTitles(page);
  if (!first || !fourth) throw new Error("unexpected list");
  const panel = page.getByRole("region", { name: "Queue" });

  await row(page, first).getByRole("button", { name: `Play ${first}` }).click();
  await enqueue(page, fourth);
  await expandQueue(page);
  await panel.getByRole("button", { name: "Collapse queue" }).click();
  await expect(panel.getByRole("listitem")).toHaveCount(0);
  // Collapsed, this copy shows the pill instead of the panel; its label
  // carries the same count.
  await expect(page.getByRole("button", { name: /^Queue: 1 song up next/ })).toBeVisible();
  await page.getByRole("button", { name: "Expand queue" }).click();
  await expect(panel.getByRole("listitem")).toHaveCount(1);
});

async function deleteSong(page: Page, title: string) {
  const menu = await openMenu(page, title);
  await menu.getByRole("button", { name: "Remove from library" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
}

test("deleting the song playing moves on: to the queue first, then the list", async ({ page }) => {
  await page.goto(APP_URL);
  const [, second, third, fourth] = await shownTitles(page);
  if (!second || !third || !fourth) throw new Error("unexpected list");
  const panel = page.getByRole("region", { name: "Queue" });

  await row(page, second).getByRole("button", { name: `Play ${second}` }).click();
  await enqueue(page, fourth);
  await deleteSong(page, second);
  await expect(player(page)).toContainText(fourth);
  await expandQueue(page);
  await expect(queueRow(panel, fourth)).toHaveAttribute("aria-current", "true");

  // The queue song goes too: the list carries on after the deleted song.
  await deleteSong(page, fourth);
  await expect(player(page)).toContainText(third);
  await expect(panel).toBeHidden();
});

test("with nothing playing, Add to queue starts the song", async ({ page }) => {
  await page.goto(APP_URL);
  const menu = await openMenu(page, "Charlie");
  await menu.getByRole("button", { name: "Add to queue" }).click();
  await expect(player(page)).toContainText("Charlie");
});

test("the menu survives the contextmenu Android sends for the same long press", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(APP_URL);
  const target = row(page, "Bravo");
  await expect(target).toBeVisible();
  const box = await target.boundingBox();
  if (!box) throw new Error("row has no box");
  const at = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
  await target.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, bubbles: true, ...at });
  const menu = page.getByRole("dialog", { name: "Options for Bravo" });
  await expect(menu).toBeVisible();
  // Android: the long press arrives as contextmenu on whatever is under the
  // finger now - the layer the open menu put there.
  await page.evaluate(({ clientX, clientY }) => {
    document.elementFromPoint(clientX, clientY)?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX, clientY }),
    );
  }, at);
  await page.waitForTimeout(300);
  await expect(menu).toBeVisible();
  await target.dispatchEvent("pointerup", { pointerType: "touch", isPrimary: true, bubbles: true, ...at });
  await expect(menu).toBeVisible();
});

test("every list's menu has like, add to playlist and delete, the liked list included", async ({ page }) => {
  await page.goto(APP_URL);
  for (const tab of ["Liked", "All songs"]) {
    await page.getByRole("tab", { name: tab, exact: true }).click();
    const menu = await openMenu(page, "Charlie");
    await expect(menu.getByRole("button", { name: "Unlike" })).toBeVisible();
    await expect(menu.getByRole("button", { name: "Add to playlist" })).toBeVisible();
    await expect(menu.getByRole("button", { name: "Remove from library" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  }
});

test("a long press opens the menu and does not start the song", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(APP_URL);
  const target = row(page, "Bravo");
  await expect(target).toBeVisible();
  const box = await target.boundingBox();
  if (!box) throw new Error("row has no box");
  const at = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
  await target.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, bubbles: true, ...at });
  await page.waitForTimeout(700);
  const menu = page.getByRole("dialog", { name: "Options for Bravo" });
  await expect(menu).toBeVisible();
  await target.dispatchEvent("pointerup", { pointerType: "touch", isPrimary: true, bubbles: true, ...at });
  await target.getByRole("button", { name: "Play Bravo" }).dispatchEvent("click");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/menu-phone.png` });
  await expect(player(page)).not.toContainText("Bravo");
});
