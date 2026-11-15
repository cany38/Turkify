export interface ListeningEntry { count: number; lastPlayed: number }
export type ListeningHistory = Record<string, ListeningEntry>;
export const HISTORY_KEY = "turkify:listening-history:v1";

// Long enough for a `disk-<file name>` id (Windows file names reach 255
// characters); the client mints those with no length check of its own, so a
// lower cap silently dropped long-named files from the history.
const MAX_ID_LENGTH = 512;

/** Prefixed so playlist listens never collide with track ids. */
export const PLAYLIST_HISTORY_PREFIX = "playlist:";

export function playlistHistoryKey(playlistId: string): string {
  return `${PLAYLIST_HISTORY_PREFIX}${playlistId}`;
}

export function playlistIdFromHistoryKey(key: string): string | null {
  if (!key.startsWith(PLAYLIST_HISTORY_PREFIX)) return null;
  const id = key.slice(PLAYLIST_HISTORY_PREFIX.length);
  return id ? id : null;
}

/**
 * Starting a song writes a `count: 0` record right away (`lastPlayed` feeds
 * smart shuffle). Most Listened must not read those: a song opened and
 * skipped is not a listen. Only a 30s listen counts.
 */
function isListened(record: ListeningEntry | undefined): record is ListeningEntry {
  return record !== undefined && record.count > 0;
}

export function rankListenedTracks<T extends { id: string }>(tracks: T[], history: ListeningHistory): T[] {
  return tracks.filter((track) => isListened(history[track.id]))
    .sort((a, b) => history[b.id].count - history[a.id].count || history[b.id].lastPlayed - history[a.id].lastPlayed)
    .slice(0, 4);
}

export type FeaturedItem<T, P> =
  | { kind: "track"; track: T }
  | { kind: "playlist"; playlist: P };

/**
 * Most-listened mixes tracks and playlists on one scale (count first, then
 * last played). A heavy playlist jumps ahead, unless a song outlistens it.
 */
export function rankFeaturedItems<T extends { id: string }, P extends { id: string }>(
  tracks: T[],
  playlists: P[],
  history: ListeningHistory,
  limit = 4,
): FeaturedItem<T, P>[] {
  const candidates: { entry: FeaturedItem<T, P>; count: number; lastPlayed: number }[] = [];
  const seen = new Set<string>();
  for (const track of tracks) {
    const record = history[track.id];
    // The same id can reach here twice (catalog + disk row); the first wins,
    // so no song is listed twice and React never sees a duplicate key.
    if (!isListened(record) || seen.has(track.id)) continue;
    seen.add(track.id);
    candidates.push({ entry: { kind: "track", track } as FeaturedItem<T, P>, count: record.count, lastPlayed: record.lastPlayed });
  }
  for (const playlist of playlists) {
    const key = playlistHistoryKey(playlist.id);
    const record = history[key];
    if (!isListened(record) || seen.has(key)) continue;
    seen.add(key);
    candidates.push({ entry: { kind: "playlist", playlist } as FeaturedItem<T, P>, count: record.count, lastPlayed: record.lastPlayed });
  }
  return candidates
    .sort((a, b) => b.count - a.count || b.lastPlayed - a.lastPlayed)
    .slice(0, limit)
    .map((candidate) => candidate.entry);
}

/**
 * Carries listening counts across an id rename (`disk-<file>` ->
 * `download-<id>`), so a renamed song keeps its place in Most Listened
 * instead of quietly dropping out. Records meeting under the new id add up.
 * Null when nothing moved.
 */
export function remapListeningHistoryKeys(
  history: ListeningHistory,
  mapping: Record<string, string>,
): ListeningHistory | null {
  const next: ListeningHistory = { ...history };
  let moved = false;
  for (const [from, to] of Object.entries(mapping)) {
    if (from === to || !Object.hasOwn(next, from)) continue;
    const previous = next[from];
    const current = next[to];
    next[to] = current
      ? { count: current.count + previous.count, lastPlayed: Math.max(current.lastPlayed, previous.lastPlayed) }
      : previous;
    delete next[from];
    moved = true;
  }
  return moved ? next : null;
}

export function loadListeningHistory(): ListeningHistory {
  try {
    const value = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([key, entry]) => {
      const item = entry as ListeningEntry | null;
      return key.length <= MAX_ID_LENGTH && item && Number.isInteger(item.count) && item.count >= 0 && Number.isFinite(item.lastPlayed);
    })) as ListeningHistory;
  } catch { return {}; }
}
