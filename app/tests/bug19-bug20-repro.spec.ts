import { test, expect } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Resolved before the first project import: MUSICS_DIR is computed at module
// load, so the route and track-meta must load only after this is in place.
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bug19-20-data-"));
process.env.TURKIFY_DATA_DIR = DATA_DIR;
const MUSIC_DIR = path.join(DATA_DIR, "Musics");

function makeDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("BUG-19 read error is not mistaken for missing file (EISDIR keeps ok=false)", async () => {
  const { readTrackMetaRaw } = await import("../src/lib/track-meta");
  const dir = makeDir("bug19-meta-");
  // .turkify-meta.json as a DIRECTORY: readFile throws EISDIR (stands in for
  // EBUSY/EPERM/EACCES lock errors that are hard to force deterministically).
  fs.mkdirSync(path.join(dir, ".turkify-meta.json"));
  const raw = await readTrackMetaRaw(dir);
  expect(raw.ok).toBe(false);
});

test("BUG-19 unreadable meta keeps cover evidence on prune", async () => {
  const { pruneOrphanedTrackData } = await import("../src/lib/track-meta");
  const dir = makeDir("bug19-prune-");
  fs.mkdirSync(path.join(dir, ".turkify-meta.json"));
  fs.writeFileSync(path.join(dir, "Song.m4a"), "audio-bytes");
  const cover = path.join(dir, "Song (2).jpg");
  fs.writeFileSync(cover, "cover-bytes");
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(cover, old, old);
  const result = await pruneOrphanedTrackData(dir);
  expect(fs.existsSync(cover)).toBe(true);
  expect(result.removedCovers).toBe(0);
});

test("BUG-19 malformed meta keeps cover evidence on prune", async () => {
  const { pruneOrphanedTrackData } = await import("../src/lib/track-meta");
  const dir = makeDir("bug19-malformed-");
  fs.writeFileSync(path.join(dir, ".turkify-meta.json"), "{not-json");
  fs.writeFileSync(path.join(dir, "Song.m4a"), "audio-bytes");
  const cover = path.join(dir, "Song (2).jpg");
  fs.writeFileSync(cover, "cover-bytes");
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(cover, old, old);
  const result = await pruneOrphanedTrackData(dir);
  expect(fs.existsSync(cover)).toBe(true);
  expect(result.removedCovers).toBe(0);
});

test("BUG-20 GET /api/media/list answers when the info file cannot be written", async () => {
  const metaPath = path.join(MUSIC_DIR, ".turkify-meta.json");
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
  // Proven-source record without a libraryId: ensureTrackLibraryIds must
  // write here, so an unwritable file makes the write path throw.
  fs.writeFileSync(
    metaPath,
    JSON.stringify({
      "Song.m4a": {
        title: "S",
        artist: "A",
        album: "",
        origin: "youtube",
        externalId: "youtube-abc",
        updatedAt: 1,
      },
    }),
  );
  try {
    fs.chmodSync(metaPath, 0o444);
    fs.chmodSync(MUSIC_DIR, 0o555);
    const { GET } = await import("../src/app/api/media/list/route");
    let status = 0;
    let failed: unknown = null;
    try {
      const res = await GET();
      status = res.status;
    } catch (err) {
      // An unguarded rejection is exactly what Next turns into a 500.
      failed = err;
    }
    expect(failed).toBeNull();
    expect(status).toBe(200);
  } finally {
    fs.chmodSync(MUSIC_DIR, 0o755);
    fs.chmodSync(metaPath, 0o644);
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
});
