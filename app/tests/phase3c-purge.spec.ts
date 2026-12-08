import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { purgeTracksFromLibrary } from "../src/lib/library-merge";
import type { LibraryState } from "../src/lib/types";

const appSource = fs.readFileSync(
  path.join(process.cwd(), "src", "components", "turkify-app.tsx"),
  "utf8",
);

/** The top-level handler body, up to the next top-level declaration. */
function handlerBlock(name: string): string {
  const start = appSource.indexOf(`const ${name} = useCallback(`);
  expect(start, `${name} must be defined`).toBeGreaterThan(-1);
  const next = appSource.indexOf("\n  const ", start + 1);
  return appSource.slice(start, next === -1 ? appSource.length : next);
}

test("phase 3C handlers collect aliases and purge every queue/recent surface", () => {
  for (const name of [
    "handleRemoveLocal",
    "handleRemoveTrack",
    "handleRemoveLiked",
    "handleRemoveCurrent",
  ]) {
    const block = handlerBlock(name);
    expect(block, `${name} collects identity aliases`).toContain("collectTrackAliases(");
    expect(block, `${name} purges library aliases`).toContain("purgeTrackEverywhere(");
    expect(block, `${name} removes queue aliases`).toContain(
      "for (const id of aliases) player.removeTrack(id);",
    );
    expect(block, `${name} clears recent-download memory`).toContain(
      "removeRecentAliases(aliases);",
    );
  }

  const local = handlerBlock("handleRemoveLocal");
  expect(local).toContain('fetch("/api/media/delete"');
  expect(local).toContain("await reloadDisk();");

  const trackRemoval = handlerBlock("handleRemoveTrack");
  expect(trackRemoval, "handleRemoveTrack handles videos").toContain("isVideoTrack(track)");
  expect(trackRemoval, "handleRemoveTrack delegates a downloaded video to the file delete").toContain(
    "void handleRemoveLocal(local?.id ?? track.id, fileName);",
  );

  const likedRemoval = handlerBlock("handleRemoveLiked");
  expect(likedRemoval, "handleRemoveLiked handles videos").toContain("isVideoTrack(track)");
  expect(likedRemoval, "a failed file delete keeps the like").toContain(
    "void handleRemoveLocal(local?.id ?? track.id, fileName).then((removed) => {",
  );
  expect(likedRemoval).toContain("if (removed) unlikeWithAliases(track.id);");

  const current = handlerBlock("handleRemoveCurrent");
  expect(current).toContain("isVideoTrack(track)");
  expect(current).toContain("void handleRemoveLocal(onDisk.id, onDisk.fileName);");
  expect(current).toContain("setVideoDockOpen(false)");
});

function state(partial: Partial<LibraryState>): LibraryState {
  return { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [], ...partial };
}

test("purgeTracksFromLibrary removes file, catalog and legacy aliases while keeping unrelated records", () => {
  const aliases = ["file-1", "catalog-1", "disk-legacy.mp3", "download-legacy-id"];
  const base = state({
    likedIds: [...aliases, "keep-liked"],
    externalTracks: [
      {
        id: "catalog-1",
        source: "youtube",
        title: "Remove",
        artist: "Artist",
        album: "Album",
        duration: 1,
        cover: "",
        videoId: "video-1",
        externalUrl: "https://www.youtube.com/watch?v=video-1",
      },
      {
        id: "keep-external",
        source: "spotify",
        title: "Keep",
        artist: "Artist",
        album: "Album",
        duration: 1,
        cover: "",
        externalUrl: "https://open.spotify.com/track/keep",
        previewUrl: null,
      },
    ],
    playlists: [
      {
        id: "p1",
        name: "First",
        trackIds: [...aliases, "keep-track"],
        importedTracks: [
          {
            id: "catalog-1",
            source: "spotify",
            title: "Remove",
            artist: "Artist",
            album: "Album",
            duration: 1,
            cover: "",
          },
          {
            id: "imported-file",
            source: "spotify",
            title: "Remove",
            artist: "Artist",
            album: "Album",
            duration: 1,
            cover: "",
            localTrackId: "file-1",
          },
          {
            id: "imported-legacy",
            source: "spotify",
            title: "Remove",
            artist: "Artist",
            album: "Album",
            duration: 1,
            cover: "",
            localTrackId: "disk-legacy.mp3",
          },
          {
            id: "imported-keep",
            source: "spotify",
            title: "Keep",
            artist: "Artist",
            album: "Album",
            duration: 1,
            cover: "",
            localTrackId: "unrelated",
          },
        ],
        createdAt: 1,
      },
    ],
  });

  const next = purgeTracksFromLibrary(base, aliases);

  expect(next.likedIds).toEqual(["keep-liked"]);
  expect(next.externalTracks.map((track) => track.id)).toEqual(["keep-external"]);
  expect(next.playlists[0]?.trackIds).toEqual(["keep-track"]);
  expect(next.playlists[0]?.importedTracks?.map((track) => track.id)).toEqual([
    "imported-keep",
  ]);
  expect(next.removedTrackIds).toEqual(aliases);
  // The input state is not mutated.
  expect(base.likedIds).toEqual([...aliases, "keep-liked"]);
});