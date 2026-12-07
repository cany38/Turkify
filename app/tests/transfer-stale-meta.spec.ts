import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  reserveTransfer,
  startTransfer,
  transferJobs,
} from "../src/lib/transfer";
import { readTrackMeta, saveTrackMetaEntry } from "../src/lib/track-meta";

test("a stale metadata record without its audio does not suppress a transfer", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-transfer-stale-meta-"));
  const remote = [
    {
      fileName: "New Name.mp3",
      title: "New Name",
      artist: "Artist",
      externalId: "youtube-stale123",
    },
  ];
  const serve: typeof fetch = async (input) => {
    if (String(input).includes("/api/media/list")) {
      return new Response(JSON.stringify(remote), { status: 200 });
    }
    if (String(input).includes("/api/library") || String(input).includes("/api/device-keys")) {
      return new Response("no", { status: 404 });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
  };

  try {
    expect(
      await saveTrackMetaEntry(
        "ghost.mp3",
        { title: "Ghost", artist: "Artist", album: "Album", externalId: "youtube-stale123", updatedAt: 1 },
        dir,
      ),
    ).toBe(true);
    expect((await readTrackMeta(dir))["ghost.mp3"]).toBeTruthy();
    expect((await fs.readdir(dir)).sort()).toEqual([".turkify-meta.json"]);

    transferJobs.clear();
    const id = reserveTransfer("http://phone:3401");
    expect(id).not.toBeNull();
    const job = startTransfer(id!, "http://phone:3401", "tok", {
      musicsDir: dir,
      fetchImpl: serve,
    });
    await expect.poll(() => job.finishedAt, { timeout: 15_000 }).not.toBeNull();

    expect(job.state).toBe("done");
    expect(job.copied).toBe(1);
    expect(job.skipped).toBe(0);
    expect(await fs.readFile(path.join(dir, "New Name.mp3"))).toEqual(
      Buffer.from([1, 2, 3, 4]),
    );
  } finally {
    transferJobs.clear();
    await fs.rm(dir, { recursive: true, force: true });
  }
});