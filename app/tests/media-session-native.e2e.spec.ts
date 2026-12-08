import { chromium, expect, test } from "@playwright/test";

const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3400";

// No catalog ships with the app (`LIBRARY_TRACKS` is empty): the library is
// whatever the Musics folder holds, so the disk read is seeded with the track
// this test plays. A real (silent) WAV is served for its bytes: the native
// media session only reaches "playing" once the element actually plays.
const TRACK = {
  fileName: "aria-math.mp3",
  title: "Aria Math",
  artist: "C418",
  album: "Minecraft Volume Beta",
  duration: 173,
  size: 2048,
  modifiedAt: 1,
};

function silentWav(seconds = 1): Buffer {
  const sampleRate = 8000;
  const samples = sampleRate * seconds;
  const buffer = Buffer.alloc(44 + samples);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + samples, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate, 28);
  buffer.writeUInt16LE(1, 32);
  buffer.writeUInt16LE(8, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(samples, 40);
  buffer.fill(0x80, 44);
  return buffer;
}

/** The same fixtures the web run needs, applied to whichever page is playing. */
async function seedPlayback(page: import("@playwright/test").Page) {
  await page.addInitScript(() => localStorage.setItem("turkify:locale:v1", "en"));
  await page.route("**/api/media/list", (route) => route.fulfill({ json: [TRACK] }));
  await page.route("**/api/media?**", (route) =>
    route.fulfill({ status: 200, contentType: "audio/wav", body: silentWav() }),
  );
  await page.route("**/api/library", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: null }) }),
  );
}

/**
 * Chromium's own Media Session is what a browser/PWA user gets. This says
 * exactly that: it is the web fallback, not the Windows taskbar bridge.
 */
test.use({ channel: "chromium" });

test.describe("web media session (Chromium)", () => {
  test("a played and then restored track appears in the Media Session API", async ({ page }) => {
    await seedPlayback(page);

    await page.goto(APP_URL);
    await page.getByRole("tab", { name: "All songs", exact: true }).click();
    await page.getByRole("button", { name: "Play Aria Math", exact: true }).click();

    await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe("Aria Math");
    await expect.poll(() => page.evaluate(() => navigator.mediaSession.playbackState)).toBe("playing");

    await page.reload();
    await expect(page.getByText("Aria Math", { exact: true }).last()).toBeVisible();
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe("Aria Math");
    await expect.poll(() => page.evaluate(() => navigator.mediaSession.playbackState)).toBe("paused");
  });
});

/**
 * The same flow in the real Edge engine, which is the one a WebView2 host
 * embeds. Edge ships with Windows but not with every CI image, so a missing
 * browser skips cleanly instead of failing the suite for an environment
 * reason the code cannot fix.
 */
test.describe("web media session (Edge/WebView2 engine)", () => {
  test("a played track reaches the Media Session API under Edge", async ({}, testInfo) => {
    test.setTimeout(90_000);
    const browser = await chromium.launch({ channel: "msedge" }).catch(() => null);
    if (!browser) {
      testInfo.skip(true, "Microsoft Edge is not installed, so the WebView2 engine cannot be exercised here");
      return;
    }
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await seedPlayback(page);

      await page.goto(APP_URL);
      await page.getByRole("tab", { name: "All songs", exact: true }).click();
      await page.getByRole("button", { name: "Play Aria Math", exact: true }).click();

      await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
      await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe("Aria Math");
      await expect.poll(() => page.evaluate(() => navigator.mediaSession.playbackState)).toBe("playing");
    } finally {
      await browser.close();
    }
  });
});
