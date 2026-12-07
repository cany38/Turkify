import { expect, test } from "@playwright/test";

import { DownloadServerQueue, isYoutubeEnforcementSignal } from "../src/lib/server-download-queue";

test("serializes server slots, waits five seconds and gives codec priority", async () => {
  let now = 0;
  const queue = new DownloadServerQueue({
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
  });
  const first = await queue.acquire("normal");
  const second = queue.acquire("normal");
  const codec = queue.acquire("codec");
  first();
  const codecRelease = await codec;
  expect(now).toBe(5_000);
  codecRelease();
  const secondRelease = await second;
  expect(now).toBe(10_000);
  secondRelease();
});

test("a download cancelled while it waits leaves the line at once", async () => {
  const queue = new DownloadServerQueue({ sleep: async () => undefined });
  const first = await queue.acquire("normal");
  const controller = new AbortController();
  const waiting = queue.acquire("normal", controller.signal);
  controller.abort();
  // Rejected now, not when the running download finishes.
  await expect(waiting).rejects.toThrow("Download cancelled");
  first();
});

test("recognizes provider enforcement without triggering a fallback search", async () => {
  expect(isYoutubeEnforcementSignal("ERROR: Sign in to confirm you're not a bot (HTTP 403)")).toBe(true);
  expect(isYoutubeEnforcementSignal("video unavailable for this region")).toBe(false);
});

test("progress and destination lines are not enforcement signals", () => {
  expect(isYoutubeEnforcementSignal("[download] Destination: Rate Limit.m4a")).toBe(false);
  expect(isYoutubeEnforcementSignal("[download] 429.0KiB/s")).toBe(false);
  expect(isYoutubeEnforcementSignal("[download] 429 bytes")).toBe(false);
  expect(isYoutubeEnforcementSignal("ERROR: HTTP Error 429: Too Many Requests")).toBe(true);
});
