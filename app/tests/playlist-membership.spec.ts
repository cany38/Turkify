import { expect, test } from "@playwright/test";

import type { Playlist, Track } from "../src/lib/types";
import {
  resolvePlaylistMembership,
  visiblePlaylistTrackCount,
} from "../src/components/playlist-panel";

const localTrack: Track = {
  id: "download-1",
  source: "local",
  title: "Downloaded song",
  artist: "Artist",
  album: "Album",
  duration: 180,
  cover: "/covers/demo-01.svg",
  fileName: "song.m4a",
  externalId: "youtube-abc",
};

function playlist(patch: Partial<Playlist>): Playlist {
  return {
    id: "p1",
    name: "List",
    trackIds: [],
    createdAt: 1,
    ...patch,
  };
}

test("membership follows the local/external aliases of a downloaded song", () => {
  const byExternalId = playlist({ trackIds: ["youtube-abc"] });
  expect(resolvePlaylistMembership(byExternalId, localTrack)).toEqual({
    contains: true,
    toggleId: "youtube-abc",
  });

  const byLocalId = playlist({ trackIds: ["download-1"] });
  expect(resolvePlaylistMembership(byLocalId, localTrack)).toEqual({
    contains: true,
    toggleId: "download-1",
  });

  const importedAlias = playlist({
    importedTracks: [
      {
        id: "youtube-abc",
        source: "youtube",
        title: "Downloaded song",
        artist: "Artist",
        album: "Album",
        duration: 180,
        cover: "/covers/demo-01.svg",
        localTrackId: "download-1",
      },
    ],
  });
  expect(resolvePlaylistMembership(importedAlias, localTrack)).toEqual({
    contains: true,
    toggleId: "youtube-abc",
  });
});

test("a bare external id only counts when the player can resolve it", () => {
  const stale = playlist({ trackIds: ["youtube-stream"] });
  const stream = { id: "youtube-stream", externalId: undefined };
  expect(
    resolvePlaylistMembership(stale, stream, { rawTrackIdsVisible: false }).contains,
  ).toBe(false);
  expect(
    resolvePlaylistMembership(stale, stream, { rawTrackIdsVisible: true }),
  ).toEqual({ contains: true, toggleId: "youtube-stream" });
});

test("visible count skips stale ids and follows the resolver's alias rows", () => {
  const tracks = new Map<string, Track>([[localTrack.id, localTrack]]);
  const list = playlist({
    trackIds: ["download-1", "youtube-abc", "youtube-stale"],
    importedTracks: [
      {
        id: "spotify-extra",
        source: "spotify",
        title: "Extra",
        artist: "Artist",
        album: "",
        duration: 10,
        cover: "",
      },
      {
        id: "youtube-abc",
        source: "youtube",
        title: "Downloaded song",
        artist: "Artist",
        album: "Album",
        duration: 180,
        cover: "",
      },
    ],
  });
  // download-1 and youtube-abc resolve to rows; the stale id does not. The
  // extra imported row is visible, and the duplicate imported alias is not
  // counted twice.
  expect(visiblePlaylistTrackCount(list, tracks)).toBe(3);
  expect(
    visiblePlaylistTrackCount(
      playlist({ trackIds: ["youtube-stale"] }),
      new Map(),
    ),
  ).toBe(0);
});