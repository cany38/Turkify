import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { mergeLibraryStates, pendingTransfers, sweepPartials } from "../src/lib/transfer";
import { alignTrackIds } from "../src/lib/transfer";
import { saveTrackMetaEntry, readTrackMeta } from "../src/lib/track-meta";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) =>
      fs.rm(dir, { recursive: true, force: true }).catch(() => undefined),
    ),
  );
});

test("BUG-43: sweep keeps a real song whose name carries .part-", async () => {
  const dir = await makeTempDir("turkify-bug43-");
  await fs.writeFile(path.join(dir, "sevdigim.part-anisi.mp3"), "real song");
  await fs.writeFile(path.join(dir, "sarki.mp3.part-9999-12345678-1234-1234-1234-123456789012"), "half");
  await fs.writeFile(path.join(dir, "normal.mp3"), "whole");

  const removed = await sweepPartials(dir);
  const left = (await fs.readdir(dir)).sort();
  expect(removed).toBe(1);
  expect(left).toContain("sevdigim.part-anisi.mp3");
  expect(left).toContain("normal.mp3");
});

test("BUG-78: newest remote likes survive a full local list", () => {
  const local = Array.from({ length: 5000 }, (_, i) => `like-${String(i).padStart(4, "0")}`);
  const remote = Array.from({ length: 20 }, (_, i) => `pc-new-${String(i).padStart(2, "0")}`);
  const merged = mergeLibraryStates({ likedIds: local }, { likedIds: remote }, null, new Set());
  const ids = merged.likedIds as string[];
  expect(ids).toHaveLength(5000);
  expect(ids).toContain("pc-new-00");
  expect(ids).toContain("pc-new-19");
});

test("BUG-88a: twin with same externalId under another name is not queued", () => {
  // Source library carries the same song twice: once under the Windows
  // title-artist name, once under the APK random-hex name. The target holds
  // the title-artist file on disk but its meta record carries no externalId,
  // so localExternalIds does not contain the song.
  const remote = [
    { fileName: "Tarkan - Dudu.m4a", externalId: "youtube-xyz" },
    { fileName: "9f3a.m4a", externalId: "youtube-xyz" },
  ];
  const local = new Set(["tarkan - dudu.m4a"]);
  expect(pendingTransfers(remote, local)).toHaveLength(0);
});

test("BUG-88b: second remote copy cannot remap an already-claimed file", async () => {
  const dir = await makeTempDir("turkify-bug88-");
  await saveTrackMetaEntry(
    "9f3a.m4a",
    { title: "Dudu", artist: "Tarkan", album: "", libraryId: "lib-a", externalId: "youtube-xyz", updatedAt: 1 },
    dir,
  );
  const mapping = await alignTrackIds(
    [
      { fileName: "Tarkan - Dudu.m4a", libraryId: "lib-a", externalId: "youtube-xyz" },
      { fileName: "other.m4a", libraryId: "lib-b", externalId: "youtube-xyz" },
    ],
    dir,
  );
  expect(mapping).toEqual({});
  const meta = await readTrackMeta(dir);
  expect(meta["9f3a.m4a"]?.libraryId).toBe("lib-a");
});
