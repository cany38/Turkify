import type { ExternalTrack } from "./types";

/**
 * The videos the user actually watched, newest first. Kept apart from the
 * listening history: that one is keyed by id and holds no titles, so it can
 * order songs but cannot seed a video search. Discover's video side runs on
 * this list.
 */
export interface VideoWatch {
  id: string;
  title: string;
  artist: string;
  cover: string;
  duration: number;
  /** When it was watched, for newest-first ordering. */
  at: number;
}

export const VIDEO_HISTORY_KEY = "turkify:video-history:v1";
const MAX_VIDEO_HISTORY = 60;

function isVideoWatch(value: unknown): value is VideoWatch {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof record.title === "string" &&
    typeof record.artist === "string" &&
    typeof record.at === "number" &&
    Number.isFinite(record.at)
  );
}

export function loadVideoHistory(): VideoWatch[] {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return [];
    const raw = window.localStorage.getItem(VIDEO_HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: VideoWatch[] = [];
    for (const entry of parsed) {
      if (!isVideoWatch(entry) || seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push(entry);
      if (out.length >= MAX_VIDEO_HISTORY) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** The shape a played track must have to be remembered as a watch. */
export interface WatchableTrack {
  id: string;
  title: string;
  artist: string;
  cover?: string;
  duration?: number;
}

/** Records a watch, moving an already-known video back to the top. */
export function recordVideoWatch(track: WatchableTrack): void {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return;
    const id = track.id?.trim();
    const title = track.title?.trim();
    if (!id || !title) return;
    const entry: VideoWatch = {
      id,
      title,
      artist: track.artist?.trim() ?? "",
      cover: track.cover ?? "",
      duration: typeof track.duration === "number" && Number.isFinite(track.duration) ? track.duration : 0,
      at: Date.now(),
    };
    const rest = loadVideoHistory().filter((item) => item.id !== id);
    window.localStorage.setItem(VIDEO_HISTORY_KEY, JSON.stringify([entry, ...rest].slice(0, MAX_VIDEO_HISTORY)));
  } catch {
    // Quota full / access blocked: the watch history is a nicety, skip.
  }
}

/** Videos from an external record, for callers that only have the search hit. */
export function videoWatchFromExternal(track: ExternalTrack): WatchableTrack {
  return { id: track.id, title: track.title, artist: track.artist, cover: track.cover, duration: track.duration };
}
