import type { ExternalTrack } from "./types";

const SEARCH_RECENTS_KEY = "turkify:search-recents:v1";
const MAX_SEARCH_RECENTS = 10;

/**
 * Loose validation: enough fields for the recents row to render and replay.
 * The stored object is the raw search hit, so unknown extra fields ride along.
 */
function isSearchRecent(value: unknown): value is ExternalTrack {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.source !== "spotify" && record.source !== "youtube") return false;
  return (
    typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof record.title === "string" &&
    record.title.length > 0 &&
    typeof record.artist === "string" &&
    typeof record.cover === "string"
  );
}

export function readSearchRecents(): ExternalTrack[] {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return [];
    const raw = window.localStorage.getItem(SEARCH_RECENTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const recents: ExternalTrack[] = [];
    for (const entry of parsed) {
      if (!isSearchRecent(entry)) continue;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      recents.push(entry);
      if (recents.length >= MAX_SEARCH_RECENTS) break;
    }
    return recents;
  } catch {
    return [];
  }
}

/** Newest first, deduped by id; storage failures are silently cosmetic. */
export function pushSearchRecent(track: ExternalTrack): void {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return;
    const rest = readSearchRecents().filter((item) => item.id !== track.id);
    window.localStorage.setItem(
      SEARCH_RECENTS_KEY,
      JSON.stringify([track, ...rest].slice(0, MAX_SEARCH_RECENTS)),
    );
  } catch {
    // Quota full / access blocked: the recents list is cosmetic, skip.
  }
}

/** Removes a track from search recents by its id. */
export function removeSearchRecent(trackId: string): ExternalTrack[] {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return [];
    const rest = readSearchRecents().filter((item) => item.id !== trackId);
    window.localStorage.setItem(SEARCH_RECENTS_KEY, JSON.stringify(rest));
    return rest;
  } catch {
    return [];
  }
}

export function clearSearchRecents(): void {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return;
    window.localStorage.removeItem(SEARCH_RECENTS_KEY);
  } catch {
    // Quota full / access blocked: silently skip.
  }
}

