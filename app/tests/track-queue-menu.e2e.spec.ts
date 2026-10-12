import { expect, test, type Locator, type Page } from "@playwright/test";

import type { LibraryState } from "../src/lib/types";

// localhost: the dev server serves its client code to localhost only.
const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://localhost:3400";
const SHOTS = process.env.TURKIFY_E2E_SHOTS;

test.use({ channel: "msedge", serviceWorkers: "block" });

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

  await row(page, last).click({ button: "right" });
  const menu = page.getByRole("dialog", { name: `Options for ${last}` });
  await expect(menu).toBeVisible();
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

test("with nothing playing, Add to queue starts the song", async ({ page }) => {
  await page.goto(APP_URL);
  await row(page, "Charlie").click({ button: "right" });
  await page.getByRole("dialog", { name: "Options for Charlie" }).getByRole("button", { name: "Add to queue" }).click();
  await expect(player(page)).toContainText("Charlie");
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
