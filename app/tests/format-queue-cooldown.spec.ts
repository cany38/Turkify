import { expect, test } from "@playwright/test";

import {
  enqueueFormatProbes,
  formatQueueSize,
  readFormatQueueResult,
  resetFormatQueue,
} from "../src/lib/format-queue";
import { buildFormatCacheKey } from "../src/lib/audio-format";

const realFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = realFetch;
  resetFormatQueue();
});

async function settle(): Promise<void> {
  for (let round = 0; round < 20; round += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

test("a 429 from the server pauses the badges instead of answering the row unknown", async () => {
  resetFormatQueue();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: "YOUTUBE_COOLDOWN", retryAfterMs: 120_000 }), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const first = { id: "a", source: "youtube" as const, videoId: "aaaaaaaaaaa" };
  const second = { id: "b", source: "youtube" as const, videoId: "bbbbbbbbbbb" };
  const answers: string[] = [];
  enqueueFormatProbes([first, second], "opus", (key) => answers.push(key));
  await settle();

  // One question, then silence: the second row is not asked while paused.
  expect(calls).toBe(1);
  expect(answers).toEqual([]);
  // Both rows are still waiting, neither is pinned to "no result".
  expect(formatQueueSize()).toBe(2);
  expect(readFormatQueueResult(buildFormatCacheKey("opus", first))).toBeUndefined();
});
