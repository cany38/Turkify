import { expect, test } from "@playwright/test";

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://localhost:3400";

test.use({ channel: "chromium", serviceWorkers: "block" });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
    localStorage.setItem("turkify:search-history:v1", JSON.stringify([
      "Shape of You", "Shivers", "Yesterday", "Hello", "Halo", "Believer",
      "Numb", "Flowers", "Havana", "Perfect", "Bad Guy", "Counting Stars",
    ]));
  });
  await page.route("**/api/library", (route) => route.fulfill({ status: 200, json: { state: null } }));
  await page.route("**/api/media/list", (route) => route.fulfill({ status: 200, json: [] }));
  await page.route("**/api/suggest**", (route) => route.fulfill({
    status: 200,
    json: { suggestions: ["Shape of You", "Shallow"] },
  }));
  await page.route("**/api/search**", (route) => route.fulfill({ status: 200, json: { results: [] } }));
});

test("search history keeps every entry while showing ten removable suggestions", async ({ page }) => {
  await page.goto(APP_URL);
  await page.getByRole("button", { name: "Search", exact: true }).click();

  const input = page.getByRole("combobox", { name: "Search songs or artists" });
  await input.focus();
  await expect(page.getByRole("option")).toHaveCount(10);

  const removeShape = page.getByRole("button", { name: "Clear: Shape of You" });
  await expect(removeShape).toBeVisible();
  const appearance = await removeShape.evaluate((button) => {
    const icon = button.querySelector("svg");
    const box = button.getBoundingClientRect();
    const iconBox = icon?.getBoundingClientRect();
    return {
      color: getComputedStyle(button).color,
      width: box.width,
      height: box.height,
      iconWidth: iconBox?.width,
      iconHeight: iconBox?.height,
      strokeWidth: icon ? getComputedStyle(icon).strokeWidth : null,
    };
  });
  expect(appearance).toEqual({
    color: "rgb(255, 77, 79)",
    width: 44,
    height: 44,
    iconWidth: 20,
    iconHeight: 20,
    strokeWidth: "1.5px",
  });

  await input.fill("sh");
  await expect(page.getByRole("option", { name: "Shape of You", exact: true })).toBeVisible();

  let dialogs = 0;
  page.on("dialog", async (dialog) => {
    dialogs += 1;
    await dialog.dismiss();
  });
  await removeShape.click();
  expect(dialogs).toBe(0);
  await expect(page.getByRole("option", { name: "Shape of You", exact: true })).toHaveCount(0);
  await expect(page.getByRole("option", { name: "Shallow", exact: true })).toBeVisible();

  const removedState = await page.evaluate(() => ({
    history: JSON.parse(localStorage.getItem("turkify:search-history:v1") ?? "[]"),
    dismissed: JSON.parse(localStorage.getItem("turkify:search-history-dismissed:v1") ?? "[]"),
  }));
  expect(removedState.history).not.toContain("Shape of You");
  expect(removedState.dismissed).toContain("Shape of You");

  await input.fill("Shape of You");
  await input.press("Enter");
  await input.focus();
  await input.fill("Shape of You");
  await input.press("Enter");
  const repeated = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("turkify:search-history:v1") ?? "[]") as string[],
  );
  expect(repeated.filter((item) => item.toLocaleLowerCase("en") === "shape of you")).toHaveLength(1);
});
