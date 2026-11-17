import { expect, test } from "@playwright/test";

import { DownloadQueue } from "../src/lib/download-queue";

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Queue did not reach the expected state");
}

test("runs only one media task and waits five seconds between starts", async () => {
  let now = 0;
  const starts: number[] = [];
  const queue = new DownloadQueue({
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
  });

  const first = queue.enqueue({
    id: "normal-1",
    priority: "normal",
    run: async () => {
      starts.push(now);
    },
  });
  const second = queue.enqueue({
    id: "normal-2",
    priority: "normal",
    run: async () => {
      starts.push(now);
    },
  });

  await Promise.all([first, second]);

  expect(starts).toEqual([0, 5_000]);
});

test("places a codec retry before the next normal playlist track", async () => {
  const order: string[] = [];
  const queue = new DownloadQueue({ sleep: async () => undefined });

  const playlist = queue.enqueueBatch({
    id: "playlist-a",
    priority: "normal",
    tasks: [
      { id: "playlist-a-1", run: async () => order.push("playlist-1") },
      { id: "playlist-a-2", run: async () => order.push("playlist-2") },
    ],
  });
  const codec = queue.enqueue({
    id: "aac-retry-1",
    priority: "codec",
    run: async () => order.push("aac"),
  });

  await Promise.all([playlist, codec]);

  expect(order).toEqual(["playlist-1", "aac", "playlist-2"]);
});

test("cancels a queued item without affecting the active item", async () => {
  const order: string[] = [];
  const queue = new DownloadQueue({ sleep: async () => undefined });

  const active = queue.enqueue({
    id: "active",
    priority: "normal",
    run: async () => order.push("active"),
  });
  const queued = queue.enqueue({
    id: "queued",
    priority: "normal",
    run: async () => order.push("queued"),
  });
  queue.cancel("queued");

  await Promise.all([active, queued]);

  expect(order).toEqual(["active"]);
});

test("allows a stopped batch id to resume", async () => {
  const order: string[] = [];
  const queue = new DownloadQueue({ sleep: async () => undefined });
  queue.stopBatch("playlist-resume");

  const result = await queue.enqueueBatch({
    id: "playlist-resume",
    priority: "normal",
    tasks: [{ id: "resume-1", run: async () => order.push("resumed") }],
  });

  expect(result).toEqual([1]);
  expect(order).toEqual(["resumed"]);
});

test("does not start pending work while the provider cooldown is active", async () => {
  const order: string[] = [];
  const queue = new DownloadQueue({ sleep: async () => undefined });
  queue.pause();
  const pending = queue.enqueue({
    id: "cooldown-1",
    priority: "normal",
    run: async () => order.push("started"),
  });
  await Promise.resolve();
  expect(order).toEqual([]);
  queue.resume();
  await pending;
  expect(order).toEqual(["started"]);
});

test("lets a codec retry overtake normal work that is only waiting for pacing", async () => {
  let now = 0;
  let releaseFirstGap: (() => void) | undefined;
  let sleepCount = 0;
  const order: string[] = [];
  const queue = new DownloadQueue({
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

  const first = queue.enqueue({
    id: "first",
    priority: "normal",
    run: async () => order.push("first"),
  });
  const normal = queue.enqueue({
    id: "normal-next",
    priority: "normal",
    run: async () => order.push("normal-next"),
  });
  await first;
  await waitUntil(() => releaseFirstGap !== undefined);

  const codec = queue.enqueue({
    id: "codec",
    priority: "codec",
    run: async () => order.push("codec"),
  });
  releaseFirstGap?.();

  await Promise.all([normal, codec]);
  expect(order).toEqual(["first", "codec", "normal-next"]);
});

test("keeps duplicate batch callbacks with the batch that owns the task", async () => {
  let finishFirst!: () => void;
  const firstTask = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  const events: string[] = [];
  const queue = new DownloadQueue({ gapMs: 0 });

  const firstBatch = queue.enqueueBatch({
    id: "playlist-a",
    priority: "normal",
    tasks: [{ id: "shared", run: async () => { await firstTask; return true; } }],
    onTaskStart: () => events.push("a:start"),
    onTaskSettled: (_id, result) => events.push(`a:settled:${result}`),
  });
  await waitUntil(() => events.includes("a:start"));

  const secondBatch = queue.enqueueBatch({
    id: "playlist-b",
    priority: "normal",
    tasks: [{ id: "shared", run: async () => true }],
    onTaskStart: () => events.push("b:start"),
    onTaskSettled: (_id, result) => events.push(`b:settled:${result}`),
  });

  expect(await secondBatch).toEqual([undefined]);
  finishFirst();
  await firstBatch;
  expect(events).toEqual(["a:start", "a:settled:true"]);
});
