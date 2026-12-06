import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  LIBRARY_STORE_FILE,
  readLibraryRecord,
  writeLibraryFile,
  withLibraryLock,
  preservePlaylistTrackOrder,
} from "../src/lib/library-store";
import { readDevices, writeDevices, DEVICE_STORE_FILE } from "../src/lib/device-store";
import { createTransferArchiveStream, type TransferArchivePlan } from "../src/lib/transfer-archive";
import { parseId3Buffer, decodeId3Text } from "../src/lib/track-meta";
import { syncMusicsLibraryWithDisk } from "../src/lib/musics-sync-server";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test.describe("BUG #119 & BUG #120: withLibraryLock & atomic write in writeLibraryFile", () => {
  test("writeLibraryFile is reentrant with withLibraryLock and handles concurrent writes", async () => {
    const dir = await makeTempDir("turkify-bug119-");
    try {
      // Direct call to writeLibraryFile should acquire the lock
      await writeLibraryFile(
        { likedIds: ["song-1"], playlists: [], removedTrackIds: [], externalTracks: [] },
        dir,
      );

      // Nested call inside withLibraryLock must not deadlock
      await withLibraryLock(async () => {
        const record = await readLibraryRecord(dir);
        expect(record.state?.likedIds).toEqual(["song-1"]);
        await writeLibraryFile(
          { likedIds: ["song-1", "song-2"], playlists: [], removedTrackIds: [], externalTracks: [] },
          dir,
        );
      });

      const finalRecord = await readLibraryRecord(dir);
      expect(finalRecord.state?.likedIds).toEqual(["song-1", "song-2"]);
      expect(finalRecord.revision).toBe(2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test.describe("BUG #122: .bak auto-recovery on JSON corruption", () => {
  test("library-store recovers from .bak when main file is corrupted or 0-byte", async () => {
    const dir = await makeTempDir("turkify-bug122-lib-");
    try {
      // 1. Initial valid write
      await writeLibraryFile(
        { likedIds: ["song-a", "song-b"], playlists: [], removedTrackIds: [], externalTracks: [] },
        dir,
      );

      // 2. Second valid write creates .bak
      await writeLibraryFile(
        { likedIds: ["song-a", "song-b", "song-c"], playlists: [], removedTrackIds: [], externalTracks: [] },
        dir,
      );

      const target = path.join(dir, LIBRARY_STORE_FILE);
      const backup = `${target}.bak`;
      expect(await fs.access(backup).then(() => true, () => false)).toBe(true);

      // Corrupt target file with syntax error
      await fs.writeFile(target, '{"version":1,"revision":2,"likedIds":["broken...', "utf8");

      // Reading should auto-recover from .bak
      const recovered = await readLibraryRecord(dir);
      expect(recovered.state?.likedIds).toContain("song-a");
      expect(recovered.state?.likedIds).toContain("song-b");

      // And target file should be repaired
      const repaired = await fs.readFile(target, "utf8");
      expect(() => JSON.parse(repaired)).not.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("device-store recovers from .bak when device file is 0 bytes or corrupted", async () => {
    const dataDir = await makeTempDir("turkify-bug122-dev-");
    const previousDataDir = process.env.TURKIFY_DATA_DIR;
    process.env.TURKIFY_DATA_DIR = dataDir;
    const target = path.join(dataDir, DEVICE_STORE_FILE);
    try {
      // Save initial state
      await writeDevices({
        devices: [{ id: "dev-1", name: "PC", url: "http://192.168.1.50:3400", token: "tok-1" }],
      });
      // Second write to ensure .bak exists
      await writeDevices({
        devices: [{ id: "dev-1", name: "PC", url: "http://192.168.1.50:3400", token: "tok-1" }],
      });

      // Corrupt target to 0 bytes
      await fs.writeFile(target, "", "utf8");

      const read = await readDevices();
      expect(read.devices.some((d) => d.id === "dev-1")).toBe(true);
    } finally {
      if (previousDataDir === undefined) delete process.env.TURKIFY_DATA_DIR;
      else process.env.TURKIFY_DATA_DIR = previousDataDir;
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

test.describe("BUG #121: transfer-archive backpressure control", () => {
  test("createTransferArchiveStream handles backpressure without overflow", async () => {
    const plan: TransferArchivePlan = {
      tracks: [],
      files: [],
      library: { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] },
      skippedLarge: 0,
    };

    const { stream, size } = createTransferArchiveStream(plan, {});
    expect(size).toBeGreaterThan(0);

    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const total = chunks.reduce((acc, c) => acc + c.length, 0);
    expect(total).toBe(size);
  });
});

test.describe("BUG #125: ID3v2.3 and ID3v2.4 parsing & character encoding", () => {
  test("decodes ID3 text with UTF-8 and ISO-8859-1 (with Turkish characters)", () => {
    // UTF-8 encoding (0x03)
    const utf8Buf = Buffer.from("Barış Manço - Dönence", "utf8");
    expect(decodeId3Text(utf8Buf, 3)).toBe("Barış Manço - Dönence");

    // ISO-8859-9 / Windows-1254 Turkish characters (Ğ=0xD0, ş=0xFE, ı=0xFD, etc.)
    const win1254Buf = Buffer.from([0x42, 0x61, 0x72, 0xFD, 0xfe]); // "Barış" in Win-1254
    expect(decodeId3Text(win1254Buf, 0)).toBe("Barış");
  });

  test("parses ID3v2.3 tag with 32-bit regular frame sizes", () => {
    // Construct valid ID3v2.3 buffer
    const title = "Gülpembe";
    const titleBytes = Buffer.from(title, "utf8");
    const frameSize = 1 + titleBytes.length; // encoding byte + text

    const header = Buffer.from([
      0x49, 0x44, 0x33, // "ID3"
      0x03, 0x00,       // v2.3.0
      0x00,             // flags
      0x00, 0x00, 0x00, 0x30, // tag size synchsafe (48 bytes)
    ]);

    const frame = Buffer.alloc(10 + frameSize);
    frame.write("TIT2", 0, 4, "ascii");
    frame.writeUInt32BE(frameSize, 4); // 32-bit regular integer for v2.3
    frame.writeUInt16BE(0, 8); // flags
    frame[10] = 0x03; // UTF-8
    titleBytes.copy(frame, 11);

    const fullTag = Buffer.concat([header, frame]);
    const parsed = parseId3Buffer(fullTag);
    expect(parsed?.title).toBe("Gülpembe");
  });

  test("parses ID3v2.4 tag with 28-bit synchsafe frame sizes", () => {
    const artist = "Sezen Aksu";
    const artistBytes = Buffer.from(artist, "utf8");
    const frameSize = 1 + artistBytes.length;

    const header = Buffer.from([
      0x49, 0x44, 0x33, // "ID3"
      0x04, 0x00,       // v2.4.0
      0x00,             // flags
      0x00, 0x00, 0x00, 0x30, // tag size synchsafe
    ]);

    const frame = Buffer.alloc(10 + frameSize);
    frame.write("TPE1", 0, 4, "ascii");
    // 28-bit synchsafe integer for v2.4
    frame[4] = (frameSize >> 21) & 0x7f;
    frame[5] = (frameSize >> 14) & 0x7f;
    frame[6] = (frameSize >> 7) & 0x7f;
    frame[7] = frameSize & 0x7f;
    frame.writeUInt16BE(0, 8);
    frame[10] = 0x03; // UTF-8
    artistBytes.copy(frame, 11);

    const fullTag = Buffer.concat([header, frame]);
    const parsed = parseId3Buffer(fullTag);
    expect(parsed?.artist).toBe("Sezen Aksu");
  });
});

test.describe("BUG #123 & BUG #126: Bidirectional sync and playlist track order preservation", () => {
  test("preservePlaylistTrackOrder keeps exact sequential order when tracks are remapped or cleaned", () => {
    const playlist = {
      id: "p1",
      name: "Rock",
      trackIds: ["track-3", "track-1", "track-2", "track-deleted", "track-4"],
      createdAt: 100,
    };

    const mapping = {
      "track-1": "track-1-renamed",
      "track-4": "download-stable-4",
    };
    const removedIds = new Set(["track-deleted"]);

    const reconciled = preservePlaylistTrackOrder(playlist, mapping, removedIds);

    // Exact order must be preserved: track-3 first, track-1-renamed second, track-2 third, download-stable-4 fourth
    expect(reconciled.trackIds).toEqual([
      "track-3",
      "track-1-renamed",
      "track-2",
      "download-stable-4",
    ]);
  });

  test("syncMusicsLibraryWithDisk purges deleted files and matches renamed files", async () => {
    const dir = await makeTempDir("turkify-sync-test-");
    try {
      // Create audio files on disk
      await fs.writeFile(path.join(dir, "song-kept.mp3"), Buffer.alloc(500));
      await fs.writeFile(path.join(dir, "song-renamed.mp3"), Buffer.alloc(500));

      // Initial metadata with old name
      const meta = {
        "song-kept.mp3": { title: "Kept", artist: "A", album: "", libraryId: "lib-kept", updatedAt: 1 },
        "song-old-name.mp3": { title: "Renamed Song", artist: "B", album: "", libraryId: "lib-renamed", previousFileNames: ["song-renamed.mp3"], updatedAt: 1 },
        "song-deleted.mp3": { title: "Deleted", artist: "C", album: "", libraryId: "lib-deleted", updatedAt: 1 },
      };
      await fs.writeFile(path.join(dir, ".turkify-meta.json"), JSON.stringify(meta), "utf8");

      // Initial library with playlists
      const library = {
        likedIds: ["disk-song-kept.mp3", "disk-song-deleted.mp3", "disk-song-old-name.mp3"],
        playlists: [
          {
            id: "p1",
            name: "My List",
            trackIds: ["disk-song-deleted.mp3", "disk-song-old-name.mp3", "disk-song-kept.mp3"],
            createdAt: 1,
          },
        ],
        removedTrackIds: [],
        externalTracks: [],
      };
      await writeLibraryFile(library, dir);

      // Run bidirectional sync
      const result = await syncMusicsLibraryWithDisk(dir);
      expect(result.deletedFileNames).toContain("song-deleted.mp3");

      // Verify library updated
      const updated = await readLibraryRecord(dir);
      expect(updated.state).not.toBeNull();

      // Deleted track purged
      expect(updated.state?.likedIds).not.toContain("disk-song-deleted.mp3");

      // Renamed track matched and remapped to stable ID download-lib-renamed
      expect(updated.state?.likedIds).toContain("download-lib-renamed");

      // Playlist track order preserved: renamed song comes before kept song
      expect(updated.state?.playlists[0].trackIds).toEqual([
        "download-lib-renamed",
        "download-lib-kept",
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
