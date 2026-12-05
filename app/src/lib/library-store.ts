import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

import type { ImportedPlaylistTrack, LibraryState, Playlist } from "./types";
import { cleanExternalTracks } from "./library-identity";
import { sanitizePlaylistName } from "./playlist-name";
import { withFileLock } from "./file-lock";
import { MUSICS_DIR } from "./musics-dir";

/**
 * Library state (likes, lists, removals) lives on the server:
 * `Musics/.turkify-library.json`. Even if browser data is wiped, lists come
 * back when the project starts. The client `localStorage` is only a fast
 * boot and offline backup; this file is the source.
 *
 * Server side only: uses `fs`/`path`, must not enter the client bundle.
 */

export const LIBRARY_STORE_FILE = ".turkify-library.json";
const STORE_VERSION = 1;

// Safety limits for a single-user local app; overflows are trimmed silently
// (the record is salvaged instead of locking the client).
const MAX_LIKED_IDS = 5_000;
const MAX_REMOVED_IDS = 5_000;
const MAX_PLAYLISTS = 200;
const MAX_TRACK_IDS_PER_PLAYLIST = 2_000;
// Long enough for a `disk-<file name>` id (Windows file names reach 255
// characters); the client mints those with no length check of its own, so a
// lower cap silently dropped long-named files from the server record.
const MAX_ID_LENGTH = 512;
const MAX_EXTERNAL_TEXT_LENGTH = 200;
const MAX_EXTERNAL_COVER_LENGTH = 2_000;
const MAX_COVER_LENGTH = 2 * 1024 * 1024;


export { sanitizePlaylistName };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanIdList(value: unknown, cap: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    if (item.startsWith("blob:")) continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_ID_LENGTH) continue;
    out.push(trimmed);
    if (out.length >= cap) break;
  }
  return out;
}

function cleanPlaylist(value: unknown): Playlist | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || !value.id.trim() || value.id.length > MAX_ID_LENGTH) {
    return null;
  }
  // A name that sanitizes to nothing is not a reason to drop the list and
  // its tracks; fall back to the default name instead (the client does the
  // same).
  const name = sanitizePlaylistName(value.name);
  // A missing or odd timestamp is not a reason to throw the playlist away.
  const createdAt = typeof value.createdAt === "number" && Number.isFinite(value.createdAt) ? value.createdAt : 0;
  // A non-array track list means a broken record; counting it empty would lose data.
  if (!Array.isArray(value.trackIds)) return null;
  const cleaned: Playlist = {
    id: value.id.trim(),
    name,
    trackIds: cleanIdList(value.trackIds, Number.MAX_SAFE_INTEGER).slice(-MAX_TRACK_IDS_PER_PLAYLIST),
    createdAt,
  };
  if (Array.isArray(value.importedTracks)) {
    const importedTracks: ImportedPlaylistTrack[] = [];
    const seenIds = new Set<string>();
    for (const item of value.importedTracks) {
      if (!isRecord(item)) continue;
      if (typeof item.id !== "string" || typeof item.title !== "string") continue;
      // A repeated id scrambles the list on React key collision; the first wins.
      if (seenIds.has(item.id)) continue;
      // Old records have no source field; all were Spotify imports.
      const source = item.source === "youtube" ? "youtube" as const : "spotify" as const;
      const base = {
        id: item.id,
        title: item.title.slice(0, MAX_EXTERNAL_TEXT_LENGTH),
        artist: typeof item.artist === "string" ? item.artist.slice(0, MAX_EXTERNAL_TEXT_LENGTH) : "Bilinmeyen sanatçı",
        album: typeof item.album === "string" ? item.album.slice(0, MAX_EXTERNAL_TEXT_LENGTH) : "Spotify",
        duration: typeof item.duration === "number" && Number.isFinite(item.duration) ? item.duration : 0,
        cover: typeof item.cover === "string" ? item.cover.slice(0, MAX_EXTERNAL_COVER_LENGTH) : "/covers/demo-01.svg",
      };
      if (source === "youtube") {
        if (typeof item.youtubeId !== "string" || !item.youtubeId) continue;
        seenIds.add(item.id);
        importedTracks.push({
          ...base,
          source,
          youtubeId: item.youtubeId,
          youtubeUrl: typeof item.youtubeUrl === "string" ? item.youtubeUrl : `https://www.youtube.com/watch?v=${item.youtubeId}`,
          ...(typeof item.localTrackId === "string" ? { localTrackId: item.localTrackId } : {}),
          ...(item.podcast === true ? { podcast: true } : {}),
        });
      } else {
        if (typeof item.spotifyId !== "string" || !item.spotifyId) continue;
        seenIds.add(item.id);
        importedTracks.push({
          ...base,
          source,
          spotifyId: item.spotifyId,
          spotifyUrl: typeof item.spotifyUrl === "string" ? item.spotifyUrl : `https://open.spotify.com/track/${item.spotifyId}`,
          ...(typeof item.localTrackId === "string" ? { localTrackId: item.localTrackId } : {}),
        });
      }
    }
    // Imported tracks are appended too: past the cap the oldest go.
    if (importedTracks.length) cleaned.importedTracks = importedTracks.slice(-MAX_TRACK_IDS_PER_PLAYLIST);
  }
  if (typeof value.spotifyId === "string" && value.spotifyId.length <= MAX_ID_LENGTH) cleaned.spotifyId = value.spotifyId;
  if (typeof value.youtubeId === "string" && value.youtubeId.length <= MAX_ID_LENGTH) cleaned.youtubeId = value.youtubeId;
  if (typeof value.cover === "string" && value.cover.length > 0) {
    // Cover data URLs stay capped so the quota does not balloon.
    if (value.cover.length <= MAX_COVER_LENGTH) cleaned.cover = value.cover;
  }
  return cleaned;
}

/** An invalid record returns `null`; the caller rejects with 400 and never touches the file. */
export function sanitizeLibraryState(input: unknown): LibraryState | null {
  if (!isRecord(input)) return null;
  // A missing version counts as a fresh client record; when present it must be 1.
  if (input.version !== undefined && input.version !== STORE_VERSION) return null;
  // Top-level fields must be arrays; on a type mismatch counting them empty
  // would delete likes/lists, so the whole record is rejected (fail-closed).
  if (
    !Array.isArray(input.likedIds) ||
    !Array.isArray(input.playlists) ||
    !Array.isArray(input.removedTrackIds)
  ) {
    return null;
  }
  const playlists: Playlist[] = [];
  for (const item of input.playlists) {
    const cleaned = cleanPlaylist(item);
    if (cleaned) playlists.push(cleaned);
  }
  return {
    // Likes are appended, so past the cap the oldest go, never the newest.
    likedIds: cleanIdList(input.likedIds, Number.MAX_SAFE_INTEGER).slice(-MAX_LIKED_IDS),
    // Lists are appended too, so the same rule applies here.
    playlists: playlists.slice(-MAX_PLAYLISTS),
    // Removals are appended too (see removeLibraryTrack), so the same rule
    // applies: past the cap the oldest go, never the newest.
    removedTrackIds: cleanIdList(input.removedTrackIds, Number.MAX_SAFE_INTEGER).slice(
      -MAX_REMOVED_IDS,
    ),
    externalTracks: cleanExternalTracks(input.externalTracks),
  };
}

/** Missing or broken file gives `null`; not an error, just an empty library. */
export async function readLibraryFile(dir: string): Promise<LibraryState | null> {
  const target = path.join(dir, LIBRARY_STORE_FILE);
  const backup = `${target}.bak`;
  try {
    const raw = await fs.readFile(target, "utf8");
    const trimmed = raw.replace(/^\uFEFF/, "").trim();
    if (trimmed.length === 0) {
      throw new SyntaxError("0-byte library file");
    }
    return sanitizeLibraryState(JSON.parse(trimmed));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    if (err instanceof SyntaxError) {
      return withLibraryLock(async () => {
        try {
          const freshRaw = await fs.readFile(target, "utf8");
          const freshTrimmed = freshRaw.replace(/^\uFEFF/, "").trim();
          if (freshTrimmed.length > 0) {
            return sanitizeLibraryState(JSON.parse(freshTrimmed));
          }
        } catch (freshError) {
          if ((freshError as NodeJS.ErrnoException)?.code !== "ENOENT" && !(freshError instanceof SyntaxError)) {
            throw freshError;
          }
        }
        try {
          const bakRaw = await fs.readFile(backup, "utf8");
          const bakTrimmed = bakRaw.replace(/^\uFEFF/, "").trim();
          if (bakTrimmed.length > 0) {
            const state = sanitizeLibraryState(JSON.parse(bakTrimmed));
            if (state) {
              console.warn("Bozuk kutuphane dosyasi (.bak dosyasindan kurtarildi).");
              await fs.writeFile(target, bakRaw, "utf8").catch(() => undefined);
              return state;
            }
          }
        } catch {
          // backup missing or corrupt
        }
        return null;
      }, dir);
    }
    return null;
  }
}

/**
 * The stored state and its revision. Every write moves the revision on by one,
 * so a page can say which state its save was built on.
 */
export async function readLibraryRecord(
  dir: string,
): Promise<{ state: LibraryState | null; revision: number }> {
  const target = path.join(dir, LIBRARY_STORE_FILE);
  const backup = `${target}.bak`;
  try {
    const raw = await fs.readFile(target, "utf8");
    const trimmed = raw.replace(/^\uFEFF/, "").trim();
    if (trimmed.length === 0) {
      throw new SyntaxError("0-byte library file");
    }
    const parsed: unknown = JSON.parse(trimmed);
    const revision =
      isRecord(parsed) && typeof parsed.revision === "number" &&
      Number.isSafeInteger(parsed.revision) && parsed.revision >= 0
        ? parsed.revision
        : 0;
    return { state: sanitizeLibraryState(parsed), revision };
  } catch (err) {
    // Missing, or written but unparseable: nothing left to protect, so it
    // answers like a fresh start and the next save replaces it. A file that
    // exists but cannot be read right now (EBUSY, EPERM) is thrown instead:
    // the caller answers 503 and the client keeps its changes for a retry.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { state: null, revision: 0 };
    }
    if (err instanceof SyntaxError) {
      return withLibraryLock(async () => {
        try {
          const freshRaw = await fs.readFile(target, "utf8");
          const freshTrimmed = freshRaw.replace(/^\uFEFF/, "").trim();
          if (freshTrimmed.length > 0) {
            const freshParsed: unknown = JSON.parse(freshTrimmed);
            const freshRevision =
              isRecord(freshParsed) && typeof freshParsed.revision === "number" &&
              Number.isSafeInteger(freshParsed.revision) && freshParsed.revision >= 0
                ? freshParsed.revision
                : 0;
            return { state: sanitizeLibraryState(freshParsed), revision: freshRevision };
          }
        } catch (freshError) {
          if ((freshError as NodeJS.ErrnoException)?.code !== "ENOENT" && !(freshError instanceof SyntaxError)) {
            throw freshError;
          }
        }
        try {
          const bakRaw = await fs.readFile(backup, "utf8");
          const bakTrimmed = bakRaw.replace(/^\uFEFF/, "").trim();
          if (bakTrimmed.length > 0) {
            const parsed: unknown = JSON.parse(bakTrimmed);
            const state = sanitizeLibraryState(parsed);
            if (state) {
              const revision =
                isRecord(parsed) && typeof parsed.revision === "number" &&
                Number.isSafeInteger(parsed.revision) && parsed.revision >= 0
                  ? parsed.revision
                  : 1;
              console.warn("Bozuk kutuphane kaydi (.bak dosyasindan kurtarildi).");
              await fs.writeFile(target, bakRaw, "utf8").catch(() => undefined);
              return { state, revision };
            }
          }
        } catch {
          // backup missing or corrupt
        }
        return { state: null, revision: 0 };
      }, dir);
    }
    throw err;
  }
}

// Kept on globalThis: dev-server HMR reloads this module, and two copies of
// the lock would let a save and a transfer's merge interleave again.
const libraryLocks = globalThis as typeof globalThis & { __turkifyLibraryLocks?: Map<string, Promise<void>> };
const libraryLockContext = new AsyncLocalStorage<string>();

function libraryLockKey(dir: string): string {
  const target = path.resolve(dir, LIBRARY_STORE_FILE);
  return process.platform === "win32" ? target.toLowerCase() : target;
}

/**
 * One read-check-write over the library file at a time. Reentrant so nested
 * calls within the same async flow never deadlock.
 */
export function withLibraryLock<T>(run: () => Promise<T>, dir: string = MUSICS_DIR): Promise<T> {
  const key = libraryLockKey(dir);
  if (libraryLockContext.getStore() === key) {
    return run();
  }
  const locks = (libraryLocks.__turkifyLibraryLocks ??= new Map());
  const previous = locks.get(key) ?? Promise.resolve();
  const execute = () =>
    libraryLockContext.run(key, () =>
      withFileLock(path.join(dir, LIBRARY_STORE_FILE), "node", run),
    );
  const result = previous.then(execute, execute);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return result;
}

/** Atomic write (tmp + fsync + rename); invalid input is rejected before touching disk. Always executed under withLibraryLock. */
export async function writeLibraryFile(input: unknown, dir: string): Promise<LibraryState> {
  return withLibraryLock(async () => {
    const cleaned = sanitizeLibraryState(input);
    if (!cleaned) throw new Error("Gecersiz kutuphane kaydi.");
    const revision = (await readLibraryRecord(dir)).revision + 1;
    const payload: LibraryState & { version: number; revision: number } = {
      ...cleaned,
      version: STORE_VERSION,
      revision,
    };
    await fs.mkdir(dir, { recursive: true });
    const target = path.join(dir, LIBRARY_STORE_FILE);
    const backup = `${target}.bak`;
    const temporary = path.join(dir, `${LIBRARY_STORE_FILE}.tmp-${process.pid}-${randomUUID()}`);
    const data = JSON.stringify(payload);

    // Write temporary file with sync to guarantee persistence before rename
    const handle = await fs.open(temporary, "w");
    try {
      await handle.writeFile(data, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }

    // Keep .bak backup of the existing valid library file before replacing it
    try {
      const existing = await fs.readFile(target, "utf8");
      if (existing.trim().length > 0) {
        JSON.parse(existing.replace(/^\uFEFF/, ""));
        const bakTmp = `${backup}.tmp-${process.pid}-${randomUUID()}`;
        await fs.writeFile(bakTmp, existing, "utf8");
        await fs.rename(bakTmp, backup).catch(() => undefined);
      }
    } catch {
      // ignore backup creation if target is missing or corrupted
    }

    try {
      await fs.rename(temporary, target);
    } finally {
      await fs.unlink(temporary).catch(() => undefined);
    }
    return cleaned;
  }, dir);
}

/**
 * Preserves the exact sequential order of tracks in a playlist during library
 * rescans or re-indexing, ensuring no unintended re-sorting or scrambling occurs.
 */
export function preservePlaylistTrackOrder(
  playlist: Playlist,
  mapping?: Record<string, string>,
  removedIds?: Set<string>,
): Playlist {
  const seen = new Set<string>();
  const remappedTrackIds: string[] = [];

  for (const rawId of playlist.trackIds) {
    const targetId = mapping?.[rawId] ?? rawId;
    if (removedIds?.has(targetId)) continue;
    if (seen.has(targetId)) continue;
    seen.add(targetId);
    remappedTrackIds.push(targetId);
  }

  const result: Playlist = {
    ...playlist,
    trackIds: remappedTrackIds,
  };

  if (playlist.importedTracks && Array.isArray(playlist.importedTracks)) {
    const seenImported = new Set<string>();
    const remappedImported: ImportedPlaylistTrack[] = [];
    for (const track of playlist.importedTracks) {
      if (seenImported.has(track.id)) continue;
      seenImported.add(track.id);
      remappedImported.push(track);
    }
    result.importedTracks = remappedImported;
  }

  return result;
}

/**
 * Reconciles all playlists in the library state when the library is rescanned,
 * strictly maintaining every playlist's original track order while updating
 * track IDs (for renames) and cleaning dead tracks.
 */
export function reconcileLibraryPlaylists(
  playlists: Playlist[],
  options?: {
    mapping?: Record<string, string>;
    removedIds?: Set<string>;
    validTrackIds?: Set<string>;
  },
): Playlist[] {
  const mapping = options?.mapping;
  const removedIds = options?.removedIds ?? new Set<string>();
  const validTrackIds = options?.validTrackIds;

  return playlists.map((playlist) => {
    const effectiveRemoved = new Set(removedIds);
    if (validTrackIds) {
      for (const id of playlist.trackIds) {
        const remapped = mapping?.[id] ?? id;
        if (!validTrackIds.has(remapped)) {
          effectiveRemoved.add(remapped);
        }
      }
    }
    return preservePlaylistTrackOrder(playlist, mapping, effectiveRemoved);
  });
}
