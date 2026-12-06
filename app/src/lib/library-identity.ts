import type { ExternalTrack, LibraryState } from "./types";

export function stableDownloadTrackId(libraryId: string): string {
  return `download-${libraryId}`;
}

export function resolveTrackLikeState(
  likedIds: string[],
  track: { id: string; externalId?: string },
): { id: string; liked: boolean } {
  if (track.externalId && likedIds.includes(track.externalId)) {
    return { id: track.externalId, liked: true };
  }
  if (likedIds.includes(track.id)) return { id: track.id, liked: true };
  return { id: track.externalId ?? track.id, liked: false };
}

export function remapLibraryState(
  state: LibraryState,
  mapping: Record<string, string>,
): LibraryState {
  const remap = (id: string): string => mapping[id] ?? id;
  const unique = (ids: string[]): string[] => Array.from(new Set(ids.map(remap)));

  return {
    likedIds: unique(state.likedIds),
    playlists: state.playlists.map((playlist) => ({
      ...playlist,
      trackIds: unique(playlist.trackIds),
      ...(playlist.importedTracks
        ? {
            importedTracks: playlist.importedTracks.map((track) =>
              track.localTrackId ? { ...track, localTrackId: remap(track.localTrackId) } : track,
            ),
          }
        : {}),
    })),
    removedTrackIds: unique(state.removedTrackIds),
    externalTracks: remapExternalTracks(state.externalTracks ?? [], remap),
    ...(state.clearedAt !== undefined ? { clearedAt: state.clearedAt } : {}),
  };
}

/** Carries an id rename into the stream copies too, dropping duplicates. */
function remapExternalTracks(tracks: ExternalTrack[], remap: (id: string) => string): ExternalTrack[] {
  const seen = new Set<string>();
  const out: ExternalTrack[] = [];
  for (const track of tracks) {
    const id = remap(track.id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id === track.id ? track : { ...track, id });
  }
  return out;
}

const MAX_EXTERNAL_TRACKS = 2_000;
const MAX_EXTERNAL_TEXT_LENGTH = 200;
const MAX_EXTERNAL_COVER_LENGTH = 2_000;
const MAX_EXTERNAL_ID_LENGTH = 200;

function isExternalRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A stored copy of an undownloaded search hit; broken records are dropped,
 * non-arrays count as empty (old records). The client backup and the server
 * file share it.
 */
export function cleanExternalTracks(
  value: unknown,
  keepIds?: ReadonlySet<string>,
): ExternalTrack[] {
  if (!Array.isArray(value)) return [];
  const out: ExternalTrack[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isExternalRecord(item)) continue;
    if (item.source !== "spotify" && item.source !== "youtube") continue;
    if (typeof item.id !== "string" || !item.id.trim() || item.id.length > MAX_EXTERNAL_ID_LENGTH) continue;
    if (typeof item.title !== "string" || !item.title) continue;
    const base = {
      id: item.id.trim(),
      title: item.title.slice(0, MAX_EXTERNAL_TEXT_LENGTH),
      artist: typeof item.artist === "string" ? item.artist.slice(0, MAX_EXTERNAL_TEXT_LENGTH) : "Bilinmeyen sanatçı",
      album: typeof item.album === "string" ? item.album.slice(0, MAX_EXTERNAL_TEXT_LENGTH) : "",
      duration: typeof item.duration === "number" && Number.isFinite(item.duration) ? item.duration : 0,
      cover: typeof item.cover === "string" ? item.cover.slice(0, MAX_EXTERNAL_COVER_LENGTH) : "/covers/demo-01.svg",
    };
    if (seen.has(base.id)) continue;
    if (item.source === "youtube") {
      if (typeof item.videoId !== "string" || !item.videoId) continue;
      seen.add(base.id);
      out.push({
        ...base,
        source: "youtube",
        videoId: item.videoId,
        externalUrl: typeof item.externalUrl === "string" ? item.externalUrl : `https://www.youtube.com/watch?v=${item.videoId}`,
        ...(item.podcast === true ? { podcast: true } : {}),
      });
    } else {
      seen.add(base.id);
      out.push({
        ...base,
        source: "spotify",
        externalUrl: typeof item.externalUrl === "string" ? item.externalUrl : "",
        previewUrl: typeof item.previewUrl === "string" ? item.previewUrl : null,
      });
    }
  }
  // Copies are appended as songs get liked: past the cap the oldest go, so a
  // fresh like never loses its copy. Liked ids stay protected even when their
  // metadata is older than the cap; otherwise the Liked view would keep an id
  // it can no longer render.
  if (out.length <= MAX_EXTERNAL_TRACKS) return out;
  const protectedTracks = keepIds
    ? out.filter((track) => keepIds.has(track.id)).slice(-MAX_EXTERNAL_TRACKS)
    : [];
  const protectedIds = new Set(protectedTracks.map((track) => track.id));
  const remaining = MAX_EXTERNAL_TRACKS - protectedTracks.length;
  const others = remaining > 0
    ? out.filter((track) => !protectedIds.has(track.id)).slice(-remaining)
    : [];
  const survivors = new Set([...protectedTracks, ...others].map((track) => track.id));
  return out.filter((track) => survivors.has(track.id));
}
