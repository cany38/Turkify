import { expect, test } from "@playwright/test";

/**
 * A running transfer must make the library re-read the folder as songs land.
 *
 * The copy publishes each track only once it is complete, so the folder grows
 * one finished song at a time. Before this, the page asked for the track list
 * at startup and then never again, so a thousand-song transfer looked frozen
 * from the first song to the last.
 *
 * Every request here is answered by the test, so the machine's real library
 * and the real transfer API are never touched.
 */
const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3400";

test.use({ channel: "chromium", viewport: { width: 1280, height: 900 } });

test("the track list is re-read while a transfer is running", async ({ page }) => {
  let copied = 0;
  let listReads = 0;

  // A paired device to transfer from, always online.
  await page.route("**/api/devices", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        devices: [
          {
            id: "fixture",
            name: "Fixture PC",
            url: "http://192.168.1.29:3400",
            hasToken: true,
            status: "online",
            current: false,
            main: false,
          },
        ],
        origin: APP_URL,
      }),
    });
  });

  // The job the settings view polls: one more song copied every read.
  await page.route("**/api/transfer", async (route) => {
    copied += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job: {
          id: "fixture-job",
          deviceUrl: "http://192.168.1.29:3400",
          state: "running",
          total: 1000,
          copied,
          failed: 0,
          currentFile: `Song ${copied}`,
          error: null,
        },
      }),
    });
  });

  // The folder as it grows. Counting the reads is the actual assertion.
  await page.route("**/api/media/list", async (route) => {
    listReads += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([]),
    });
  });

  await page.goto(APP_URL);
  await page.getByRole("button", { name: /Ayarlar|Settings/ }).click();

  // The startup read, before any transfer progress is known.
  await expect.poll(() => listReads, { timeout: 20_000 }).toBeGreaterThan(0);
  const atStart = listReads;

  // Settings polls the job every 3s; each poll reports new songs on disk.
  await expect
    .poll(() => listReads, { timeout: 30_000, message: "the list was never re-read while copying" })
    .toBeGreaterThan(atStart + 1);

  expect(copied).toBeGreaterThan(1);
});
