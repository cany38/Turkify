import type { ExternalTrack, LibraryState, Playlist } from "./types";
import { cleanExternalTracks } from "./library-identity";
import { getAllTracksFromDB } from "./audio-db";
import { sanitizePlaylistName } from "./playlist-name";

export const LIBRARY_STORAGE_KEY = "turkify:library:v1";
export const LIBRARY_STORAGE_VERSION = 1;
/** Cross-tab signal that the whole local profile was deleted. */
export const LIBRARY_RESET_KEY = "turkify:data-delete:v1";
export const LIBRARY_RESET_CHANNEL = "turkify-data-delete";
/** Marks that old `local-...` ids were moved to their `disk-...` counterparts. */
export const DISK_ID_MIGRATION_KEY = "turkify:disk-id-migration:v1";

interface StoredLibrary {
  version: number;
  likedIds: string[];
  playlists: Playlist[];
  removedTrackIds: string[];
  externalTracks: ExternalTrack[];
  clearedAt?: number;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isPlaylist(value: unknown): value is Playlist {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    Array.isArray(v.trackIds) &&
    (v.trackIds as unknown[]).every((t) => typeof t === "string")
  );
}

/** Temporary `blob:` URL ids are never persisted; local tracks live in IndexedDB so their ids are permanent. */
export function isPersistableTrackId(id: string): boolean {
  return !id.startsWith("blob:");
}

function sanitize(input: LibraryState): StoredLibrary {
  const likedIds = input.likedIds.filter(
    (id) => typeof id === "string" && isPersistableTrackId(id),
  );
  const playlists = input.playlists
    .filter((p) => isPlaylist(p))
    .map((p) => ({
      ...p,
      createdAt: typeof p.createdAt === "number" && Number.isFinite(p.createdAt) ? p.createdAt : 0,
      name: sanitizePlaylistName(p.name),
      trackIds: p.trackIds.filter(
        (id) => typeof id === "string" && isPersistableTrackId(id),
      ),
    }));
  const removedTrackIds = input.removedTrackIds.filter(
    (id) => typeof id === "string" && isPersistableTrackId(id),
  );
  // External copies are not id-based; the whole record is cleaned and moved.
  const externalTracks = cleanExternalTracks(input.externalTracks, new Set(likedIds));
  const clearedAt =
    typeof input.clearedAt === "number" && Number.isFinite(input.clearedAt) && input.clearedAt > 0
      ? Math.floor(input.clearedAt)
      : undefined;
  return {
    version: LIBRARY_STORAGE_VERSION,
    likedIds,
    playlists,
    removedTrackIds,
    externalTracks,
    ...(clearedAt !== undefined ? { clearedAt } : {}),
  };
}

export function loadLibrary(): LibraryState | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return null;
    const raw = window.localStorage.getItem(LIBRARY_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== LIBRARY_STORAGE_VERSION) return null;
    const likedIds = isStringArray(obj.likedIds) ? obj.likedIds : [];
    const playlists = Array.isArray(obj.playlists)
      ? (obj.playlists as unknown[]).filter(isPlaylist)
      : [];
    const removedTrackIds = isStringArray(obj.removedTrackIds)
      ? obj.removedTrackIds
      : [];
    const cleaned = sanitize({ likedIds, playlists, removedTrackIds, externalTracks: cleanExternalTracks(obj.externalTracks, new Set(likedIds)), clearedAt: typeof obj.clearedAt === "number" ? obj.clearedAt : undefined });
    return {
      likedIds: cleaned.likedIds,
      playlists: cleaned.playlists,
      removedTrackIds: cleaned.removedTrackIds,
      externalTracks: cleaned.externalTracks,
      ...(cleaned.clearedAt !== undefined ? { clearedAt: cleaned.clearedAt } : {}),
    };
  } catch {
    // A broken record must not crash the app; ignore.
    return null;
  }
}

export function saveLibrary(state: LibraryState): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    const payload = sanitize(state);
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    // Quota full / access blocked: ignore silently.
    return false;
  }
}

/**
 * One-time move: converts old IndexedDB ids into disk names.
 *
 * Track identity changed from `local-<time>-<random>` to `disk-<filename>`.
 * Likes and lists still carried the old ids, so without a mapping the
 * user's likes and lists would have emptied. The mapping comes from the
 * `fileName` field of the old records sitting in IndexedDB.
 *
 * `useLibrary` awaits this BEFORE the `loadLibrary()` call; order matters.
 */
export async function migrateLocalIdsToDisk(): Promise<void> {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return;
    if (window.localStorage.getItem(DISK_ID_MIGRATION_KEY)) return;

    const stored = await getAllTracksFromDB();
    const mapping = new Map<string, string>();
    for (const item of stored) {
      const fileName = item.fileName?.trim();
      if (fileName) mapping.set(item.id, `disk-${fileName}`);
    }

    if (mapping.size > 0) {
      const current = loadLibrary();
      if (current) {
        const remap = (id: string) => mapping.get(id) ?? id;
        const unique = (ids: string[]) => Array.from(new Set(ids.map(remap)));
        const saved = saveLibrary({
          likedIds: unique(current.likedIds),
          playlists: current.playlists.map((p) => ({
            ...p,
            trackIds: unique(p.trackIds),
          })),
          removedTrackIds: unique(current.removedTrackIds),
          externalTracks: current.externalTracks,
        });
        // Quota full or storage blocked: the old ids are still in place, so
        // the flag must not be set or the move is never retried.
        if (!saved) return;
      }
    }

    window.localStorage.setItem(DISK_ID_MIGRATION_KEY, "1");
  } catch (err) {
    // On a failed move keep existing data intact; no flag is set, retry later.
    console.error("Disk id tasimasi basarisiz", err);
  }
}
