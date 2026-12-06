import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { startTransfer, transferJobs } from "../src/lib/transfer";
import { readTrackMeta } from "../src/lib/track-meta";

test("an oversized cover is cut off while streaming instead of buffered whole", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-cover-limit-"));
  const track = {
    fileName: "Big Cover.webm",
    title: "Big Cover",
    artist: "A",
    album: "",
    coverFile: "Big Cover.jpg",
    libraryId: "lib-big-cover",
  };
  const chunk = new Uint8Array(64 * 1024);
  const bodyBytes = 8 * 1024 * 1024;
  let totalPulled = 0;
  let maxResponsePulled = 0;

  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) {
      return new Response(JSON.stringify([track]), { status: 200 });
    }
    if (url.includes(encodeURIComponent(track.coverFile))) {
      let sent = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= bodyBytes) {
              controller.close();
              return;
            }
            sent += chunk.byteLength;
            totalPulled += chunk.byteLength;
            maxResponsePulled = Math.max(maxResponsePulled, sent);
            controller.enqueue(chunk);
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes(encodeURIComponent(track.fileName))) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };

  transferJobs.clear();
  const id = `cover-${Date.now()}-${Math.random()}`;
  const job = startTransfer(id, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });
  await expect.poll(() => job.state, { timeout: 15_000 }).not.toBe("running");

  expect(job.state).toBe("done");
  expect(job.copied).toBe(1);
  const meta = await readTrackMeta(dir);
  expect(meta[track.fileName]?.coverFile).toBeUndefined();
  // The old implementation read all 8 MB before checking the 5 MB cap.
  expect(totalPulled).toBeLessThan(bodyBytes * 2);
  expect(maxResponsePulled).toBeLessThan(bodyBytes);
  expect(maxResponsePulled).toBeLessThanOrEqual(5 * 1024 * 1024 + chunk.byteLength * 2);

  transferJobs.clear();
});