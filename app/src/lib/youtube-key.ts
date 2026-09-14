import { BUNDLED_KEYS } from "./bundled-keys";
import type { YoutubeKey } from "./types";

export const YOUTUBE_KEY_STORAGE_KEY = "turkify:youtube-key:v1";

/** Google API keys look like "AIza" + 35 characters. */
const API_KEY_RE = /^AIza[0-9A-Za-z_-]{35}$/;

/** Shape + format check; catches a bad paste before it gets stored. */
export function isValidYoutubeKey(input: unknown): input is YoutubeKey {
  if (typeof input !== "object" || input === null) return false;
  const v = input as Record<string, unknown>;
  if (typeof v.apiKey !== "string") return false;
  return API_KEY_RE.test(v.apiKey.trim());
}

export function isValidYoutubeApiKey(value: string): boolean {
  return API_KEY_RE.test(value.trim());
}

/** Set once the user removes the bundled key; it stays removed after restart. */
const BUNDLED_REMOVED_KEY = "turkify:youtube-key:bundled-removed";

function bundledRemoved(): boolean {
  try {
    return window.localStorage.getItem(BUNDLED_REMOVED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Key baked into a "with API" Android build; stands in when the user typed none. */
function bundledYoutubeKey(): YoutubeKey | null {
  const bundled = BUNDLED_KEYS?.youtube;
  if (!bundled || (typeof window !== "undefined" && bundledRemoved())) return null;
  const apiKey = typeof bundled.apiKey === "string" ? bundled.apiKey.trim() : "";
  if (!apiKey) return null;
  return { apiKey };
}

export function loadYoutubeKey(): YoutubeKey | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return bundledYoutubeKey();
    const raw = window.localStorage.getItem(YOUTUBE_KEY_STORAGE_KEY);
    if (!raw) return bundledYoutubeKey();
    const parsed: unknown = JSON.parse(raw);
    if (!isValidYoutubeKey(parsed)) return bundledYoutubeKey();
    return { apiKey: parsed.apiKey.trim() };
  } catch {
    // A broken record must not crash the app; ignore.
    return bundledYoutubeKey();
  }
}

export function saveYoutubeKey(key: YoutubeKey): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    if (!isValidYoutubeKey(key)) return false;
    window.localStorage.setItem(
      YOUTUBE_KEY_STORAGE_KEY,
      JSON.stringify({ apiKey: key.apiKey.trim() }),
    );
    return true;
  } catch {
    // Quota full / access blocked: ignore silently.
    return false;
  }
}

export function clearYoutubeKey(): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.removeItem(YOUTUBE_KEY_STORAGE_KEY);
    if (BUNDLED_KEYS?.youtube) window.localStorage.setItem(BUNDLED_REMOVED_KEY, "1");
    return true;
  } catch {
    // Access blocked: ignore silently.
    return false;
  }
}
