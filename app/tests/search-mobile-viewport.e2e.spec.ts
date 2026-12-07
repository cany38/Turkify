import { expect, test } from "@playwright/test";

const APP_URL = process.env.TURKIFY_E2E_URL ?? process.env.TURKIFY_TEST_URL ?? `http://localhost:${process.env.TURKIFY_TEST_PORT ?? "3405"}`;

test.use({
  serviceWorkers: "block",
  viewport: { width: 390, height: 844 },
});

const MOCK_RESULTS = Array.from({ length: 20 }, (_, index) => ({
  id: index % 2 === 0 ? `spotify-track-${index}` : `youtube-vid_${index}`,
  title: `TRAKELLA ${index + 1}`,
  artist: `Artist ${index + 1}`,
  album: index % 2 === 0 ? "Album" : "YouTube",
  duration: 185,
  cover: "/covers/demo-01.svg",
  source: index % 2 === 0 ? "spotify" : "youtube",
  ...(index % 2 === 0
    ? { externalUrl: `https://open.spotify.com/track/t${index}`, previewUrl: null }
    : { videoId: `vid_${index}`, externalUrl: `https://www.youtube.com/watch?v=vid_${index}` }),
}));

test("mobile search keeps input on top, hides bottom bars during keyboard, and avoids bogus 0 local results", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.route("**/api/library", (route) => route.fulfill({ status: 200, json: { state: null } }));
  await page.route("**/api/media/list", (route) => route.fulfill({
    status: 200,
    json: [
      { fileName: "song.mp3", title: "Local Song", artist: "Local Artist", album: "Local", duration: 180, size: 1024, modifiedAt: 1 },
    ],
  }));
  await page.route("**/api/suggest**", (route) => route.fulfill({
    status: 200,
    json: { suggestions: ["trakel", "trakela", "trakella"] },
  }));
  await page.route("**/api/search**", (route) => route.fulfill({
    status: 200,
    json: { results: MOCK_RESULTS, query: "Trakella" },
  }));

  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  const mobileNav = page.getByRole("navigation", { name: "Mobile navigation" });
  const playerRegion = page.getByRole("region", { name: "Player" });
  await expect(mobileNav).toBeVisible();
  await expect(playerRegion).toBeVisible();

  await mobileNav.getByRole("button", { name: "Search", exact: true }).click();
  const input = page.locator("#search-input");
  await expect(input).toBeVisible();
  await input.focus();

  // Simulate Android adjustResize + native IME signal while input stays focused.
  await page.evaluate(() => {
    (window as Window & { __turkifyImeVisible?: boolean }).__turkifyImeVisible = true;
    window.dispatchEvent(new CustomEvent("turkify-ime", { detail: { visible: true } }));
  });
  await page.setViewportSize({ width: 390, height: 500 });
  await expect(page.locator("header")).toBeHidden();
  await expect(mobileNav).toBeHidden();
  await expect(playerRegion).toBeHidden();

  const inputTopWhileTyping = await input.boundingBox();
  expect(inputTopWhileTyping).not.toBeNull();
  expect(inputTopWhileTyping!.y).toBeGreaterThanOrEqual(0);
  expect(inputTopWhileTyping!.y).toBeLessThanOrEqual(20);

  await input.fill("Trakella");
  const suggestions = page.locator("#search-suggestions");
  await expect(suggestions).toBeVisible();
  await expect(page.getByRole("option", { name: "trakel", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "trakela", exact: true })).toBeVisible();
  const suggBox = await suggestions.boundingBox();
  expect(suggBox).not.toBeNull();
  expect(suggBox!.y + suggBox!.height).toBeLessThanOrEqual(500);

  await page.locator('#search-tabpanel form[role="search"] button[type="submit"]').click();
  await page.evaluate(() => {
    (window as Window & { __turkifyImeVisible?: boolean }).__turkifyImeVisible = false;
    window.dispatchEvent(new CustomEvent("turkify-ime", { detail: { visible: false } }));
  });
  await page.setViewportSize({ width: 390, height: 844 });

  await expect(page.locator("#search-external-title")).toHaveText("20 results");
  await expect(page.locator('section[aria-labelledby="search-results-title"]')).toHaveCount(0);
  await expect(page.locator("header")).toBeVisible();
  await expect(mobileNav).toBeVisible();
  await expect(playerRegion).toBeVisible();

  const navBox = await mobileNav.boundingBox();
  const playerBox = await playerRegion.boundingBox();
  expect(navBox!.y + navBox!.height).toBeGreaterThan(830);
  expect(playerBox!.y + playerBox!.height).toBeLessThanOrEqual(navBox!.y + 1);

  await page.evaluate(() => window.scrollTo(0, 700));
  await page.waitForTimeout(200);
  const scrolledInputBox = await input.boundingBox();
  const headerBox = await page.locator("header").boundingBox();
  expect(headerBox).not.toBeNull();
  expect(scrolledInputBox).not.toBeNull();
  expect(scrolledInputBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height - 1);
  expect(scrolledInputBox!.y).toBeLessThanOrEqual(headerBox!.y + headerBox!.height + 24);

  const inputTopmost = await page.evaluate(() => {
    const el = document.querySelector("#search-input");
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit === el || el.contains(hit);
  });
  expect(inputTopmost).toBe(true);
});

test("youtube link box has no purple backlight, matches #121212 background, and uses neutral gray placeholder", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.route("**/api/library", (route) => route.fulfill({ status: 200, json: { state: null } }));
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: [] }));
  await page.route("**/api/suggest**", (route) => route.fulfill({ status: 200, json: { suggestions: [] } }));
  await page.route("**/api/search**", (route) => route.fulfill({ status: 200, json: { results: [] } }));

  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Search", exact: true }).click();
  await page.locator("label").filter({ hasText: "YouTube link" }).click();

  const ytInput = page.locator("#youtube-link-input");
  await expect(ytInput).toBeVisible();
  await ytInput.focus();

  const styles = await ytInput.evaluate((input) => {
    const form = input.closest("form")!;
    const card = form.parentElement!;
    const cardStyle = getComputedStyle(card);
    const formStyle = getComputedStyle(form);
    const placeholderColor = getComputedStyle(input, "::placeholder").color;
    const searchPlaceholderColor = getComputedStyle(document.querySelector("#search-input")!, "::placeholder").color;
    return {
      cardBg: cardStyle.backgroundColor,
      cardShadow: cardStyle.boxShadow,
      formBg: formStyle.backgroundColor,
      formShadow: formStyle.boxShadow,
      placeholderColor,
      searchPlaceholderColor,
    };
  });

  expect(styles.cardBg).toBe("rgb(18, 18, 18)");
  expect(styles.cardShadow).toBe("none");
  expect(styles.formBg).toBe("rgb(18, 18, 18)");
  expect(styles.formShadow).toBe("none");
  expect(styles.placeholderColor).toBe(styles.searchPlaceholderColor);
});

test("pinch zoom does not hide the mobile chrome while search is focused", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.route("**/api/library", (route) => route.fulfill({ status: 200, json: { state: null } }));
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: [] }));
  await page.route("**/api/suggest**", (route) => route.fulfill({
    status: 200,
    json: { suggestions: [] },
  }));
  await page.route("**/api/search**", (route) => route.fulfill({ status: 200, json: { results: [] } }));

  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  const mobileNav = page.getByRole("navigation", { name: "Mobile navigation" });
  const playerRegion = page.getByRole("region", { name: "Player" });
  await mobileNav.getByRole("button", { name: "Search", exact: true }).click();
  const input = page.locator("#search-input");
  await input.focus();
  await expect(page.locator("header")).toBeVisible();
  await expect(mobileNav).toBeVisible();
  await expect(playerRegion).toBeVisible();

  const client = await page.context().newCDPSession(page);
  await client.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
  await expect.poll(() => page.evaluate(() => window.visualViewport?.scale ?? 1)).toBeGreaterThan(1.01);
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));

  await expect(page.locator("header")).toBeVisible();
  await expect(mobileNav).toBeVisible();
  await expect(playerRegion).toBeVisible();
  await client.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
});
