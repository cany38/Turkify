import type { LibraryState } from "./types";

export function stableDownloadTrackId(libraryId: string): string {
  return `download-${libraryId}`;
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
    })),
    removedTrackIds: unique(state.removedTrackIds),
  };
}
