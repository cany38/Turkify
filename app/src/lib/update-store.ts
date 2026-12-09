"use client";

import { UPDATER_ENABLED } from "./build-flavor";
import {
  parseUpdateStatus,
  readDesktopMarker,
  updateCheckDelayMs,
  UPDATE_STATUS_PATH,
  updateErrorDetail,
} from "./update";
import { emitUpdate, getUpdateSnapshot } from "./update-state";

export {
  getServerUpdateSnapshot,
  getUpdateSnapshot,
  subscribeUpdate,
} from "./update-state";
export type { InstallState, UpdateSnapshot } from "./update-state";

// Set by playwright.config.ts for the dev server; false in every shipped
// bundle, where `process.env` is replaced by an empty object.
const TEST_BUILD = process.env.NEXT_PUBLIC_TURKIFY_ACCESS_GATE_TEST === "1";

let hostStarted = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let checkInFlight = false;

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  const text = String(error).trim();
  return text.length > 0 ? text : "unknown error";
}

/**
 * Called once from the notice at the root of the app. It reads the desktop
 * marker (not a user-agent guess) and schedules the single automatic check.
 * Beta returns before any timer exists; a browser has no marker and is not an
 * update host, so the iPhone PWA never calls the API either.
 */
export function startUpdateCenter(): void {
  if (hostStarted) return;
  hostStarted = true;
  const host = UPDATER_ENABLED && readDesktopMarker() !== null;
  emitUpdate({ host });
  const snapshot = getUpdateSnapshot();
  if (!host || snapshot.checked || checkInFlight) return;
  const search = typeof window === "undefined" ? "" : window.location.search;
  const delay = updateCheckDelayMs(search, TEST_BUILD);
  timer = setTimeout(() => {
    timer = null;
    void checkForUpdates();
  }, delay);
}

/**
 * One check. A pending startup timer is cancelled rather than left to fire a
 * second read; a request already in flight is never duplicated.
 */
export async function checkForUpdates(): Promise<void> {
  if (!UPDATER_ENABLED || checkInFlight || getUpdateSnapshot().host === false) return;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  checkInFlight = true;
  emitUpdate({ checking: true, error: null });
  try {
    const response = await fetch(UPDATE_STATUS_PATH, { cache: "no-store" });
    if (response.status === 404 || response.status === 405) {
      // The route is not in this package; hide the card instead of showing a
      // dead one. An old package is the expected case on iOS/web too.
      emitUpdate({ checking: false, checked: true, routePresent: false, error: null });
      return;
    }
    const body = await response.text();
    if (!response.ok) {
      emitUpdate({
        checking: false,
        checked: true,
        error: updateErrorDetail(body, response.status),
      });
      return;
    }
    let payload: unknown = null;
    try {
      payload = JSON.parse(body);
    } catch {
      payload = null;
    }
    const status = parseUpdateStatus(payload);
    if (status === null) {
      emitUpdate({
        checking: false,
        checked: true,
        error: updateErrorDetail(body, response.status),
      });
      return;
    }
    emitUpdate({ checking: false, checked: true, routePresent: true, status, error: null });
  } catch (error) {
    // A network failure is temporary, but reporting it now beats hiding it.
    emitUpdate({ checking: false, checked: true, error: errorMessage(error) });
  } finally {
    checkInFlight = false;
  }
}
