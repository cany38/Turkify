import { expect, type BrowserContext, type Page } from "@playwright/test";

/*
 * Shared scaffolding for the back-navigation e2e tests (R8b).
 *
 * Every API call is answered locally and every non-local URL is blocked, so a
 * test can prove the phone app makes its own requests only.
 */

// 8-bit mono PCM WAV: a real, decodable file so the player shows the track.
export const TINY_WAV = (() => {
  const data = 8000;
  const buffer = Buffer.alloc(44 + data);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + data, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24);
  buffer.writeUInt32LE(8000, 28);
  buffer.writeUInt16LE(1, 32);
  buffer.writeUInt16LE(8, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(data, 40);
  buffer.fill(128, 44);
  return buffer;
})();

export const LIBRARY = {
  likedIds: [],
  playlists: [{
    id: "pl-road-trip",
    name: "Road Trip",
    trackIds: ["disk-song.wav"],
    createdAt: 1,
  }],
  removedTrackIds: [],
  externalTracks: [],
};

export const MEDIA_ITEM = {
  fileName: "song.wav",
  title: "Local Song",
  artist: "Local Artist",
  album: "Local",
  duration: 1,
  size: TINY_WAV.length,
  modifiedAt: 1,
};

/** A library tall enough to scroll on a phone. */
export const MEDIA_ITEMS = [
  MEDIA_ITEM,
  ...Array.from({ length: 24 }, (_, index) => ({
    ...MEDIA_ITEM,
    fileName: `extra-${index + 1}.wav`,
    title: `Extra Song ${index + 1}`,
    modifiedAt: index + 2,
  })),
];

/** Counts (and blocks) any request that leaves 127.0.0.1/localhost. */
export async function trackExternalRequests(context: BrowserContext) {
  const counter = { count: 0 };
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return route.continue();
    counter.count += 1;
    return route.fulfill({ status: 200, contentType: "text/plain", body: "blocked" });
  });
  return counter;
}

export function appUrl(): string {
  return process.env.TURKIFY_E2E_URL ?? "/";
}

async function mockApi(page: Page) {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await page.route(/\/api\/library$/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: LIBRARY, revision: 1 }) }));
  await page.route(/\/api\/media\/list$/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MEDIA_ITEMS) }));
  await page.route(/\/api\/media\?f=song\.wav$/, (route) =>
    route.fulfill({ status: 200, contentType: "audio/wav", body: TINY_WAV }));
  await page.route(/\/api\/suggest/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ suggestions: [] }) }));
  await page.route(/\/api\/search/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ results: [], query: "" }) }));
}

/** Opens the app with fake data; `standalone` fakes an installed iOS PWA. */
export async function openApp(page: Page, options: { standalone?: boolean } = {}) {
  await mockApi(page);
  if (options.standalone) {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "standalone", { configurable: true, get: () => true });
    });
  }
  await page.goto(appUrl());
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await expect(page.getByRole("navigation", { name: "Mobile navigation" })).toBeVisible();
  // The mount effect installs the guard and the bridge after the first paint;
  // waiting for it keeps a fast first back press from leaving the document.
  await expect.poll(() => page.evaluate(() => typeof window.__turkifyBack)).toBe("function");
}

export function nav(page: Page) {
  return page.getByRole("navigation", { name: "Mobile navigation" });
}

export async function browserBack(page: Page) {
  await page.evaluate(() => history.back());
}

export function playerDialog(page: Page) {
  return page.getByRole("dialog", { name: "Player", exact: true });
}

/** Home → Library → playlist detail, optionally with the player sheet and menu. */
export async function openRoomForBack(page: Page, { playerAndMenu }: { playerAndMenu: boolean }) {
  await nav(page).getByRole("button", { name: "Library", exact: true }).click();
  await page.getByRole("button", { name: /^Road Trip/ }).click();
  await expect(page.getByRole("heading", { name: "Road Trip" })).toBeVisible();
  if (!playerAndMenu) return;
  await page.getByRole("button", { name: "Play Local Song" }).click();
  await page.getByRole("button", { name: "Open the full-screen player" }).click();
  await expect(playerDialog(page)).not.toHaveClass(/pointer-events-none/);
  await playerDialog(page).getByRole("button", { name: "Song options" }).click();
  await expect(page.getByRole("dialog", { name: "Song options" })).toBeVisible();
}

/** Dispatches a real touch sequence; the app reads touches, not pointers. */
export async function swipe(page: Page, selector: string, fromX = 6, toX = 140) {
  await page.evaluate(({ selector, fromX, toX }) => {
    const target = document.querySelector(selector);
    if (!target) throw new Error(`missing swipe target: ${selector}`);
    const make = (x: number) => new Touch({
      identifier: 11,
      target,
      clientX: x,
      clientY: 400,
      screenX: x,
      screenY: 400,
      pageX: x,
      pageY: 400,
    });
    const fire = (type: string, x: number) => {
      const touch = make(x);
      const ended = type === "touchend";
      target.dispatchEvent(new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        touches: ended ? [] : [touch],
        targetTouches: ended ? [] : [touch],
        changedTouches: [touch],
      }));
    };
    fire("touchstart", fromX);
    fire("touchmove", fromX + 45);
    fire("touchmove", toX);
    fire("touchend", toX);
  }, { selector, fromX, toX });
}
