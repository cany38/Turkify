import { expect, test } from "@playwright/test";

import { enqueueQueuedDownload } from "../src/hooks/use-download";

test("marks AAC retry as codec priority in the download hook", async () => {
  const order: string[] = [];
  const normalFirst = enqueueQueuedDownload({
    id: "hook-playlist-1",
    run: async () => order.push("playlist-1"),
  });
  const normalNext = enqueueQueuedDownload({
    id: "hook-playlist-2",
    run: async () => order.push("playlist-2"),
  });
  const codecRetry = enqueueQueuedDownload({
    id: "hook-aac-retry",
    formatOverride: "aac",
    run: async () => order.push("aac"),
  });

  await Promise.all([normalFirst, normalNext, codecRetry]);

  expect(order).toEqual(["playlist-1", "aac", "playlist-2"]);
});
