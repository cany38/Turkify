import { expect, test } from "@playwright/test";

const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3400";

test.use({ channel: "chromium" });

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

test.beforeEach(async ({ page }) => {
  // The labels asserted here are English; pin the locale instead of relying on
  // the default one.
  await page.addInitScript(() => localStorage.setItem("turkify:locale:v1", "en"));
});

test("Edge exposes the playing and restored track through its native media session", async ({ page }) => {
  await page.route("**/api/media/list", (route) => route.fulfill({ json: [TRACK] }));
  await page.route("**/api/media?**", (route) =>
    route.fulfill({ status: 200, contentType: "audio/wav", body: silentWav() }),
  );
  await page.route("**/api/library", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: null }) }),
  );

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
