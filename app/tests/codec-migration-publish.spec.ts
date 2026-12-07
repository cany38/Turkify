import { expect, test } from "@playwright/test";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  CODEC_MIGRATION_FILE,
  createCodecMigrationService,
  legacyNamesFor,
  readCodecMigrationLegacyNames,
} from "../src/lib/codec-migration";
import { readTrackMetaRaw, writeTrackMeta } from "../src/lib/track-meta";

const LIBRARY_ID = "b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a101";
const FILE_NAME = "Kaybolan Yillar.mp3";
const REPLACEMENT = "Kaybolan Yillar.opus";
const META = {
  title: "Kaybolan Yıllar",
  artist: "Sezen Aksu",
  album: "Album",
  origin: "youtube" as const,
  externalId: "youtube-abc123",
  libraryId: LIBRARY_ID,
  updatedAt: 1,
};

async function inspect(filePath: string): Promise<{ codec: string; ext: string }> {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error("not a file");
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mp3") return { codec: "mp3", ext };
  if (ext === ".opus") return { codec: "opus", ext };
  throw new Error("unsupported");
}

test("a file that appears at the chosen replacement name is never overwritten", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-claim-"));
  await fs.writeFile(path.join(dir, FILE_NAME), "old audio");
  await writeTrackMeta({ [FILE_NAME]: META }, dir);

  let downloaded = false;
  const service = createCodecMigrationService({
    musicsDir: dir,
    download: async ({ outputDir }) => {
      const target = path.join(outputDir, "replacement.opus");
      await fs.writeFile(target, Buffer.alloc(2048, 1));
      downloaded = true;
      return target;
    },
    inspect,
    // The first state write after the download records the chosen name. A
    // user file lands on that name right then, before the publish.
    now: () => {
      if (downloaded) {
        downloaded = false;
        fsSync.writeFileSync(path.join(dir, REPLACEMENT), "user file");
      }
      return Date.now();
    },
  });

  const job = await service.start("opus");
  const finished = await service.run(job.id);

  expect(finished.tracks[0].state).toBe("completed");
  expect(finished.tracks[0].replacementFileName).toBe("Kaybolan Yillar (2).opus");
  expect(await fs.readFile(path.join(dir, REPLACEMENT), "utf8")).toBe("user file");
  expect((await fs.stat(path.join(dir, "Kaybolan Yillar (2).opus"))).size).toBe(2048);
  await expect(fs.stat(path.join(dir, FILE_NAME))).rejects.toThrow();
  const { record } = await readTrackMetaRaw(dir);
  expect((record["Kaybolan Yillar (2).opus"] as { libraryId?: string }).libraryId).toBe(LIBRARY_ID);
  expect(record[REPLACEMENT]).toBeUndefined();
});

test("a retried track whose metadata already moved finishes cleanup instead of skipping", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-committed-retry-"));
  const jobId = "b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a102";
  await fs.writeFile(path.join(dir, FILE_NAME), "old audio");
  await fs.writeFile(path.join(dir, REPLACEMENT), Buffer.alloc(2048, 1));
  await writeTrackMeta(
    { [REPLACEMENT]: { ...META, previousFileNames: [FILE_NAME] } },
    dir,
  );
  // The state write after the metadata commit failed, so the run loop marked
  // the track failed; a retry turns it back into `pending`.
  await fs.writeFile(
    path.join(dir, CODEC_MIGRATION_FILE),
    JSON.stringify({
      version: 1,
      id: jobId,
      format: "opus",
      state: "completed",
      createdAt: 1,
      updatedAt: 1,
      tracks: [
        {
          libraryId: LIBRARY_ID,
          title: META.title,
          origin: "youtube",
          externalId: META.externalId,
          oldFileName: FILE_NAME,
          replacementFileName: REPLACEMENT,
          state: "failed",
          error: { libraryId: LIBRARY_ID, title: META.title, code: "download_failed", message: "x" },
        },
      ],
    }),
  );

  let downloads = 0;
  const service = createCodecMigrationService({
    musicsDir: dir,
    download: async ({ outputDir }) => {
      downloads += 1;
      const target = path.join(outputDir, "replacement.opus");
      await fs.writeFile(target, Buffer.alloc(2048, 2));
      return target;
    },
    inspect,
  });

  await service.retry(jobId);
  const finished = await service.run(jobId);

  expect(downloads).toBe(0);
  expect(finished.tracks[0].state).toBe("completed");
  expect((await fs.stat(path.join(dir, REPLACEMENT))).size).toBe(2048);
  await expect(fs.stat(path.join(dir, FILE_NAME))).rejects.toThrow();
});

test("legacy name lookups ignore inherited Object members", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-legacy-"));
  await fs.writeFile(
    path.join(dir, CODEC_MIGRATION_FILE),
    JSON.stringify({
      version: 1,
      id: "b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a103",
      format: "opus",
      state: "completed",
      createdAt: 1,
      updatedAt: 1,
      tracks: [
        {
          libraryId: "constructor",
          title: "T",
          origin: "youtube",
          externalId: "youtube-x",
          oldFileName: "a.mp3",
          replacementFileName: "a.opus",
          state: "completed",
        },
      ],
    }),
  );

  const names = await readCodecMigrationLegacyNames(dir);
  expect(legacyNamesFor(names, "constructor")).toEqual(["a.mp3"]);
  expect(legacyNamesFor(names, "toString")).toEqual([]);
  expect(legacyNamesFor(names, "hasOwnProperty")).toEqual([]);

  const empty = await readCodecMigrationLegacyNames(path.join(dir, "missing"));
  expect(legacyNamesFor(empty, "constructor")).toEqual([]);
  expect(() => [...legacyNamesFor(empty, "valueOf")]).not.toThrow();
});
