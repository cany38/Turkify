import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { purgeTracksFromLibrary } from "../src/lib/library-merge";
import type { LibraryState, Playlist } from "../src/lib/types";

const appSource = fs.readFileSync(
  path.join(process.cwd(), "src", "components", "turkify-app.tsx"),
  "utf8",
);

/** The useCallback block, so one handler cannot satisfy another's assertions. */
function handlerBlock(name: string): string {
  const marker = `const ${name} = useCallback(`;
  const start = appSource.indexOf(marker);
  expect(start, `${name} is defined`).toBeGreaterThan(-1);
  const open = appSource.indexOf("(", start);
  let depth = 0;
  for (let index = open; index < appSource.length; index++) {
    if (appSource[index] === "(") depth++;
    else if (appSource[index] === ")") {
      depth--;
      if (depth === 0) return appSource.slice(start, index + 1);
    }
  }
  throw new Error(`${name} block did not close`);
}

for (const name of [
  "handleRemoveLocal",
  "handleRemoveTrack",
  "handleRemoveLiked",
  "handleRemoveCurrent",
]) {
  test(`${name} collects every alias and purges the library`, () => {
    const block = handlerBlock(name);
    expect(block).toContain("collectTrackAliases(");
    expect(block).toContain("purgeTrackEverywhere(");
  });
}

test("video removals drop every queue alias and recent-download memory", () => {
  for (const name of [
    "handleRemoveLocal",
    "handleRemoveTrack",
    "handleRemoveLiked",
    "handleRemoveCurrent",
  ]) {
    const block = handlerBlock(name);
    expect(block, name).toContain("for (const id of aliases) player.removeTrack(id);");
    expect(block, name).toContain("removeRecentAliases(aliases);");
  }
  for (const name of ["handleRemoveTrack", "handleRemoveLiked", "handleRemoveCurrent"]) {
    expect(handlerBlock(name), name).toContain("isVideoTrack(track)");
  }
});

function list(id: string, trackIds: string[], extra: Partial<Playlist> = {}): Playlist {
  return { id, name: id, trackIds, createdAt: 1, ...extra };
}

function state(partial: Partial<LibraryState>): LibraryState {
  return { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [], ...partial };
}

test("phase 3C purge removes file, catalog and legacy aliases from every library surface", () => {
  const fileId = "local-file-1";
  const catalogId = "spotify-track-1";
  const diskAlias = "disk-song.mp3";
  const downloadAlias = "download-library-1";
  const aliases = [fileId, catalogId, diskAlias, downloadAlias];
  const removedExternal = {
    id: catalogId,
    source: "spotify" as const,
    title: "Removed",
    artist: "Artist",
    album: "Album",
    duration: 1,
    cover: "",
    externalUrl: "https://open.spotify.com/track/removed",
    previewUrl: null,
  };
  const keepExternal = {
    ...removedExternal,
    id: "external-keep",
    title: "Keep",
    externalUrl: "https://open.spotify.com/track/keep",
  };
  const importedKeep = {
    id: "imported-keep",
    source: "spotify" as const,
    title: "Keep",
    artist: "Artist",
    album: "Album",
    duration: 1,
    cover: "",
    localTrackId: "other",
  };
  const base = state({
    likedIds: [...aliases, "keep-liked"],
    externalTracks: [removedExternal, keepExternal],
    playlists: [
      list("p1", [...aliases, "keep-track"], {
        importedTracks: [
          { ...importedKeep, id: "imported-file", localTrackId: fileId },
          { ...importedKeep, id: "imported-disk", localTrackId: diskAlias },
          { ...importedKeep, id: catalogId, localTrackId: "other" },
          importedKeep,
        ],
      }),
      list("p2", ["keep-track"], {
        importedTracks: [{ ...importedKeep, id: "imported-other" }],
      }),
    ],
    removedTrackIds: ["existing"],
  });

  const next = purgeTracksFromLibrary(base, aliases);

  expect(next.likedIds).toEqual(["keep-liked"]);
  expect(next.externalTracks.map((track) => track.id)).toEqual(["external-keep"]);
  expect(next.playlists[0].trackIds).toEqual(["keep-track"]);
  expect(next.playlists[0].importedTracks?.map((track) => track.id)).toEqual([
    "imported-keep",
  ]);
  expect(next.playlists[1]).toEqual(base.playlists[1]);
  expect(next.removedTrackIds).toEqual(["existing", ...aliases]);
  // The input is not mutated.
  expect(base.likedIds).toEqual([...aliases, "keep-liked"]);
});