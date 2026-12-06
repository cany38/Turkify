import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  TRANSFER_MAX_AUDIO_BYTES,
  TRANSFER_MAX_VIDEO_BYTES,
  createTransferArchiveStream,
  planTransferArchive,
} from "../src/lib/transfer-archive";

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

test("archive media limits match the phone importer in both directions", () => {
  const phoneLimit = 1024 * 1024 * 1024;
  expect(TRANSFER_MAX_AUDIO_BYTES).toBe(phoneLimit);
  expect(TRANSFER_MAX_VIDEO_BYTES).toBe(phoneLimit);
});

test("manifest library follows freshly assigned library ids and hides", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-archive-map-"));
  try {
    fs.writeFileSync(path.join(dir, "song.m4a"), Buffer.alloc(64, 1));
    fs.writeFileSync(path.join(dir, "hidden.m4a"), Buffer.alloc(64, 2));
    fs.writeFileSync(path.join(dir, ".turkify-meta.json"), JSON.stringify({
      "song.m4a": {
        title: "Song",
        artist: "A",
        album: "",
        origin: "youtube",
        externalId: "youtube-song",
        updatedAt: 1,
      },
      "hidden.m4a": {
        title: "Hidden",
        artist: "A",
        album: "",
        origin: "youtube",
        externalId: "youtube-hidden",
        updatedAt: 1,
      },
    }));
    fs.writeFileSync(path.join(dir, ".turkify-library.json"), JSON.stringify({
      version: 1,
      likedIds: ["disk-song.m4a"],
      playlists: [{
        id: "p1",
        name: "List",
        createdAt: 1,
        trackIds: ["disk-song.m4a", "disk-hidden.m4a"],
      }],
      removedTrackIds: ["disk-hidden.m4a"],
      externalTracks: [],
    }));

    const plan = await planTransferArchive(dir, []);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, ".turkify-meta.json"), "utf8"));
    const songId = `download-${meta["song.m4a"].libraryId}`;
    const hiddenId = `download-${meta["hidden.m4a"].libraryId}`;

    expect(meta["song.m4a"].libraryId).toBeTruthy();
    expect(meta["hidden.m4a"].libraryId).toBeTruthy();
    // The hidden track is filtered after the library remap, not before.
    expect(plan.tracks.map((track) => track.fileName)).toEqual(["song.m4a"]);
    expect(plan.library?.likedIds).toEqual([songId]);
    expect(plan.library?.removedTrackIds).toEqual([hiddenId]);
    expect(plan.library?.playlists[0].trackIds).toEqual([songId, hiddenId]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("manifest library also follows previous file names and library ids", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-archive-prev-"));
  try {
    fs.writeFileSync(path.join(dir, "current.m4a"), Buffer.alloc(64, 1));
    fs.writeFileSync(path.join(dir, ".turkify-meta.json"), JSON.stringify({
      "current.m4a": {
        title: "Current",
        artist: "A",
        album: "",
        libraryId: "lib-current",
        previousFileNames: ["old-name.m4a"],
        previousLibraryIds: ["lib-old"],
        updatedAt: 1,
      },
    }));
    fs.writeFileSync(path.join(dir, ".turkify-library.json"), JSON.stringify({
      version: 1,
      likedIds: ["disk-old-name.m4a", "download-lib-old"],
      playlists: [],
      removedTrackIds: [],
      externalTracks: [],
    }));

    const plan = await planTransferArchive(dir, []);
    expect(plan.library?.likedIds).toEqual(["download-lib-current"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("archive stream fails when a planned file shrinks before open", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-archive-short-"));
  try {
    const file = path.join(dir, "song.m4a");
    fs.writeFileSync(file, Buffer.alloc(1000, 1));
    const plan = await planTransferArchive(dir, []);
    fs.truncateSync(file, 400);

    const { stream } = createTransferArchiveStream(plan, {});
    await expect(collect(stream)).rejects.toThrow();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("archive stream fails when a planned file is replaced at the same size", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-archive-replaced-"));
  try {
    const file = path.join(dir, "song.m4a");
    fs.writeFileSync(file, Buffer.alloc(1000, 1));
    const plan = await planTransferArchive(dir, []);
    fs.writeFileSync(file, Buffer.alloc(1000, 2));
    fs.utimesSync(file, new Date(1000), new Date(1000));

    const { stream } = createTransferArchiveStream(plan, {});
    await expect(collect(stream)).rejects.toThrow();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});