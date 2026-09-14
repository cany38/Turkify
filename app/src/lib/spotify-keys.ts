import { BUNDLED_KEYS } from "./bundled-keys";
import type { SpotifyKeys } from "./types";

export const SPOTIFY_KEYS_STORAGE_KEY = "turkify:spotify-keys:v1";

const CLIENT_ID_RE = /^[0-9a-f]{32}$/i;

/** Shape + format check; catches a bad paste before it gets stored. */
export function isValidSpotifyKeys(input: unknown): input is SpotifyKeys {
  if (typeof input !== "object" || input === null) return false;
  const v = input as Record<string, unknown>;
  if (typeof v.clientId !== "string" || typeof v.clientSecret !== "string") return false;
  const id = v.clientId.trim();
  const secret = v.clientSecret.trim();
  return CLIENT_ID_RE.test(id) && secret.length >= 16;
}

/** Set once the user removes the bundled keys; they stay removed after restart. */
const BUNDLED_REMOVED_KEY = "turkify:spotify-keys:bundled-removed";

function bundledRemoved(): boolean {
  try {
    return window.localStorage.getItem(BUNDLED_REMOVED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Keys baked into a "with API" Android build; stand in when the user typed none. */
function bundledSpotifyKeys(): SpotifyKeys | null {
  const bundled = BUNDLED_KEYS?.spotify;
  if (!bundled || (typeof window !== "undefined" && bundledRemoved())) return null;
  const clientId = typeof bundled.clientId === "string" ? bundled.clientId.trim() : "";
  const clientSecret = typeof bundled.clientSecret === "string" ? bundled.clientSecret.trim() : "";
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function loadSpotifyKeys(): SpotifyKeys | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return bundledSpotifyKeys();
    const raw = window.localStorage.getItem(SPOTIFY_KEYS_STORAGE_KEY);
    if (!raw) return bundledSpotifyKeys();
    const parsed: unknown = JSON.parse(raw);
    if (!isValidSpotifyKeys(parsed)) return bundledSpotifyKeys();
    return { clientId: parsed.clientId.trim(), clientSecret: parsed.clientSecret.trim() };
  } catch {
    // A broken record must not crash the app; ignore.
    return bundledSpotifyKeys();
  }
}

export function saveSpotifyKeys(keys: SpotifyKeys): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    if (!isValidSpotifyKeys(keys)) return false;
    window.localStorage.setItem(
      SPOTIFY_KEYS_STORAGE_KEY,
      JSON.stringify({ clientId: keys.clientId.trim(), clientSecret: keys.clientSecret.trim() }),
    );
    return true;
  } catch {
    // Quota full / access blocked: ignore silently.
    return false;
  }
}

export function clearSpotifyKeys(): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.removeItem(SPOTIFY_KEYS_STORAGE_KEY);
    if (BUNDLED_KEYS?.spotify) window.localStorage.setItem(BUNDLED_REMOVED_KEY, "1");
    return true;
  } catch {
    // Access blocked: ignore silently.
    return false;
  }
}
