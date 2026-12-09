import { expect, test } from "@playwright/test";

import { nav, openApp, trackExternalRequests } from "./back-navigation-fixtures";

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

let external: { count: number };
test.beforeEach(async ({ context }) => {
  external = await trackExternalRequests(context);
});
test.afterEach(() => {
  expect(external.count, "external network calls").toBe(0);
});

test("each level pushes History state and its close button consumes one History step", async ({ page }) => {
  await page.addInitScript(() => {
    const scope = window as Window & { __navOps?: { push: number; back: number } };
    scope.__navOps = { push: 0, back: 0 };
    const push = history.pushState.bind(history);
    history.pushState = ((...args: Parameters<History["pushState"]>) => {
      scope.__navOps!.push += 1;
      return push(...args);
    }) as History["pushState"];
    const back = history.back.bind(history);
    history.back = () => {
      scope.__navOps!.back += 1;
      back();
    };
  });
  await openApp(page);
  const operations = () => page.evaluate(() => {
    const scope = window as Window & { __navOps?: { push: number; back: number } };
    return scope.__navOps;
  });
  const initial = await operations();

  await nav(page).getByRole("button", { name: "Library", exact: true }).click();
  expect((await operations())!.push).toBe(initial!.push + 1);
  await page.getByRole("button", { name: /^Road Trip/ }).click();
  expect((await operations())!.push).toBe(initial!.push + 2);

  await page.getByRole("button", { name: "Back to library" }).click();
  await expect(page.getByRole("heading", { name: "Playlists" })).toBeVisible();
  expect((await operations())!.back).toBe(initial!.back + 1);

  await nav(page).getByRole("button", { name: "Home", exact: true }).click();
  await expect(page.locator("#home-title")).toBeVisible();
  expect((await operations())!.push).toBe(initial!.push + 3);
});
