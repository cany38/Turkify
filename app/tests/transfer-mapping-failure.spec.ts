import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("alignTrackIds does not record a mapping when the metadata write fails", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-align-fail-"));
  const req = createRequire(path.join(process.cwd(), "package.json"));
  const trackMetaPath = req.resolve("./src/lib/track-meta.ts");
  const transferPath = req.resolve("./src/lib/transfer.ts");
  const trackMeta = req(trackMetaPath) as typeof import("../src/lib/track-meta");
  const originalUpdate = (trackMeta as { updateTrackMetaEntry?: unknown }).updateTrackMetaEntry;
  const originalSave = trackMeta.saveTrackMetaEntry;
  try {
    await fs.writeFile(
      path.join(dir, ".turkify-meta.json"),
      JSON.stringify({
        "song.mp3": { title: "Song", artist: "A", album: "", libraryId: "old-lib", updatedAt: 1 },
      }),
      "utf8",
    );
    // Simulate a metadata write failure without depending on filesystem
    // permissions or platform-specific rename behaviour.
    (trackMeta as { updateTrackMetaEntry?: unknown }).updateTrackMetaEntry = async () => false;
    (trackMeta as { saveTrackMetaEntry?: unknown }).saveTrackMetaEntry = async () => false;
    delete req.cache[transferPath];
    const { alignTrackIds } = req(transferPath) as typeof import("../src/lib/transfer");

    const mapping = await alignTrackIds([{ fileName: "song.mp3", libraryId: "new-lib" }], dir);
    expect(mapping).toEqual({});
    const meta = JSON.parse(await fs.readFile(path.join(dir, ".turkify-meta.json"), "utf8"));
    expect(meta["song.mp3"].libraryId).toBe("old-lib");
  } finally {
    (trackMeta as { updateTrackMetaEntry?: unknown }).updateTrackMetaEntry = originalUpdate;
    (trackMeta as { saveTrackMetaEntry?: unknown }).saveTrackMetaEntry = originalSave;
    delete req.cache[transferPath];
    await fs.rm(dir, { recursive: true, force: true });
  }
});