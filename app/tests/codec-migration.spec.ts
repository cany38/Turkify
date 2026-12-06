import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createCodecMigrationService, InvalidMigrationStateError, MigrationConflictError, CODEC_MIGRATION_FILE } from "../src/lib/codec-migration";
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

test("two concurrent starts produce one job and one conflict", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-start-"));
  await seed(dir);
  const first = makeService(dir, () => undefined);
  const second = makeService(dir, () => undefined);

  const results = await Promise.allSettled([first.start("opus"), second.start("opus")]);
  const accepted = results.filter((result) => result.status === "fulfilled");
  const conflicts = results.filter(
    (result) => result.status === "rejected" && result.reason instanceof MigrationConflictError,
  );
  expect(accepted).toHaveLength(1);
  expect(conflicts).toHaveLength(1);
});

test("metadata_committed never deletes the old audio when the replacement is missing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-y27-"));
  const jobId = "b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a002";
  const replacement = "Kaybolan Yillar.opus";
  await fs.writeFile(path.join(dir, FILE_NAME), "old audio");
  await writeTrackMeta(
    {
      [replacement]: {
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
  await fs.writeFile(
    path.join(dir, CODEC_MIGRATION_FILE),
    JSON.stringify({
      version: 1,
      id: jobId,
      format: "opus",
      state: "running",
      createdAt: 1,
      updatedAt: 1,
      tracks: [
        {
          libraryId: LIBRARY_ID,
          title: "Kaybolan Yıllar",
          origin: "youtube",
          externalId: "youtube-abc123",
          oldFileName: FILE_NAME,
          replacementFileName: replacement,
          state: "metadata_committed",
        },
      ],
    }),
  );

  const service = makeService(dir, () => undefined);
  const finished = await service.run(jobId);
  expect(finished.tracks[0].state).toBe("failed");
  expect(finished.tracks[0].error?.code).toBe("invalid_replacement");
  await expect(fs.stat(path.join(dir, FILE_NAME))).resolves.toBeDefined();
});

test("metadata_committed rejects a replacement with an invalid size and keeps the old audio", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-y27-size-"));
  const jobId = "b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a003";
  const replacement = "Kaybolan Yillar.opus";
  await fs.writeFile(path.join(dir, FILE_NAME), "old audio");
  await fs.writeFile(path.join(dir, replacement), Buffer.alloc(32));
  await writeTrackMeta(
    {
      [replacement]: {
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
  await fs.writeFile(
    path.join(dir, CODEC_MIGRATION_FILE),
    JSON.stringify({
      version: 1,
      id: jobId,
      format: "opus",
      state: "running",
      createdAt: 1,
      updatedAt: 1,
      tracks: [
        {
          libraryId: LIBRARY_ID,
          title: "Kaybolan Yıllar",
          origin: "youtube",
          externalId: "youtube-abc123",
          oldFileName: FILE_NAME,
          replacementFileName: replacement,
          state: "metadata_committed",
        },
      ],
    }),
  );

  const service = makeService(dir, () => undefined);
  const finished = await service.run(jobId);
  expect(finished.tracks[0].state).toBe("failed");
  expect(finished.tracks[0].error?.code).toBe("invalid_replacement");
  await expect(fs.stat(path.join(dir, FILE_NAME))).resolves.toBeDefined();
  await expect(fs.stat(path.join(dir, replacement))).resolves.toBeDefined();
});

test("a malicious job id or libraryId cannot recursively delete outside staging", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-traversal-"));
  const musics = path.join(root, "Musics");
  const outside = path.join(root, "outside");
  await fs.mkdir(musics);
  await fs.mkdir(outside);
  const sentinel = path.join(outside, "sentinel.txt");
  await fs.writeFile(sentinel, "keep");

  const writeJob = async (id: string, libraryId: string) => {
    await fs.writeFile(
      path.join(musics, CODEC_MIGRATION_FILE),
      JSON.stringify({
        version: 1,
        id,
        format: "opus",
        state: "running",
        createdAt: 1,
        updatedAt: 1,
        tracks: [
          {
            libraryId,
            title: "x",
            origin: "youtube",
            externalId: "youtube-x",
            oldFileName: "x.mp3",
            state: "pending",
          },
        ],
      }),
    );
  };

  const service = createCodecMigrationService({
    musicsDir: musics,
    download: async () => {
      throw new Error("not used");
    },
    inspect: async () => ({ codec: "mp3", ext: ".mp3" }),
  });

  await writeJob("../outside", LIBRARY_ID);
  await expect(service.getStatus()).rejects.toBeInstanceOf(InvalidMigrationStateError);
  await expect(service.run("../outside")).rejects.toBeInstanceOf(InvalidMigrationStateError);
  await expect(service.finish("../outside")).rejects.toBeInstanceOf(InvalidMigrationStateError);

  await writeJob("b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a004", "../../outside");
  await expect(service.getStatus()).rejects.toBeInstanceOf(InvalidMigrationStateError);
  await expect(service.dismiss("b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a004")).rejects.toBeInstanceOf(
    InvalidMigrationStateError,
  );
  expect(await fs.readFile(sentinel, "utf8")).toBe("keep");
});
