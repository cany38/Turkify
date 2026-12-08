import { expect, test } from "@playwright/test";

/**
 * Opening a page puts you at its top.
 *
 * The window is the scroller, so it used to keep the offset of the page you
 * left: scroll down the library, tap a playlist, and its track list opened
 * already scrolled into the middle.
 *
 * Phone width is where it was noticed, so that is what is asserted. Selectors
 * go by role rather than label, so the browser profile's locale does not
 * matter.
 */
const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3400";

test.use({ channel: "chromium", viewport: { width: 412, height: 915 } });

const offset = (page: import("@playwright/test").Page) =>
  page.evaluate(() => window.scrollY);

test("a page opened from a scrolled one starts at the top", async ({ page }) => {
  await page.goto(APP_URL);
  await expect(page.locator("main ul li").first()).toBeVisible({ timeout: 30_000 });

  const nav = page.getByRole("navigation").last();
  const tabs = nav.getByRole("button");
  await expect(tabs.first()).toBeVisible();

  // The wheel needs a position over the content; at the default corner it
  // lands on chrome that does not scroll.
  await page.mouse.move(200, 400);
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, 2500);
      return offset(page);
    }, { timeout: 10_000 })
    .toBeGreaterThan(100);

  // Every other tab in the bottom bar must open at its own top.
  const count = await tabs.count();
  for (let index = 1; index < count; index++) {
    await tabs.nth(index).click();
    await expect.poll(() => offset(page), { timeout: 10_000 }).toBe(0);

    // Scroll this one down too, so the next tab is entered from a scrolled
    // page rather than from one that happened to be short. A page with
    // nothing below the fold simply stays at 0, which is also fine.
    await page.mouse.move(200, 400);
    await page.mouse.wheel(0, 2500);
    await page.waitForTimeout(300);
  }

  // And back to the first tab, which is where the report came from.
  await tabs.first().click();
  await expect.poll(() => offset(page), { timeout: 10_000 }).toBe(0);
});
