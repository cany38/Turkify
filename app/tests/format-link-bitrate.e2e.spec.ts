import { test, expect, type Page, type TestInfo } from "@playwright/test";

const VIDEO_URL = "https://www.youtube.com/watch?v=VHXsXcqwOCk&pp=ygUKY2F0aGVkcmFsIA%3D%3D";
const CACHE_KEY = "opus:youtube-VHXsXcqwOCk";

async function prepare(page: Page, codecOnly: boolean) {
  await page.addInitScript(({ cacheKey, codecOnly }) => {
    localStorage.setItem("turkify:search-sources:music:v1", JSON.stringify({
      local: true,
      youtube: true,
      spotify: true,
      youtubeLink: true,
    }));
    localStorage.setItem("turkify:search-mode:v1", "music");
    localStorage.setItem("turkify:search-tab:v1", "search");
    localStorage.setItem("turkify:audio-format:v1", "opus");
    if (codecOnly) {
      localStorage.setItem("turkify:format-info:v1", JSON.stringify({
        [cacheKey]: {
          info: { codec: "opus", bitrate: null, ext: "webm", sampleRate: 48000 },
          savedAt: Date.now(),
        },
      }));
    }
  }, { cacheKey: CACHE_KEY, codecOnly });
  await page.route("**/api/youtube/link*", (route) =>
    route.fulfill({ json: {
      track: {
        id: "youtube-VHXsXcqwOCk",
        title: "Cathedral",
        artist: "Fixture Artist",
        album: "YouTube",
        duration: 200,
        cover: "/covers/demo-01.svg",
        source: "youtube",
        videoId: "VHXsXcqwOCk",
        externalUrl: "https://www.youtube.com/watch?v=VHXsXcqwOCk",
      },
    } }),
  );
  await page.route("**/api/format*", (route) =>
    route.fulfill({ json: { codec: "opus", bitrate: 128, ext: "webm", sampleRate: 48000 } }),
  );
}

async function expectMeasuredBadge(page: Page, testInfo: TestInfo) {
  await page.goto("/");
  await page.getByRole("button", { name: "Ara", exact: true }).click();
  await page.locator("#youtube-link-input").fill(VIDEO_URL);
  await page.getByRole("button", { name: "Bul", exact: true }).click();
  const row = page.locator('li[data-format-track-id="youtube-VHXsXcqwOCk"]');
  await expect(row).toBeVisible({ timeout: 60_000 });
  await expect(row).toContainText(/OPUS\s*\d+k/, { timeout: 120_000 });
  await page.screenshot({
    path: testInfo.outputPath("b1b-rozet.png"),
    fullPage: true,
  });
}

test("pasted YouTube link shows the measured codec bitrate", async ({ page }, testInfo) => {
  test.setTimeout(200_000);
  await prepare(page, false);
  await expectMeasuredBadge(page, testInfo);
});

test("a codec-only cached value is retried and replaced with the measured bitrate", async ({ page }, testInfo) => {
  test.setTimeout(200_000);
  await prepare(page, true);
  await expectMeasuredBadge(page, testInfo);
});
