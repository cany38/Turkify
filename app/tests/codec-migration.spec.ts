import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createCodecMigrationService } from "../src/lib/codec-migration";
import { readTrackMetaRaw, writeTrackMeta } from "../src/lib/track-meta";

/**
 * A song the user removes from the library while a codec migration is running.
 *
 * The job's track list is captured once, at start. Without a check on the
 * record, the migration would still fetch a replacement for a song that is no
 * longer in the library - a needless download, and a red "failed" row for
 * something the user deleted on purpose.
 */

const LIBRARY_ID = "b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a001";
const FILE_NAME = "Kaybolan Yillar.mp3";

async function seed(dir: string): Promise<void> {
  await fs.writeFile(path.join(dir, FILE_NAME), "old audio");
  await writeTrackMeta(
    {
      [FILE_NAME]: {
        title: "Kaybolan Yıllar",
        artist: "Sezen Aksu",
        album: "Album",
        origin: "youtube",
        externalId: "youtube-abc123",
        libraryId: LIBRARY_ID,
        updatedAt: 1,
      },
    },
    dir,
  );
}

/** The real inspector reads the file, so a missing one throws as it does. */
async function inspect(filePath: string): Promise<{ codec: string; ext: string }> {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error("not a file");
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mp3") return { codec: "mp3", ext };
  if (ext === ".opus") return { codec: "opus", ext };
  throw new Error("unsupported");
}

function makeService(dir: string, onDownload: () => void) {
  return createCodecMigrationService({
    musicsDir: dir,
    download: async ({ outputDir }) => {
      onDownload();
      const target = path.join(outputDir, "replacement.opus");
      await fs.writeFile(target, Buffer.alloc(2048));
      return target;
    },
    inspect,
  });
}

test("a song removed from the library mid-migration is skipped, not re-downloaded", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-skip-"));
  await seed(dir);

  let downloads = 0;
  const service = makeService(dir, () => (downloads += 1));
  const job = await service.start("opus");
  expect(job.tracks).toHaveLength(1);

  // The user deletes the song while the run is in progress: file and record go.
  await fs.unlink(path.join(dir, FILE_NAME));
  await fs.writeFile(path.join(dir, ".turkify-meta.json"), "{}");

  const finished = await service.run(job.id);
  expect(downloads).toBe(0);
  expect(finished.tracks[0].state).toBe("skipped");
  expect(finished.failed).toBe(0);
  expect(finished.skipped).toBe(1);
});

test("a song whose record is gone is not re-downloaded even if the file remains", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-record-"));
  await seed(dir);

  let downloads = 0;
  const service = makeService(dir, () => (downloads += 1));
  const job = await service.start("opus");

  // Only the record is removed; the audio is still on disk.
  await fs.writeFile(path.join(dir, ".turkify-meta.json"), "{}");

  const finished = await service.run(job.id);
  expect(downloads).toBe(0);
  expect(finished.tracks[0].state).toBe("skipped");
});

test("a song still in the library is converted as before", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-ok-"));
  await seed(dir);

  let downloads = 0;
  const service = makeService(dir, () => (downloads += 1));
  const job = await service.start("opus");
  const finished = await service.run(job.id);

  expect(downloads).toBe(1);
  expect(finished.tracks[0].state).toBe("completed");
  expect(finished.succeeded).toBe(1);

  const { record } = await readTrackMetaRaw(dir);
  expect(record["Kaybolan Yillar.opus"]).toBeTruthy();
  expect(record[FILE_NAME]).toBeUndefined();
});
