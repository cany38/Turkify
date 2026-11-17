import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  remapLibraryState,
  resolveTrackLikeState,
  stableDownloadTrackId,
} from "../src/lib/library-identity";
import {
  ensureTrackLibraryIds,
  readTrackMeta,
  TRACK_META_FILE,
} from "../src/lib/track-meta";

test("downloaded track identity does not contain its filename or codec", () => {
  expect(stableDownloadTrackId("copy-123")).toBe("download-copy-123");
});

test("likes and playlist memberships move to a stable download ID", () => {
  const result = remapLibraryState(
    {
      likedIds: ["disk-song.m4a", "library-demo"],
      playlists: [
        {
          id: "playlist-1",
          name: "Mix",
          trackIds: ["disk-song.m4a", "library-demo"],
          createdAt: 1,
        },
      ],
      removedTrackIds: ["disk-song.m4a"],
      externalTracks: [],
    },
    { "disk-song.m4a": "download-copy-123" },
  );

  expect(result.likedIds).toEqual(["download-copy-123", "library-demo"]);
  expect(result.playlists[0]?.trackIds).toEqual([
    "download-copy-123",
    "library-demo",
  ]);
  expect(result.removedTrackIds).toEqual(["download-copy-123"]);
});

test("remapping deduplicates only IDs that now represent the same entry", () => {
  const result = remapLibraryState(
    {
      likedIds: ["disk-song.m4a", "download-copy-123"],
      playlists: [
        {
          id: "playlist-1",
          name: "Mix",
          trackIds: ["disk-song.m4a", "download-copy-123", "download-copy-456"],
          createdAt: 1,
        },
      ],
      removedTrackIds: [],
      externalTracks: [],
    },
    { "disk-song.m4a": "download-copy-123" },
  );

  expect(result.likedIds).toEqual(["download-copy-123"]);
  expect(result.playlists[0]?.trackIds).toEqual([
    "download-copy-123",
    "download-copy-456",
  ]);
});

test("downloaded local rows use the external like identity when available", () => {
  expect(
    resolveTrackLikeState(["youtube-kick-back"], {
      id: "download-copy-123",
      externalId: "youtube-kick-back",
    }),
  ).toEqual({ id: "youtube-kick-back", liked: true });
  expect(
    resolveTrackLikeState(["download-copy-123"], {
      id: "download-copy-123",
      externalId: "youtube-kick-back",
    }),
  ).toEqual({ id: "download-copy-123", liked: true });
  expect(
    resolveTrackLikeState([], {
      id: "download-copy-123",
      externalId: "youtube-kick-back",
    }),
  ).toEqual({ id: "youtube-kick-back", liked: false });
});

test("assigns distinct stable IDs only to provenance-tracked downloads", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-identity-"));
  try {
    await fs.writeFile(
      path.join(dir, TRACK_META_FILE),
      JSON.stringify({
        "copy-a.m4a": {
          title: "Copy A",
          artist: "Artist",
          album: "Album",
          origin: "youtube",
          externalId: "youtube-abc123",
          updatedAt: 1,
        },
        "copy-b.m4a": {
          title: "Copy B",
          artist: "Artist",
          album: "Album",
          origin: "youtube",
          externalId: "youtube-abc123",
          updatedAt: 2,
        },
        "manual.mp3": {
          title: "Manual",
          artist: "",
          album: "",
          updatedAt: 3,
        },
        "existing.m4a": {
          title: "Existing",
          artist: "Artist",
          album: "Album",
          origin: "spotify",
          externalId: "spotify-1234567890",
          libraryId: "keep-this-id",
          updatedAt: 4,
        },
      }),
      "utf8",
    );

    const ensured = await ensureTrackLibraryIds(dir);
    expect(ensured["copy-a.m4a"]?.libraryId).toMatch(/^[0-9a-f-]{36}$/);
    expect(ensured["copy-b.m4a"]?.libraryId).toMatch(/^[0-9a-f-]{36}$/);
    expect(ensured["copy-a.m4a"]?.libraryId).not.toBe(
      ensured["copy-b.m4a"]?.libraryId,
    );
    expect(ensured["manual.mp3"]?.libraryId).toBeUndefined();
    expect(ensured["existing.m4a"]?.libraryId).toBe("keep-this-id");
    expect((await readTrackMeta(dir))["copy-a.m4a"]?.libraryId).toBe(
      ensured["copy-a.m4a"]?.libraryId,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
