/**
 * The iOS update contract.
 *
 * The native package serves the same shape as the desktop/Android updater:
 *
 *   GET  /api/update/status -> UpdateStatus JSON
 *   POST /api/update/open   -> opens the official release page
 *
 * iOS cannot install an IPA from inside the app. `supported` is therefore
 * false: the UI only reports the new build and sends the user to the official
 * release page, where SideStore/AltStore or a signed IPA completes the install.
 */

export const UPDATE_STATUS_PATH = "/api/update/status";
export const UPDATE_OPEN_PATH = "/api/update/open";

/** The release asset the native side reads. Published with each iOS release. */
export const IOS_MANIFEST_URL =
  "https://github.com/cany38/Turkify/releases/latest/download/ios.json";

/** Public download page used because an IPA cannot be installed in-app. */
export const RELEASES_URL = "https://github.com/cany38/Turkify/releases/latest";

/** The one automatic check runs this long after the app comes up. */
export const UPDATE_START_DELAY_MS = 2_000;

export interface UpdateStatus {
  current: string;
  /** CFBundleVersion of the running app; null when the host did not report it. */
  currentVersionCode: number | null;
  available: boolean;
  version: string | null;
  /** CFBundleVersion advertised by ios.json. */
  versionCode: number | null;
  notes: string | null;
  /** Localized release notes keyed by locale, with `notes` as the fallback. */
  notesI18n: Record<string, string> | null;
  date: string | null;
  /** Official release page validated by the native side. */
  url: string | null;
  /** False on iOS: the app cannot install an IPA itself. */
  supported: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function localizedNotes(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value)
    .map(([locale, note]) => [locale, text(note)] as const)
    .filter((entry): entry is readonly [string, string] => entry[1] !== null);
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Build-number comparison, the same monotonic key Android's versionCode uses.
 * Version names are display text; a build is newer only when its number is
 * greater than the installed CFBundleVersion.
 */
export function isNewerBuild(remote: unknown, current: unknown): boolean {
  const next = positiveInt(remote);
  const installed = positiveInt(current);
  return next !== null && installed !== null && next > installed;
}

/**
 * Only the native iOS shell is an update host. A plain browser, including the
 * iPhone PWA, has no Capacitor iOS platform and never calls the update route.
 */
export function readIosUpdateHost(
  scope: unknown = typeof window === "undefined" ? null : window,
): boolean {
  if (!isRecord(scope)) return false;
  const capacitor = scope.Capacitor;
  if (!isRecord(capacitor) || typeof capacitor.getPlatform !== "function") return false;
  try {
    return capacitor.getPlatform() === "ios";
  } catch {
    return false;
  }
}

/** A malformed payload is rejected whole; a half-filled card must not render. */
export function parseUpdateStatus(value: unknown): UpdateStatus | null {
  if (!isRecord(value)) return null;
  const current = text(value.current);
  if (current === null) return null;
  if (typeof value.available !== "boolean" || typeof value.supported !== "boolean") return null;

  const version = text(value.version);
  if (value.available && version === null) return null;

  const currentVersionCode = value.currentVersionCode === undefined
    ? null
    : positiveInt(value.currentVersionCode);
  if (value.currentVersionCode !== undefined && currentVersionCode === null) return null;

  const versionCode = value.versionCode === undefined ? null : positiveInt(value.versionCode);
  if (value.versionCode !== undefined && versionCode === null) return null;

  const url = value.url === undefined ? null : text(value.url);
  if (value.url !== undefined && url === null) return null;
  if (url !== null && !url.startsWith("https://github.com/cany38/Turkify/releases/")) return null;

  return {
    current,
    currentVersionCode,
    available: value.available,
    version,
    versionCode,
    notes: text(value.notes),
    notesI18n: localizedNotes(value.notes_i18n),
    date: text(value.date),
    url,
    supported: value.supported,
  };
}

/** 15 s in a shipped build; the test build can request an immediate check. */
export function updateCheckDelayMs(search: string, testBuild: boolean): number {
  if (testBuild && new URLSearchParams(search).get("update-check-now") === "1") return 0;
  return UPDATE_START_DELAY_MS;
}

/** The server's own error text wins over a generic fallback. */
export function updateErrorDetail(body: string, status: number): string {
  const trimmed = body.trim();
  if (trimmed.length > 0) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const message = text(parsed.error);
        if (message !== null) return message;
      }
    } catch {
      // Not JSON; the text below is still the server's answer.
    }
    if (!trimmed.startsWith("<")) return trimmed.slice(0, 300);
  }
  return `HTTP ${status}`;
}

export function formatUpdateDate(value: string | null, locale: string): string | null {
  if (value === null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
}