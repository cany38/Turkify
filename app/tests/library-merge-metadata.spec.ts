import { expect, test } from "@playwright/test";

import { mergeLibraryChanges, sameLibraryState } from "../src/lib/library-merge";
import type { ImportedPlaylistTrack, LibraryState } from "../src/lib/types";

const baseExternal = {
  id: "youtube-video",
  source: "youtube",
  title: "Track",
  artist: "Artist",
  album: "Album",
  duration: 120,
  cover: "",
  videoId: "video-1",
  externalUrl: "https://www.youtube.com/watch?v=video-1",
  podcast: false,
} as const;

function stateWith(externalTracks: LibraryState["externalTracks"]): LibraryState {
  return { likedIds: [], playlists: [], removedTrackIds: [], externalTracks };
}

test("external track podcast/source metadata changes are not treated as identical", () => {
  const base = stateWith([baseExternal]);
  const changed = stateWith([{ ...baseExternal, podcast: true }]);
  expect(sameLibraryState(base, changed)).toBe(false);
  const merged = mergeLibraryChanges(base, changed, base);
  expect(merged.externalTracks[0].podcast).toBe(true);
});

test("external track source urls and preview changes are not treated as identical", () => {
  const spotify = {
    id: "spotify-1",
    source: "spotify",
    title: "Track",
    artist: "Artist",
    album: "Album",
    duration: 120,
    cover: "",
    externalUrl: "https://open.spotify.com/track/1",
    previewUrl: "https://preview/1.mp3",
  } as const;
  const base = stateWith([spotify]);
  const changed = stateWith([{ ...spotify, previewUrl: "https://preview/2.mp3" }]);
  expect(sameLibraryState(base, changed)).toBe(false);
});

test("imported playlist localTrackId changes are not treated as identical", () => {
  const imported: ImportedPlaylistTrack = {
    id: "spotify-1",
    title: "Track",
    artist: "Artist",
    album: "Album",
    duration: 120,
    cover: "",
    source: "spotify",
    spotifyId: "1",
    spotifyUrl: "https://open.spotify.com/track/1",
    localTrackId: "download-a",
  };
  const playlist = {
    id: "p1",
    name: "List",
    cover: "",
    createdAt: 1,
    trackIds: [],
    importedTracks: [imported],
  };
  const base: LibraryState = { likedIds: [], playlists: [playlist], removedTrackIds: [], externalTracks: [] };
  const changed: LibraryState = {
    ...base,
    playlists: [{
      ...playlist,
      importedTracks: [{ ...imported, localTrackId: "download-b" }],
    }],
  };
  expect(sameLibraryState(base, changed)).toBe(false);
});