import { expect, test, type Page } from "@playwright/test";

const APP_URL =
  process.env.TURKIFY_E2E_URL ??
  process.env.TURKIFY_TEST_URL ?? `http://127.0.0.1:${process.env.TURKIFY_TEST_PORT ?? "3400"}`;

const HISTORY_KEY = "turkify:search-history:v1";

async function mockShell(page: Page) {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.route("**/api/library", (route) => route.fulfill({ status: 200, json: { state: null } }));
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: [] }));
  await page.route("**/api/suggest**", (route) =>
    route.fulfill({ status: 200, json: { suggestions: [] } }),
  );
  await page.route("**/api/search**", (route) =>
    route.fulfill({ status: 200, json: { results: [] } }),
  );
}

async function openSearch(page: Page) {
  await page.goto(APP_URL);
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator("#search-input")).toBeVisible();
}

async function storedHistory(page: Page) {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "[]") as string[], HISTORY_KEY);
}

test("two tabs merge their search history instead of last-write-wins", async ({ context }) => {
  const first = await context.newPage();
  const second = await context.newPage();
  await Promise.all([mockShell(first), mockShell(second)]);
  await Promise.all([openSearch(first), openSearch(second)]);

  const firstInput = first.locator("#search-input");
  const secondInput = second.locator("#search-input");
  await Promise.all([
    (async () => {
      await firstInput.fill("alpha");
      await firstInput.press("Enter");
    })(),
    (async () => {
      await secondInput.fill("beta");
      await secondInput.press("Enter");
    })(),
  ]);

  await expect.poll(() => storedHistory(first)).toEqual(expect.arrayContaining(["alpha", "beta"]));
  await expect.poll(() => storedHistory(second)).toEqual(expect.arrayContaining(["alpha", "beta"]));

  // The first tab's suggestions see the second tab's search too.
  await firstInput.fill("");
  await firstInput.evaluate((input) => (input as HTMLInputElement).blur());
  await firstInput.focus();
  await expect(first.getByRole("option", { name: "alpha", exact: true })).toBeVisible();
  await expect(first.getByRole("option", { name: "beta", exact: true })).toBeVisible();
});
