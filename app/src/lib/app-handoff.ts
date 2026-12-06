export const HANDOFF_MARKER_KEY = "turkify:app-handoff-imported:v1";

const MIN_EXPORT_INTERVAL_MS = 60_000;
let lastSentAt = 0;
let exportedOnPageOpen = false;

export function collectTurkifyEntries(storage: Storage): Record<string, string> {
  const entries: Record<string, string> = {};
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key || !key.startsWith("turkify") || key === HANDOFF_MARKER_KEY) continue;
    const value = storage.getItem(key);
    if (value !== null) entries[key] = value;
  }
  return entries;
}

export function parseHandoffEntries(value: unknown): Record<string, string> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) return null;

  const source = value as Record<string, unknown>;
  const keys = Object.keys(source);
  if (keys.length > 1000) return null;

  const entries: Record<string, string> = {};
  for (const key of keys) {
    const item = source[key];
    if (!key.startsWith("turkify") || key.length > 200 || typeof item !== "string") return null;
    entries[key] = item;
  }
  return entries;
}

function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!bare) return false;
  if (bare === "localhost" || bare === "::1" || bare === "0:0:0:0:0:0:0:1") return true;
  if (bare.endsWith(".localhost")) return true;
  return /^127\.(\d{1,3}\.){2}\d{1,3}$/.test(bare);
}

function hasExplicitPort(host: string): boolean {
  if (host.startsWith("[")) return /^\[[^\]]+\]:\d+$/.test(host);
  return /:\d+$/.test(host);
}

/**
 * Whether a browser Origin belongs to the local app that served the request.
 *
 * The old check built exactly two strings, so it rejected valid local forms
 * such as `http://[::1]:<port>` and `https://localhost:<port>`. Compare the
 * effective origin (scheme-independent host + port) and accept loopback
 * aliases, which is what the launcher and the access-mode gate already do.
 */
export function isAllowedHandoffOrigin(
  origin: string,
  hostHeader: string | null | undefined,
  fallbackPort?: string | null,
): boolean {
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
  const host = (hostHeader ?? "").split(",")[0].trim();
  if (!host) return false;
  const fallback = (fallbackPort ?? "").trim();
  const hostWithPort = fallback && !hasExplicitPort(host) ? `${host}:${fallback}` : host;
  let hostUrl: URL;
  try {
    hostUrl = new URL(`${originUrl.protocol}//${hostWithPort}`);
  } catch {
    return false;
  }
  const portOf = (url: URL) => url.port || (url.protocol === "https:" ? "443" : "80");
  if (portOf(originUrl) !== portOf(hostUrl)) return false;
  const originHost = originUrl.hostname.toLowerCase();
  const requestHost = hostUrl.hostname.toLowerCase();
  if (originHost === requestHost) return true;
  return isLoopbackHostname(originHost) && isLoopbackHostname(requestHost);
}

export function startAppHandoffExport(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => undefined;
  if ((window as Window & { __TURKIFY_APP__?: unknown }).__TURKIFY_APP__) return () => undefined;

  const send = () => {
    lastSentAt = Date.now();
    try {
      void fetch("/api/app-handoff", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entries: collectTurkifyEntries(window.localStorage) }),
      }).catch(() => undefined);
    } catch {
      // Storage and fetch can both be unavailable; exporting must never break the app.
    }
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden" && Date.now() - lastSentAt >= MIN_EXPORT_INTERVAL_MS) {
      send();
    }
  };

  if (!exportedOnPageOpen) {
    exportedOnPageOpen = true;
    send();
  }
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => document.removeEventListener("visibilitychange", onVisibilityChange);
}
