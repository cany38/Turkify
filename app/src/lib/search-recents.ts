import { ensureWellFormed } from "./spotify-similar";
import type { ExternalTrack } from "./types";

const SEARCH_RECENTS_KEY = "turkify:search-recents:v1";
const MAX_SEARCH_RECENTS = 10;

const MAX_RECENT_ID_LENGTH = 200;
const MAX_RECENT_TEXT_LENGTH = 300;
const MAX_RECENT_URL_LENGTH = 2000;

/** Caps a string by code points, so a surrogate pair is never split. */
function capCodePoints(value: string, max: number): string {
  return value.length <= max ? value : Array.from(value).slice(0, max).join("");
}

/** A well-formed, length-capped string; undefined when the field is not one. */
function cleanRecentString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return capCodePoints(ensureWellFormed(value), max).trim();
}

/**
 * Rebuilds a recents entry from known fields only. Unknown keys are dropped
 * and every string is made well-formed and length-capped, so a poisoned
 * record cannot reach `encodeURIComponent` (URIError) or bloat storage.
 */
function sanitizeSearchRecent(value: unknown): ExternalTrack | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (record.source !== "spotify" && record.source !== "youtube" && record.source !== "instagram") return undefined;
  const id = cleanRecentString(record.id, MAX_RECENT_ID_LENGTH);
  const title = cleanRecentString(record.title, MAX_RECENT_TEXT_LENGTH);
  const artist = cleanRecentString(record.artist, MAX_RECENT_TEXT_LENGTH);
  const cover = cleanRecentString(record.cover, MAX_RECENT_URL_LENGTH);
  if (!id || !title || artist === undefined || cover === undefined) return undefined;
  const album = cleanRecentString(record.album, MAX_RECENT_TEXT_LENGTH) ?? "";
  const rawDuration = record.duration;
  const duration =
    typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.round(rawDuration)
      : 0;
  const base = {
    id,
    title,
    artist,
    album,
    duration,
    cover,
    ...(record.podcast === true ? { podcast: true as const } : {}),
  };
  const externalUrl = cleanRecentString(record.externalUrl, MAX_RECENT_URL_LENGTH) ?? "";
  if (record.source === "instagram") {
    const shortcode = cleanRecentString(record.shortcode, MAX_RECENT_ID_LENGTH) ?? "";
    if (!/^[A-Za-z0-9_-]{5,64}$/.test(shortcode)) return undefined;
    return {
      ...base,
      source: "instagram",
      shortcode,
      // Older entries stored no URL; the shortcode still names the post.
      externalUrl: externalUrl || `https://www.instagram.com/p/${shortcode}/`,
    };
  }
  if (record.source === "spotify") {
    const previewUrl =
      typeof record.previewUrl === "string"
        ? capCodePoints(ensureWellFormed(record.previewUrl), MAX_RECENT_URL_LENGTH)
        : null;
    return { ...base, source: "spotify", externalUrl, previewUrl };
  }
  const storedVideoId = cleanRecentString(record.videoId, MAX_RECENT_ID_LENGTH) ?? "";
  // Older recents stored only the `youtube-<id>` record id. Repair those
  // entries on read so playback and Search Radio both keep the exact video.
  const idVideoId = /^youtube-([A-Za-z0-9_-]{6,20})$/.exec(id)?.[1] ?? "";
  const videoId = storedVideoId || idVideoId;
  return {
    ...base,
    source: "youtube",
    videoId,
    externalUrl: externalUrl || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : ""),
  };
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
      const recent = sanitizeSearchRecent(entry);
      if (!recent) continue;
      if (seen.has(recent.id)) continue;
      seen.add(recent.id);
      recents.push(recent);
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
    const cleaned = sanitizeSearchRecent(track);
    if (!cleaned) return;
    const rest = readSearchRecents().filter((item) => item.id !== cleaned.id);
    window.localStorage.setItem(
      SEARCH_RECENTS_KEY,
      JSON.stringify([cleaned, ...rest].slice(0, MAX_SEARCH_RECENTS)),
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
