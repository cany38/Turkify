import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { purgeTracksFromLibrary } from "../src/lib/library-merge";
import type { ImportedPlaylistTrack, LibraryState } from "../src/lib/types";

const source = fs
  .readFileSync(path.join(process.cwd(), "src", "components", "turkify-app.tsx"), "utf8")
  .replace(/\r\n/g, "\n");

function handlerBlock(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  expect(start, `missing ${startMarker}`).toBeGreaterThan(-1);
  const end = source.indexOf(endMarker, start);
  expect(end, `missing ${endMarker}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

const handlers = {
  handleRemoveLocal: () =>
    handlerBlock(
      "const handleRemoveLocal = useCallback(",
      "const handleRemoveTrack = useCallback(",
    ),
  handleRemoveTrack: () =>
    handlerBlock("const handleRemoveTrack = useCallback(", "const likedIdsWithAliases"),
  handleRemoveLiked: () =>
    handlerBlock(
      "const handleRemoveLiked = useCallback(",
      "const handleRemoveCurrent = useCallback(",
    ),
  handleRemoveCurrent: () =>
    handlerBlock(
      "const handleRemoveCurrent = useCallback(",
      "const playExternalViaComputer = useCallback(",
    ),
};

for (const [name, read] of Object.entries(handlers)) {
  test(`${name} collects every alias before purging`, () => {
    const body = read();
    expect(body).toContain("collectTrackAliases(");
    expect(body).toContain("purgeTrackEverywhere(");
    expect(body).toContain("removeRecentAliases(");
    expect(body).toContain("for (const id of aliases) player.removeTrack(id);");
  });
}

test("video removal branches drop every queue alias and recent-download memory", () => {
  const track = handlers.handleRemoveTrack();
  const trackVideo = track.slice(track.indexOf("if (isVideoTrack(track))"));
  expect(trackVideo).toContain("for (const id of aliases) player.removeTrack(id);");
  expect(trackVideo).toContain("removeRecentAliases(aliases);");

  const liked = handlers.handleRemoveLiked();
  const likedVideo = liked.slice(
    liked.indexOf("if (isVideoTrack(track))"),
    liked.indexOf("const downloaded ="),
  );
  expect(likedVideo).toContain("for (const id of aliases) player.removeTrack(id);");
  expect(likedVideo).toContain("removeRecentAliases(aliases);");

  const current = handlers.handleRemoveCurrent();
  const currentVideo = current.slice(
    current.indexOf("if (isVideoTrack(track))"),
    current.indexOf("unlikeWithAliases(track.id)"),
  );
  expect(currentVideo).toContain("collectTrackAliases(");
  expect(currentVideo).toContain("purgeTrackEverywhere(");
  expect(currentVideo).toContain("for (const id of aliases) player.removeTrack(id);");
  expect(currentVideo).toContain("removeRecentAliases(aliases);");
  expect(currentVideo).toContain("setVideoDockOpen(false)");
});

const imported = (
  id: string,
  localTrackId?: string,
): ImportedPlaylistTrack => ({
  id,
  title: id,
  artist: "Artist",
  album: "Album",
  duration: 120,
  cover: "",
  source: "spotify",
  spotifyId: id,
  spotifyUrl: `https://open.spotify.com/track/${id}`,
  ...(localTrackId ? { localTrackId } : {}),
});

test("purgeTracksFromLibrary removes file, catalog and legacy aliases from every surface", () => {
  const state: LibraryState = {
    likedIds: ["file-id", "external-id", "disk-legacy.mp3", "download-legacy", "liked-keep"],
    removedTrackIds: [],
    externalTracks: [
      {
        id: "external-id",
        source: "youtube",
        title: "External",
        artist: "Artist",
        album: "Album",
        duration: 120,
        cover: "",
        videoId: "video-1",
        externalUrl: "https://www.youtube.com/watch?v=video-1",
      },
      {
        id: "external-keep",
        source: "youtube",
        title: "Keep",
        artist: "Artist",
        album: "Album",
        duration: 120,
        cover: "",
        videoId: "video-2",
        externalUrl: "https://www.youtube.com/watch?v=video-2",
      },
    ],
    playlists: [
      {
        id: "playlist-1",
        name: "Mix",
        createdAt: 1,
        trackIds: [
          "file-id",
          "external-id",
          "disk-legacy.mp3",
          "download-legacy",
          "track-keep",
        ],
        importedTracks: [
          imported("imported-keep", "keep-local"),
          imported("imported-by-local", "file-id"),
          imported("external-id"),
        ],
      },
    ],
  };

  const aliases = ["file-id", "external-id", "disk-legacy.mp3", "download-legacy"];
  const next = purgeTracksFromLibrary(state, aliases);

  expect(next.likedIds).toEqual(["liked-keep"]);
  expect(next.externalTracks.map((track) => track.id)).toEqual(["external-keep"]);
  expect(next.playlists[0].trackIds).toEqual(["track-keep"]);
  expect(next.playlists[0].importedTracks?.map((track) => track.id)).toEqual([
    "imported-keep",
  ]);
  expect(next.removedTrackIds).toEqual(expect.arrayContaining(aliases));
});