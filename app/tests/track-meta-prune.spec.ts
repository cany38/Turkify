import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { TRACK_META_FILE, pruneOrphanedTrackData } from "../src/lib/track-meta";

/**
 * W1-06-A04: a transfer writes the meta record BEFORE renaming the audio into
 * Musics. A list read in that window used to see "record without file" and
 * delete the freshly written title/likes. A young record now survives; only
 * records older than the publish grace period are treated as orphans.
 */

let dir = "";

test.beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-prune-"));
});

test.afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function writeMeta(updatedAt: number): Promise<void> {
  const record = {
    "in flight.m4a": {
      title: "In flight",
      artist: "Someone",
      album: "",
      updatedAt,
    },
  };
  await fs.writeFile(path.join(dir, TRACK_META_FILE), JSON.stringify(record), "utf8");
}

async function readMeta(): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(path.join(dir, TRACK_META_FILE), "utf8")) as Record<string, unknown>;
}

test("a just-written record survives while its audio is still being published", async () => {
  await writeMeta(Date.now());
  const result = await pruneOrphanedTrackData(dir);
  expect(result.removedMeta).toBe(0);
  expect(Object.keys(await readMeta())).toContain("in flight.m4a");
});

test("an old record without audio is still pruned", async () => {
  await writeMeta(Date.now() - 10 * 60 * 1000);
  const result = await pruneOrphanedTrackData(dir);
  expect(result.removedMeta).toBe(1);
  expect(Object.keys(await readMeta())).not.toContain("in flight.m4a");
});
