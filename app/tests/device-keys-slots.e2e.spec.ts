import { expect, test } from "@playwright/test";

/**
 * The two questions `/api/device-keys` answers, which used to share one answer.
 *
 * "What did another device give me" is asked by this device's own page, so it
 * can adopt the keys, per-song remix profiles and play counts a transfer
 * brought. "What do you have for me" is asked by a paired device pulling.
 *
 * Answering both with the staged bundle was the bug: every page load stages
 * this device's own snapshot, so the page kept getting its own settings back -
 * empty keys on a fresh machine - while a full pulled bundle sat on disk
 * unread. That is exactly what left a 724-song transfer with no API keys, no
 * remix profiles and an empty Most Played.
 */
const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3400";

test.use({ channel: "chromium" });

test("the pulled bundle is never shadowed by this device's own staging", async ({ request }) => {
  // Stage something recognisable, as every open page does on its own.
  const staged = await request.put(`${APP_URL}/api/device-keys`, {
    // The route refuses a cross-origin write, as it should.
    headers: { Origin: APP_URL },
    data: { state: { audioFormat: "opus", history: { "download-staged-marker": { count: 1, lastPlayed: 1 } } } },
  });
  expect(staged.ok()).toBeTruthy();

  // What a paired device pulling from here sees: this device's own offer.
  const offered = await request.get(`${APP_URL}/api/device-keys`, {
    headers: { "x-turkify-client": "1" },
  });
  expect(offered.ok()).toBeTruthy();
  const offeredBundle = (await offered.json()).bundle as Record<string, unknown> | null;
  expect(offeredBundle).not.toBeNull();
  expect(Object.keys(offeredBundle!.history as object)).toContain("download-staged-marker");

  // What this device's own page sees: only what a transfer pulled. On a
  // machine that has never received one that is null - and null is the right
  // answer, because the staged marker above must not appear here.
  const mine = await request.get(`${APP_URL}/api/device-keys?pulled=1`, {
    headers: { "x-turkify-client": "1" },
  });
  expect(mine.ok()).toBeTruthy();
  const pulledBundle = (await mine.json()).bundle as Record<string, unknown> | null;
  if (pulledBundle?.history) {
    expect(Object.keys(pulledBundle.history as object)).not.toContain("download-staged-marker");
  }
});
