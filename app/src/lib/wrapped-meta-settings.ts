/**
 * Privacy switch for Wrapped's keyless iTunes enrichment.
 *
 * Decision: default is ON so existing installs keep the current metadata
 * behavior (opt-out, not opt-in). This is the smallest safe change for a
 * shipped feature: a visible Settings toggle, a one-time Wrapped notice and a
 * hard request gate. Turning the switch off stops every iTunes request; a
 * missing, unreadable or invalid record keeps the legacy default.
 *
 * Storage values: "1" enabled, "0" disabled.
 */

export const WRAPPED_META_ENABLED_STORAGE_KEY = "turkify:wrapped-meta-enabled:v1";
export const WRAPPED_META_NOTICE_STORAGE_KEY = "turkify:wrapped-meta-notice:v1";

/** Last write is kept as a session fallback when storage is blocked. */
let runtimeEnabled: boolean | null = null;

export function parseWrappedMetaEnabled(raw: string | null | undefined): boolean {
  if (raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  return true;
}

export function readWrappedMetaEnabled(): boolean {
  try {
    if (typeof window !== "undefined" && "localStorage" in window) {
      return parseWrappedMetaEnabled(window.localStorage.getItem(WRAPPED_META_ENABLED_STORAGE_KEY));
    }
  } catch {
    // Fall through to the session override.
  }
  return runtimeEnabled ?? true;
}

export function writeWrappedMetaEnabled(enabled: boolean): boolean {
  runtimeEnabled = enabled;
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(WRAPPED_META_ENABLED_STORAGE_KEY, enabled ? "1" : "0");
    return true;
  } catch {
    return false;
  }
}

export function readWrappedMetaNoticeSeen(): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return true;
    return window.localStorage.getItem(WRAPPED_META_NOTICE_STORAGE_KEY) === "1";
  } catch {
    // If the dismissal cannot be stored, do not show a notice that can never
    // be dismissed.
    return true;
  }
}

export function markWrappedMetaNoticeSeen(): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(WRAPPED_META_NOTICE_STORAGE_KEY, "1");
    return true;
  } catch {
    return false;
  }
}