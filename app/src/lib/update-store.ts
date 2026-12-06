"use client";

import {
  parseUpdateStatus,
  readIosUpdateHost,
  RELEASES_URL,
  updateCheckDelayMs,
  UPDATE_OPEN_PATH,
  UPDATE_STATUS_PATH,
  updateErrorDetail,
} from "./update";
import { emitUpdate, getUpdateSnapshot } from "./update-state";

export {
  getServerUpdateSnapshot,
  getUpdateSnapshot,
  subscribeUpdate,
} from "./update-state";
export type { UpdateSnapshot } from "./update-state";

// Vite does not guarantee a `process` global in the native bundle, so the
// reference is guarded. The Playwright config sets the variable for tests.
const TEST_BUILD =
  typeof process !== "undefined" &&
  process.env?.NEXT_PUBLIC_TURKIFY_ACCESS_GATE_TEST === "1";

let hostStarted = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let checkInFlight = false;
let openInFlight = false;

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  const text = String(error).trim();
  return text.length > 0 ? text : "unknown error";
}

/**
 * Runs once from the notice at the root of the app. Only the native iOS shell
 * is a host; the PWA and a plain browser never schedule a request.
 */
export function startUpdateCenter(): void {
  if (hostStarted) return;
  hostStarted = true;
  const host = readIosUpdateHost();
  emitUpdate({ host });
  const snapshot = getUpdateSnapshot();
  if (!host || snapshot.checked || snapshot.checking) return;
  const search = typeof window === "undefined" ? "" : window.location.search;
  timer = setTimeout(() => {
    timer = null;
    void checkForUpdates();
  }, updateCheckDelayMs(search, TEST_BUILD));
}

/** One check. A pending startup timer is cancelled, never duplicated. */
export async function checkForUpdates(): Promise<void> {
  if (checkInFlight || getUpdateSnapshot().host === false) return;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  checkInFlight = true;
  emitUpdate({ checking: true, error: null });
  try {
    const response = await fetch(UPDATE_STATUS_PATH, { cache: "no-store" });
    if (response.status === 404 || response.status === 405) {
      // An old package has no route; hide the card instead of a dead one.
      emitUpdate({ checking: false, checked: true, routePresent: false, status: null, error: null });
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
    emitUpdate({ checking: false, checked: true, error: errorMessage(error) });
  } finally {
    checkInFlight = false;
  }
}

/**
 * User-initiated only. The native side validates the release manifest and
 * opens its official URL in Safari; there is no install request or progress
 * state because an IPA cannot be installed by the app itself.
 */
export async function openUpdateRelease(): Promise<void> {
  if (openInFlight || getUpdateSnapshot().host !== true) return;
  if (getUpdateSnapshot().status?.available !== true) return;
  openInFlight = true;
  emitUpdate({ opening: true, error: null });
  try {
    const response = await fetch(UPDATE_OPEN_PATH, {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: getUpdateSnapshot().status?.url ?? RELEASES_URL }),
    });
    const body = await response.text();
    if (!response.ok) {
      emitUpdate({ opening: false, error: updateErrorDetail(body, response.status) });
      return;
    }
    let payload: unknown = null;
    try {
      payload = JSON.parse(body);
    } catch {
      payload = null;
    }
    if (
      typeof payload !== "object" || payload === null ||
      (payload as { ok?: unknown }).ok !== true
    ) {
      emitUpdate({ opening: false, error: updateErrorDetail(body, response.status) });
      return;
    }
    emitUpdate({ opening: false, error: null });
  } catch (error) {
    emitUpdate({ opening: false, error: errorMessage(error) });
  } finally {
    openInFlight = false;
  }
}