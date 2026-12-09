/**
 * The desktop updater contract, shared by the card, the notice and the tests.
 *
 * The interface talks to the local HTTP API over the same origin as the app,
 * never Tauri IPC, so the same code runs in the browser test server:
 *
 *   GET  /api/update/status  -> UpdateStatus JSON
 *   POST /api/update/install -> NDJSON progress events (or a JSON result)
 *
 * Nothing here performs a request; `update-store` owns that. Keeping the
 * parsing pure is what makes every card state testable without a release
 * server, a signing key or a real installer.
 */

export const UPDATE_STATUS_PATH = "/api/update/status";
export const UPDATE_INSTALL_PATH = "/api/update/install";

/** Public download page used when this platform cannot install in-app. */
export const RELEASES_URL = "https://github.com/cany38/Turkify/releases/latest";

/** The one automatic check runs this long after the window comes up. */
export const UPDATE_START_DELAY_MS = 2_000;

/** `window.__TURKIFY_APP__` is injected by desktop/src/main.rs before React. */
export interface DesktopMarker {
  shell: "tauri";
  version: string | null;
  mode: string | null;
}

export interface UpdateStatus {
  current: string;
  available: boolean;
  version: string | null;
  notes: string | null;
  /** Localized release notes keyed by locale, with `notes` as the fallback. */
  notesI18n: Record<string, string> | null;
  /** Release date as the server reports it; shown as-is when parseable. */
  date: string | null;
  /** False on a platform with no installable artifact (macOS, Linux deb). */
  supported: boolean;
}

export type InstallPhase = "download" | "install" | "done" | "error";

export interface InstallEvent {
  phase: InstallPhase;
  percent: number | null;
  downloaded: number | null;
  total: number | null;
  error: string | null;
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

function count(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function percent(value: unknown, downloaded: number | null, total: number | null): number | null {
  let raw: number | null = null;
  if (typeof value === "number" && Number.isFinite(value)) {
    raw = value;
  } else if (downloaded !== null && total !== null && total > 0) {
    raw = (downloaded / total) * 100;
  }
  if (raw === null) return null;
  return Math.min(100, Math.max(0, Math.round(raw)));
}

/**
 * Reads the desktop marker. A plain browser - including the iPhone PWA - has
 * no marker, so it never becomes an update host and never calls the API.
 */
export function readDesktopMarker(
  scope: unknown = typeof window === "undefined" ? null : window,
): DesktopMarker | null {
  if (!isRecord(scope)) return null;
  const marker = scope.__TURKIFY_APP__;
  if (isRecord(marker) && marker.shell === "tauri") {
    return { shell: "tauri", version: text(marker.version), mode: text(marker.mode) };
  }
  // The Android WebView is a native update host too; Capacitor identifies it.
  const capacitor = scope.Capacitor;
  if (isRecord(capacitor) && typeof capacitor.getPlatform === "function" && capacitor.getPlatform() === "android") {
    return { shell: "tauri", version: null, mode: "android" };
  }
  return null;
}

/** A malformed payload is rejected whole; a half-filled card must not render. */
export function parseUpdateStatus(value: unknown): UpdateStatus | null {
  if (!isRecord(value)) return null;
  const current = text(value.current);
  if (current === null) return null;
  if (typeof value.available !== "boolean" || typeof value.supported !== "boolean") return null;
  const version = text(value.version);
  if (value.available && version === null) return null;
  return {
    current,
    available: value.available,
    version,
    notes: text(value.notes),
    notesI18n: localizedNotes(value.notes_i18n),
    date: text(value.date),
    supported: value.supported,
  };
}

export function parseInstallEvent(value: unknown): InstallEvent | null {
  if (!isRecord(value) || typeof value.phase !== "string") return null;
  const phase = value.phase;
  if (phase !== "download" && phase !== "install" && phase !== "done" && phase !== "error") {
    return null;
  }
  if (phase === "error") {
    const message = text(value.error);
    // An error event without its reason would paint an empty alert.
    if (message === null) return null;
    return { phase, percent: null, downloaded: null, total: null, error: message };
  }
  const downloaded = count(value.downloaded);
  const total = count(value.total);
  return {
    phase,
    percent: phase === "done" ? 100 : percent(value.percent, downloaded, total),
    downloaded,
    total,
    error: null,
  };
}

export function parseInstallLine(line: string): InstallEvent | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  try {
    return parseInstallEvent(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

export function parseInstallStream(body: string): InstallEvent[] {
  return body
    .split(/\r?\n/)
    .map(parseInstallLine)
    .filter((event): event is InstallEvent => event !== null);
}

/**
 * 15 s in a shipped build. The test build can shrink it with a query flag so
 * the startup notice is testable without freezing the whole page clock.
 */
export function updateCheckDelayMs(search: string, testBuild: boolean): number {
  if (testBuild && new URLSearchParams(search).get("update-check-now") === "1") return 0;
  return UPDATE_START_DELAY_MS;
}

/**
 * The server's own error text wins. HTML/empty bodies fall back to the status,
 * which is still a real detail rather than a hidden "something went wrong".
 */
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
