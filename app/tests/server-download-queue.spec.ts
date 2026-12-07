import { expect, test } from "@playwright/test";
import * as externalAudio from "../src/lib/external-audio";

import {
  DownloadServerQueue,
  isYoutubeEnforcementError,
  isYoutubeEnforcementSignal,
} from "../src/lib/server-download-queue";

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Server queue did not reach the expected state");
}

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
  expect(isYoutubeEnforcementSignal("ERROR: Sign in to confirm you're not a bot (HTTP 403)"))
    .toBe(true);
  expect(isYoutubeEnforcementSignal("video unavailable for this region"))
    .toBe(false);
});

test("preserves an enforcement signal from a codec migration provider failure", () => {
  const providerFailure = (externalAudio as unknown as {
    providerDownloadFailure?: (output: string) => Error;
  }).providerDownloadFailure;

  expect(providerFailure).toBeDefined();
  expect(isYoutubeEnforcementError(providerFailure!("ERROR: Sign in to confirm you're not a bot (HTTP 403)")))
    .toBe(true);
});

test("lets a codec slot overtake normal work that is only waiting for pacing", async () => {
  let now = 0;
  let releaseFirstGap: (() => void) | undefined;
  let sleepCount = 0;
  const queue = new DownloadServerQueue({
    gapMs: 100,
    now: () => now,
    sleep: async (milliseconds) => {
      sleepCount += 1;
      if (sleepCount > 1) {
        now += milliseconds;
        return;
      }
      await new Promise<void>((resolve) => {
        releaseFirstGap = () => {
          now += milliseconds;
          resolve();
        };
      });
    },
  });
  const order: string[] = [];
  let normalRelease: (() => void) | undefined;
  let codecRelease: (() => void) | undefined;

  const firstRelease = await queue.acquire("normal");
  void queue.acquire("normal").then((release) => {
    normalRelease = release;
    order.push("normal-next");
  });
  firstRelease();
  await waitUntil(() => releaseFirstGap !== undefined);
  void queue.acquire("codec").then((release) => {
    codecRelease = release;
    order.push("codec");
  });
  releaseFirstGap?.();

  await waitUntil(() => order.length === 1);
  codecRelease?.();
  normalRelease?.();
  await waitUntil(() => order.length === 2);
  codecRelease?.();
  normalRelease?.();

  expect(order).toEqual(["codec", "normal-next"]);
});

test("progress and destination lines are not enforcement signals", () => {
  expect(isYoutubeEnforcementSignal("[download] Destination: Rate Limit.m4a")).toBe(false);
  expect(isYoutubeEnforcementSignal("[download] 429.0KiB/s")).toBe(false);
  expect(isYoutubeEnforcementSignal("[download] 429 bytes")).toBe(false);
  expect(isYoutubeEnforcementSignal("ERROR: HTTP Error 429: Too Many Requests")).toBe(true);
});
