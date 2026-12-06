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

export type LibraryReadStatus = "ok" | "missing" | "invalid";

/**
 * `state` is non-null for every readable record, including a valid empty one.
 * `missing` means there is no file; `invalid` means the existing bytes must not
 * be treated as an empty library and must never be overwritten.
 */
export interface LibraryRecord {
  state: LibraryState | null;
  revision: number;
  status?: LibraryReadStatus;
  recovered?: boolean;
}

export class LibraryStoreError extends Error {
  readonly code: "LIBRARY_UNREADABLE" | "LIBRARY_INVALID";
  readonly cause?: unknown;

  constructor(code: "LIBRARY_UNREADABLE" | "LIBRARY_INVALID", message: string, cause?: unknown) {
    super(message);
    this.name = "LibraryStoreError";
    this.code = code;
    this.cause = cause;
  }
}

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
  const clearedAt =
    typeof input.clearedAt === "number" && Number.isFinite(input.clearedAt) && input.clearedAt > 0
      ? Math.floor(input.clearedAt)
      : undefined;
  const likedIds = cleanIdList(input.likedIds, Number.MAX_SAFE_INTEGER).slice(-MAX_LIKED_IDS);
  return {
    // Likes are appended, so past the cap the oldest go, never the newest.
    likedIds,
    // Lists are appended too, so the same rule applies here.
    playlists: playlists.slice(-MAX_PLAYLISTS),
    // Removals are appended too (see removeLibraryTrack), so the same rule
    // applies: past the cap the oldest go, never the newest.
    removedTrackIds: cleanIdList(input.removedTrackIds, Number.MAX_SAFE_INTEGER).slice(
      -MAX_REMOVED_IDS,
    ),
    externalTracks: cleanExternalTracks(input.externalTracks, new Set(likedIds)),
    ...(clearedAt !== undefined ? { clearedAt } : {}),
  };
}

type DirectLibraryRead =
  | { status: "ok"; state: LibraryState; revision: number }
  | { status: "missing"; state: null; revision: 0 }
  | { status: "syntax"; state: null; revision: number }
  | { status: "invalid"; state: null; revision: number };

function parsedRevision(value: unknown): number {
  if (!isRecord(value)) return 0;
  return typeof value.revision === "number" &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0
    ? value.revision
    : 0;
}

function parseLibraryBytes(raw: string): DirectLibraryRead {
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return { status: "syntax", state: null, revision: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { status: "syntax", state: null, revision: 0 };
  }
  const revision = parsedRevision(parsed);
  const state = sanitizeLibraryState(parsed);
  if (!state) return { status: "invalid", state: null, revision };
  return { status: "ok", state, revision };
}

async function readDirect(dir: string): Promise<DirectLibraryRead> {
  const target = path.join(dir, LIBRARY_STORE_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(target, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { status: "missing", state: null, revision: 0 };
    }
    throw new LibraryStoreError(
      "LIBRARY_UNREADABLE",
      "Kutuphane dosyasi okunamadi.",
      error,
    );
  }
  return parseLibraryBytes(raw);
}

/**
 * Keeps the historical enumerable shape (`{ state, revision }`) so callers
 * that compare whole objects keep working. The status is available as a
 * non-enumerable property for the API/writers that need the distinction.
 */
function withReadStatus<T extends { state: LibraryState | null; revision: number }>(
  value: T,
  status: LibraryReadStatus,
  recovered = false,
): T & LibraryRecord {
  Object.defineProperty(value, "status", { value: status, enumerable: false });
  if (recovered) Object.defineProperty(value, "recovered", { value: true, enumerable: false });
  return value as T & LibraryRecord;
}

async function readValidBackup(
  dir: string,
): Promise<{ raw: string; state: LibraryState; revision: number } | null> {
  const backup = path.join(dir, `${LIBRARY_STORE_FILE}.bak`);
  let raw: string;
  try {
    raw = await fs.readFile(backup, "utf8");
  } catch {
    return null;
  }
  const parsed = parseLibraryBytes(raw);
  return parsed.status === "ok"
    ? { raw, state: parsed.state, revision: parsed.revision }
    : null;
}

async function restoreBackup(dir: string, raw: string, revision: number): Promise<void> {
  const target = path.join(dir, LIBRARY_STORE_FILE);
  const temporary = path.join(
    dir,
    `${LIBRARY_STORE_FILE}.restore-${process.pid}-${randomUUID()}`,
  );
  let payload = raw;
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^﻿/, ""));
    if (isRecord(parsed)) payload = JSON.stringify({ ...parsed, revision });
  } catch {
    // The caller only passes a validated backup; keep the original bytes if
    // this ever changes.
  }
  try {
    const handle = await fs.open(temporary, "wx");
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, target);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
}

/**
 * Missing or broken file gives `null` to legacy readers; a broken file also
 * carries `status: "invalid"` so writers can refuse to overwrite the evidence.
 * A valid empty state is a real record and keeps its revision.
 */
export async function readLibraryRecord(dir: string): Promise<LibraryRecord> {
  const first = await readDirect(dir);
  if (first.status === "ok") return withReadStatus(first, "ok");
  if (first.status === "missing") {
    return withReadStatus({ state: null, revision: 0 }, "missing");
  }

  return withLibraryLock(async () => {
    // The file may have been repaired while this reader waited for the lock.
    const fresh = await readDirect(dir);
    if (fresh.status === "ok") return withReadStatus(fresh, "ok");
    if (fresh.status === "missing") {
      return withReadStatus({ state: null, revision: 0 }, "missing");
    }

    const backup = await readValidBackup(dir);
    if (!backup) {
      if (fresh.status === "invalid") {
        return withReadStatus({ state: null, revision: fresh.revision }, "invalid");
      }
      // Historical self-healing contract: a syntactically broken file with no
      // usable backup reads as an empty legacy record. Schema-invalid JSON is
      // different and is stopped above.
      return { state: null, revision: 0 };
    }
    const recoveredRevision = Math.max(backup.revision + 1, Date.now());
    try {
      await restoreBackup(dir, backup.raw, recoveredRevision);
    } catch (error) {
      throw new LibraryStoreError(
        "LIBRARY_UNREADABLE",
        "Kutuphane yedegi geri yuklenemedi.",
        error,
      );
    }
    console.warn("Bozuk kutuphane kaydi (.bak dosyasindan kurtarildi).");
    return withReadStatus(
      { state: backup.state, revision: recoveredRevision },
      "ok",
      true,
    );
  }, dir);
}

/**
 * Safe variant for callers that prefer a result over an exception. Normal
 * writers use `readLibraryRecord`/`readLibraryFile`, where unreadable or
 * schema-invalid existing data is a hard failure instead of an empty library.
 */
export async function readLibraryRecordSafe(
  dir: string,
): Promise<LibraryRecord | { status: "unreadable"; state: null; revision: 0; error: LibraryStoreError }> {
  try {
    return await readLibraryRecord(dir);
  } catch (error) {
    if (error instanceof LibraryStoreError) {
      return { status: "unreadable", state: null, revision: 0, error };
    }
    throw error;
  }
}

/** Missing gives `null`; unreadable or schema-invalid existing data throws. */
export async function readLibraryFile(dir: string): Promise<LibraryState | null> {
  const record = await readLibraryRecord(dir);
  if (record.status === "invalid") {
    throw new LibraryStoreError(
      "LIBRARY_INVALID",
      "Kutuphane kaydi gecersiz; uzerine yazilmadi.",
    );
  }
  return record.state;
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
    const current = await readLibraryRecord(dir);
    if (current.status === "invalid") {
      throw new LibraryStoreError(
        "LIBRARY_INVALID",
        "Kutuphane kaydi gecersiz; uzerine yazilmadi.",
      );
    }
    const revision = current.revision + 1;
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

    // Keep .bak backup of the existing valid library file before replacing it.
    // Invalid/unreadable bytes never reach this point, so they cannot poison
    // the recovery copy.
    if (current.status === "ok") {
      try {
      const existing = await fs.readFile(target, "utf8");
      if (existing.trim().length > 0) {
        JSON.parse(existing.replace(/^\uFEFF/, ""));
        const bakTmp = `${backup}.tmp-${process.pid}-${randomUUID()}`;
        await fs.writeFile(bakTmp, existing, "utf8");
        await fs.rename(bakTmp, backup).catch(() => undefined);
      }
    } catch {
        // ignore backup creation if target disappeared or became unreadable
      }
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
