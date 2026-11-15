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
const MAX_ID_LENGTH = 512;
const MAX_TEXT_LENGTH = 300;
const MAX_COVER_LENGTH = 2048;

function isVideoWatch(value: unknown): value is VideoWatch {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.length > 0 &&
    record.id.length <= MAX_ID_LENGTH &&
    typeof record.title === "string" &&
    record.title.length <= MAX_TEXT_LENGTH &&
    typeof record.artist === "string" &&
    record.artist.length <= MAX_TEXT_LENGTH &&
    typeof record.cover === "string" &&
    record.cover.length <= MAX_COVER_LENGTH &&
    typeof record.duration === "number" &&
    Number.isFinite(record.duration) &&
    record.duration >= 0 &&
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
    }
    // Newest first, whatever order storage handed back.
    out.sort((a, b) => b.at - a.at);
    return out.slice(0, MAX_VIDEO_HISTORY);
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
    // Clamp to the same limits isVideoWatch enforces, so a long title or cover
    // is trimmed rather than written and then dropped on the next read.
    const id = track.id?.trim().slice(0, MAX_ID_LENGTH);
    const title = track.title?.trim().slice(0, MAX_TEXT_LENGTH);
    if (!id || !title) return;
    const entry: VideoWatch = {
      id,
      title,
      artist: track.artist?.trim().slice(0, MAX_TEXT_LENGTH) ?? "",
      cover: (track.cover ?? "").slice(0, MAX_COVER_LENGTH),
      duration: typeof track.duration === "number" && Number.isFinite(track.duration) ? track.duration : 0,
      at: Date.now(),
    };
    const rest = loadVideoHistory().filter((item) => item.id !== id);
    window.localStorage.setItem(VIDEO_HISTORY_KEY, JSON.stringify([entry, ...rest].slice(0, MAX_VIDEO_HISTORY)));
  } catch {
    // Quota full / access blocked: the watch history is a nicety, skip.
  }
}
