import type { ExternalTrack, ImportedPlaylistTrack, LibraryState, Playlist } from "./types";
import { remapLibraryState } from "./library-identity";

/**
 * Folds this page's edits into a library state someone else saved meanwhile.
 *
 * The server keeps one library file and every page used to overwrite it with
 * its own whole copy, so a like made on the phone vanished the moment the
 * computer saved anything, and the other way round. A save now names the
 * revision it was based on; when the server has moved on, the page replays
 * what it changed since that revision on top of the newer state:
 *
 * - an id this side added is added, one it removed is removed, every other
 *   id is the other side's;
 * - a list this side deleted goes, one it created joins, and in a list both
 *   sides kept, a field is this side's only where this side changed it;
 * - with no known base nothing is removed: the two sides are joined.
 *
 * Pure, so the tests can pin every rule down without a server.
 */
export function mergeLibraryChanges(
  base: LibraryState | null,
  mine: LibraryState,
  theirs: LibraryState,
): LibraryState {
  const mineClear = clearTimestamp(mine);
  const theirsClear = clearTimestamp(theirs);
  // A clear is an explicit event, not an empty snapshot. A newer tombstone
  // wins over a copy that predates it; equal markers continue with the normal
  // field merge so edits made after the clear still propagate.
  if (mineClear !== theirsClear) {
    return mineClear > theirsClear
      ? copyWithClear(mine, mineClear)
      : copyWithClear(theirs, theirsClear);
  }
  const origin = base ?? EMPTY_LIBRARY;
  const merged: LibraryState = {
    likedIds: mergeIds(origin.likedIds, mine.likedIds, theirs.likedIds),
    playlists: mergePlaylists(origin.playlists, mine.playlists, theirs.playlists),
    removedTrackIds: mergeIds(origin.removedTrackIds, mine.removedTrackIds, theirs.removedTrackIds),
    externalTracks: mergeById(
      origin.externalTracks ?? [],
      mine.externalTracks ?? [],
      theirs.externalTracks ?? [],
      sameExternalTrack,
    ),
  };
  if (mineClear > 0) merged.clearedAt = mineClear;
  return merged;
}

function clearTimestamp(state: LibraryState): number {
  return typeof state.clearedAt === "number" && Number.isFinite(state.clearedAt) && state.clearedAt > 0
    ? Math.floor(state.clearedAt)
    : 0;
}

function copyWithClear(state: LibraryState, clearedAt: number): LibraryState {
  return {
    likedIds: [...state.likedIds],
    playlists: [...state.playlists],
    removedTrackIds: [...state.removedTrackIds],
    externalTracks: [...(state.externalTracks ?? [])],
    clearedAt,
  };
}

/** Whether two library states hold the same likes, lists, removals and stream copies. */
export function sameLibraryState(a: LibraryState, b: LibraryState): boolean {
  return (
    sameIds(a.likedIds, b.likedIds) &&
    sameIds(a.removedTrackIds, b.removedTrackIds) &&
    sameExternalTracks(a.externalTracks ?? [], b.externalTracks ?? []) &&
    clearTimestamp(a) === clearTimestamp(b) &&
    a.playlists.length === b.playlists.length &&
    a.playlists.every((playlist, index) => samePlaylist(playlist, b.playlists[index]))
  );
}

const EMPTY_LIBRARY: LibraryState = { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] };

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * Compares stream copies by their metadata, not only their ids: a title,
 * cover or artist corrected on one side must read as a change, or the
 * server copy silently overwrites the correction.
 */
function sameExternalTrack(a: ExternalTrack, b: ExternalTrack): boolean {
  const aVideoId = a.source === "youtube" ? a.videoId : undefined;
  const bVideoId = b.source === "youtube" ? b.videoId : undefined;
  const aPreviewUrl = a.source === "spotify" ? a.previewUrl : undefined;
  const bPreviewUrl = b.source === "spotify" ? b.previewUrl : undefined;
  return (
    a.id === b.id &&
    a.source === b.source &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.album === b.album &&
    a.duration === b.duration &&
    a.cover === b.cover &&
    a.externalUrl === b.externalUrl &&
    a.podcast === b.podcast &&
    aVideoId === bVideoId &&
    aPreviewUrl === bPreviewUrl
  );
}

function sameExternalTracks(a: readonly ExternalTrack[], b: readonly ExternalTrack[]): boolean {
  return (
    a.length === b.length &&
    a.every((track, index) => {
      const other = b[index];
      return other !== undefined && sameExternalTrack(track, other);
    })
  );
}

/** The same field-level rule for a list's imported tracks. */
function sameImportedTrack(a: ImportedPlaylistTrack, b: ImportedPlaylistTrack): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.album === b.album &&
    a.duration === b.duration &&
    a.cover === b.cover &&
    a.source === b.source &&
    a.spotifyId === b.spotifyId &&
    a.spotifyUrl === b.spotifyUrl &&
    a.youtubeId === b.youtubeId &&
    a.youtubeUrl === b.youtubeUrl &&
    a.localTrackId === b.localTrackId &&
    a.podcast === b.podcast
  );
}

function sameImportedTracks(
  a: readonly ImportedPlaylistTrack[],
  b: readonly ImportedPlaylistTrack[],
): boolean {
  return (
    a.length === b.length &&
    a.every((track, index) => {
      const other = b[index];
      return other !== undefined && sameImportedTrack(track, other);
    })
  );
}

function samePlaylist(a: Playlist, b: Playlist | undefined): boolean {
  if (!b) return false;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.cover === b.cover &&
    a.spotifyId === b.spotifyId &&
    a.youtubeId === b.youtubeId &&
    a.createdAt === b.createdAt &&
    sameIds(a.trackIds, b.trackIds) &&
    sameImportedTracks(a.importedTracks ?? [], b.importedTracks ?? [])
  );
}

/**
 * The other side's order, minus what this side removed, plus what it added.
 * When this side reordered the ids both sides already shared, its order wins,
 * so a reorder is not silently reverted the next time the two sides merge.
 */
function mergeIds(base: readonly string[], mine: readonly string[], theirs: readonly string[]): string[] {
  const before = new Set(base);
  const now = new Set(mine);
  if (reorderedShared(before, now, base, mine)) {
    const theirIds = new Set(theirs);
    // Keep this side's order only for ids that still exist on the other side.
    // A remote unlike/removal must not be undone by a local reorder.
    const out = mine.filter((id) => !before.has(id) || theirIds.has(id));
    const seen = new Set(out);
    for (const id of theirs) {
      if (seen.has(id)) continue;
      if (before.has(id) && !now.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }
  const out = theirs.filter((id) => !before.has(id) || now.has(id));
  const seen = new Set(out);
  for (const id of mine) {
    if (before.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Whether this side changed the relative order of the ids it shares with the base. */
function reorderedShared(
  before: ReadonlySet<string>,
  now: ReadonlySet<string>,
  base: readonly string[],
  mine: readonly string[],
): boolean {
  const baseShared = base.filter((id) => now.has(id));
  const mineShared = mine.filter((id) => before.has(id));
  return baseShared.some((id, index) => id !== mineShared[index]);
}

/**
 * Merges two id-keyed lists against their shared base.
 *
 * `same` decides whether this side's copy of a base id is unchanged; when it
 * is not, this side's version replaces the other side's, so a metadata fix
 * made here is not overwritten by the older server copy.
 */
function mergeById<T extends { id: string }>(
  base: readonly T[],
  mine: readonly T[],
  theirs: readonly T[],
  same: (a: T, b: T) => boolean = (a, b) => a.id === b.id,
): T[] {
  const before = new Map(base.map((item) => [item.id, item]));
  const now = new Set(mine.map((item) => item.id));
  const out = theirs.filter((item) => !before.has(item.id) || now.has(item.id));
  const seen = new Set(out.map((item) => item.id));
  for (const item of mine) {
    const original = before.get(item.id);
    if (original === undefined) {
      // Added here since the last sync.
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
      continue;
    }
    // Changed here since the last sync: this side's copy wins.
    if (!same(original, item)) {
      const index = out.findIndex((entry) => entry.id === item.id);
      if (index >= 0) out[index] = item;
    }
  }
  return out;
}

function mergePlaylists(
  base: readonly Playlist[],
  mine: readonly Playlist[],
  theirs: readonly Playlist[],
): Playlist[] {
  const baseById = new Map(base.map((playlist) => [playlist.id, playlist]));
  const mineById = new Map(mine.map((playlist) => [playlist.id, playlist]));
  const out: Playlist[] = [];
  const seen = new Set<string>();
  for (const their of theirs) {
    const before = baseById.get(their.id);
    const own = mineById.get(their.id);
    // Deleted here since the last sync.
    if (before && !own) continue;
    seen.add(their.id);
    out.push(own ? mergePlaylist(before ?? null, own, their) : their);
  }
  for (const own of mine) {
    // Already merged, or deleted on the other side since the last sync.
    if (seen.has(own.id) || baseById.has(own.id)) continue;
    seen.add(own.id);
    out.push(own);
  }
  return out;
}

function mergePlaylist(before: Playlist | null, own: Playlist, their: Playlist): Playlist {
  const pick = <K extends "name" | "cover" | "spotifyId" | "youtubeId">(key: K): Playlist[K] =>
    before && own[key] !== before[key] ? own[key] : their[key];
  const merged: Playlist = {
    ...their,
    name: pick("name"),
    trackIds: mergeIds(before?.trackIds ?? [], own.trackIds, their.trackIds),
  };
  for (const key of ["cover", "spotifyId", "youtubeId"] as const) {
    const value = pick(key);
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  const imported = mergeById(
    before?.importedTracks ?? [],
    own.importedTracks ?? [],
    their.importedTracks ?? [],
    sameImportedTrack,
  );
  if (imported.length > 0) merged.importedTracks = imported;
  else delete merged.importedTracks;
  return merged;
}

/**
 * The server base after an id rename.
 *
 * A rename must move the base's ids too. Leaving them behind makes the next
 * 409 replay the rename as delete + add against the pre-rename ids, and the
 * changes this page made since it last saw the server are lost in the merge.
 */
export function remapServerBase(
  base: LibraryState | null,
  mapping: Record<string, string>,
): LibraryState | null {
  return base === null ? null : remapLibraryState(base, mapping);
}

/**
 * Drops covers until the save body fits the server's limits.
 *
 * The server rejects a cover over its per-cover cap and a whole body over its
 * total cap with a 413, which then stalls every later save. A single oversized
 * cover goes first; after that, while the encoded body is still too big, the
 * largest remaining cover comes off. Returns the state to send and whether
 * anything was dropped, so the caller can tell the user.
 */
export function stripOversizedCovers(
  state: LibraryState,
  limits: {
    maxCoverLength: number;
    maxBodyBytes: number;
    measureBody: (state: LibraryState) => number;
  },
): { state: LibraryState; dropped: boolean } {
  const { maxCoverLength, maxBodyBytes, measureBody } = limits;
  const oversized = (cover: string | undefined): boolean =>
    cover !== undefined && cover.length > maxCoverLength;
  let dropped = false;
  let playlists = state.playlists;
  if (playlists.some((playlist) => oversized(playlist.cover))) {
    dropped = true;
    playlists = playlists.map((playlist) =>
      oversized(playlist.cover) ? { ...playlist, cover: undefined } : playlist,
    );
  }
  let next: LibraryState = dropped ? { ...state, playlists } : state;
  while (measureBody(next) > maxBodyBytes) {
    const largest = largestCoverIndex(next.playlists);
    if (largest < 0) break;
    dropped = true;
    next = {
      ...next,
      playlists: next.playlists.map((playlist, index) =>
        index === largest ? { ...playlist, cover: undefined } : playlist,
      ),
    };
  }
  return { state: next, dropped };
}

/** Index of the playlist carrying the longest cover, or -1 when none has one. */
function largestCoverIndex(playlists: readonly Playlist[]): number {
  let index = -1;
  let length = 0;
  playlists.forEach((playlist, position) => {
    const cover = playlist.cover?.length ?? 0;
    if (cover > length) {
      length = cover;
      index = position;
    }
  });
  return index;
}

/**
 * Removes a track and its aliases from every library surface, then records the
 * ids in `removedTrackIds` so a later catalog/legacy merge cannot resurrect
 * them. Playlists themselves and unrelated entries are left alone.
 */
export function purgeTracksFromLibrary(
  state: LibraryState,
  trackIds: readonly string[],
): LibraryState {
  const ids = new Set(trackIds.filter((id) => typeof id === "string" && id.length > 0));
  if (ids.size === 0) return state;
  const removedTrackIds = [...state.removedTrackIds];
  const removed = new Set(removedTrackIds);
  for (const id of ids) {
    if (!removed.has(id)) {
      removed.add(id);
      removedTrackIds.push(id);
    }
  }
  return {
    ...state,
    likedIds: state.likedIds.filter((id) => !ids.has(id)),
    removedTrackIds,
    externalTracks: (state.externalTracks ?? []).filter(
      (track) => !ids.has(track.id),
    ),
    playlists: state.playlists.map((playlist) => ({
      ...playlist,
      trackIds: playlist.trackIds.filter((id) => !ids.has(id)),
      ...(playlist.importedTracks
        ? {
            importedTracks: playlist.importedTracks.filter(
              (track) =>
                !ids.has(track.id) &&
                !(track.localTrackId && ids.has(track.localTrackId)),
            ),
          }
        : {}),
    })),
  };
}
