import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const EMPTY = { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] };

function purgeLibraryModules(): void {
  // A worker can run several test files. The route captures TURKIFY_DATA_DIR
  // at module load, so drop cached app modules before importing it.
  for (const key of Object.keys(require.cache ?? {})) {
    if (key.includes(`${path.sep}src${path.sep}`)) delete require.cache[key];
  }
}

test("a revisionless PUT cannot overwrite a valid empty server record", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-library-route-"));
  const previous = process.env.TURKIFY_DATA_DIR;
  process.env.TURKIFY_DATA_DIR = dataDir;
  try {
    purgeLibraryModules();
    const musics = path.join(dataDir, "Musics");
    await fs.mkdir(musics, { recursive: true });
    const { writeLibraryFile, readLibraryRecord } = await import("../src/lib/library-store");
    const { PUT } = await import("../src/app/api/library/route");
    await writeLibraryFile(EMPTY, musics);
    await writeLibraryFile(EMPTY, musics);

    for (const body of [
      { state: { ...EMPTY, likedIds: ["stale"] } },
      { state: { ...EMPTY, likedIds: ["stale"] }, baseRevision: null },
    ]) {
      const response = await PUT(
        new NextRequest("http://localhost/api/library", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      expect(response.status).toBe(409);
      const payload = await response.json();
      expect(payload.code).toBe("LIBRARY_BASE_REQUIRED");
      expect(payload.state).toEqual(EMPTY);
      expect(payload.exists).toBe(true);
    }

    const record = await readLibraryRecord(musics);
    expect(record.state).toEqual(EMPTY);
    expect(record.revision).toBe(2);
  } finally {
    if (previous === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = previous;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
