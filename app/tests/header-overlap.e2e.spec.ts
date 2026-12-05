import { expect, test } from "@playwright/test";

/**
 * Nothing in the list may paint over the mobile top bar.
 *
 * A track row's action cluster is z-20 so it stays above the row's full-size
 * play overlay, and the header used to be z-20 too. Equal z-index means the
 * later element in the document wins, so scrolling dragged hearts, pluses and
 * bins straight across the Turkify logo. The header is now z-30.
 *
 * The assertion is geometric rather than a class check: for every action
 * button that overlaps the header's box, the topmost element at that point
 * must be the header (or something inside it), never the button.
 */
const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3400";

test.use({ channel: "chromium", viewport: { width: 412, height: 915 } });

test("list buttons never paint over the mobile top bar", async ({ page }) => {
  await page.goto(APP_URL);

  const header = page.locator("header").first();
  await expect(header).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("main ul li").first()).toBeVisible({ timeout: 30_000 });

  // Scroll far enough that rows are travelling under the bar.
  await page.mouse.wheel(0, 900);
  await page.waitForTimeout(600);

  const headerBox = await header.boundingBox();
  expect(headerBox).not.toBeNull();

  const overlapping = await page.evaluate((box) => {
    const bar = document.querySelector("header");
    if (!bar) return ["header missing"];
    const bad: string[] = [];
    for (const button of Array.from(document.querySelectorAll("main ul li button"))) {
      const rect = button.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      // Only buttons that actually sit within the bar's band can cover it.
      if (rect.bottom <= box.y || rect.top >= box.y + box.height) continue;
      const x = rect.x + rect.width / 2;
      const y = Math.max(box.y + 1, Math.min(rect.y + rect.height / 2, box.y + box.height - 1));
      const top = document.elementFromPoint(x, y);
      if (top && !bar.contains(top) && top !== bar) {
        bad.push(`${button.getAttribute("aria-label") ?? button.className}`.slice(0, 80));
      }
    }
    return bad;
  }, headerBox!);

  expect(overlapping, `these list buttons covered the top bar: ${overlapping.join(" | ")}`).toEqual([]);

  await page.screenshot({ path: "test-results/header-overlap.png" });
});
