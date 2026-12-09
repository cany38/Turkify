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

test("the root Android bridge moves to recents without pausing music", async ({ page }) => {
  await page.addInitScript(() => {
    const scope = window as Window & {
      __fakeAudios?: HTMLAudioElement[];
      __moveTaskToBack?: number;
      __fakeAndroidBack?: () => boolean;
    };
    scope.__fakeAudios = [];
    scope.__moveTaskToBack = 0;
    const RealAudio = window.Audio;
    window.Audio = new Proxy(RealAudio, {
      construct(target, args) {
        const audio = Reflect.construct(target, args) as HTMLAudioElement;
        scope.__fakeAudios!.push(audio);
        return audio;
      },
    });
    scope.__fakeAndroidBack = () => {
      const handled = window.__turkifyBack?.() === true;
      if (!handled) scope.__moveTaskToBack! += 1;
      return handled;
    };
  });
  await openApp(page);
  await nav(page).getByRole("button", { name: "Library", exact: true }).click();
  await page.getByRole("button", { name: "Play Local Song" }).click();
  await expect.poll(() => page.evaluate(() => {
    const scope = window as Window & { __fakeAudios?: HTMLAudioElement[] };
    return scope.__fakeAudios?.some((audio) => !audio.paused) ?? false;
  })).toBe(true);

  // One real back closes Library; the next one is the root native fallback.
  expect(await page.evaluate(() => window.__turkifyBack?.())).toBe(true);
  await expect(page.locator("#home-title")).toBeVisible();
  expect(await page.evaluate(() => {
    const scope = window as Window & { __fakeAndroidBack?: () => boolean };
    return scope.__fakeAndroidBack?.();
  })).toBe(false);
  expect(await page.evaluate(() => {
    const scope = window as Window & { __moveTaskToBack?: number };
    return scope.__moveTaskToBack;
  })).toBe(1);
  expect(await page.evaluate(() => {
    const scope = window as Window & { __fakeAudios?: HTMLAudioElement[] };
    return scope.__fakeAudios?.some((audio) => !audio.paused) ?? false;
  })).toBe(true);
  await expect(page.locator("#home-title")).toBeVisible();
});
