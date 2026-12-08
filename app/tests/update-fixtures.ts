import { expect, type Page } from "@playwright/test";

/** The Playwright dev server for this suite; never the user's 3400 install. */
export const APP_URL = process.env.TURKIFY_TEST_URL ?? `http://localhost:${process.env.TURKIFY_TEST_PORT ?? "3420"}`;

/** The card's Releases button must point at the public, unauthenticated page. */
export const RELEASES_URL = "https://github.com/cany38/Turkify/releases/latest";

/**
 * The desktop build injects `window.__TURKIFY_APP__` before the first script
 * (desktop/src/main.rs). A plain browser, including the iPhone PWA, has no such
 * marker and must never see the updater, so every desktop test starts here.
 */
export async function markDesktop(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __TURKIFY_APP__?: unknown }).__TURKIFY_APP__ = {
      shell: "tauri",
      version: "1.1.0",
      mode: "prod",
    };
    localStorage.setItem("turkify:locale:v1", "tr");
  });
}

export interface StatusBody {
  current: string;
  available: boolean;
  version: string | null;
  notes: string | null;
  date: string | null;
  supported: boolean;
}

export const AVAILABLE: StatusBody = {
  current: "1.0.0",
  available: true,
  version: "1.1.0",
  notes: "Sesi daha net yapan yeni motor.",
  date: "2026-12-01T00:00:00Z",
  supported: true,
};

/** Serves a status body and counts reads, so "single check" is provable. */
export async function serveStatus(
  page: Page,
  body: StatusBody | Record<string, unknown>,
  status = 200,
): Promise<() => number> {
  let calls = 0;
  await page.route("**/api/update/status", (route) => {
    calls += 1;
    return route.fulfill({ status, json: body });
  });
  return () => calls;
}

/** Ayarlar'i acar ve gercekten acildigini dogrular (hydrate yarisi). */
export async function openSettings(page: Page): Promise<void> {
  const heading = page.getByRole("heading", { name: "Ses formatı" });
  await expect(async () => {
    if (!(await heading.isVisible())) {
      await page.getByRole("button", { name: "Ayarlar", exact: true }).click();
    }
    await expect(heading).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

/** Collects every request that is not this machine, so external requests stay 0. */
export function watchExternal(page: Page): string[] {
  const external: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      external.push(request.url());
    }
  });
  return external;
}
