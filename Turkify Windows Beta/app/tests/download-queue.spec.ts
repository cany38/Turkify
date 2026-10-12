import { expect, test } from "@playwright/test";
import { DownloadQueue } from "../src/lib/download-queue";

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Queue did not reach the expected state");
}

test("serializes downloads with a five second gap", async () => {
  let now = 0;
  const starts: number[] = [];
  const queue = new DownloadQueue({ now: () => now, sleep: async (ms) => { now += ms; } });
  const a = queue.enqueue({ id: "a", priority: "normal", run: async () => starts.push(now) });
  const b = queue.enqueue({ id: "b", priority: "normal", run: async () => starts.push(now) });
  await Promise.all([a, b]);
  expect(starts).toEqual([0, 5_000]);
});

test("places a codec retry before the next playlist item", async () => {
  const order: string[] = [];
  const queue = new DownloadQueue({ sleep: async () => undefined });
  const playlist = queue.enqueueBatch({ id: "playlist", priority: "normal", tasks: [
    { id: "p1", run: async () => order.push("p1") },
    { id: "p2", run: async () => order.push("p2") },
  ] });
  const codec = queue.enqueue({ id: "aac", priority: "codec", run: async () => order.push("aac") });
  await Promise.all([playlist, codec]);
  expect(order).toEqual(["p1", "aac", "p2"]);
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
      if (sleepCount > 1) { now += milliseconds; return; }
      await new Promise<void>((resolve) => {
        releaseFirstGap = () => { now += milliseconds; resolve(); };
      });
    },
  });
  const first = queue.enqueue({ id: "first", priority: "normal", run: async () => order.push("first") });
  const normal = queue.enqueue({ id: "normal-next", priority: "normal", run: async () => order.push("normal-next") });
  await first;
  await waitUntil(() => releaseFirstGap !== undefined);
  const codec = queue.enqueue({ id: "codec", priority: "codec", run: async () => order.push("codec") });
  releaseFirstGap?.();
  await Promise.all([normal, codec]);
  expect(order).toEqual(["first", "codec", "normal-next"]);
});

test("keeps duplicate batch callbacks with the batch that owns the task", async () => {
  let finishFirst!: () => void;
  const firstTask = new Promise<void>((resolve) => { finishFirst = resolve; });
  const events: string[] = [];
  const queue = new DownloadQueue({ gapMs: 0 });
  const firstBatch = queue.enqueueBatch({
    id: "playlist-a", priority: "normal",
    tasks: [{ id: "shared", run: async () => { await firstTask; return true; } }],
    onTaskStart: () => events.push("a:start"),
    onTaskSettled: (_id, result) => events.push(`a:settled:${result}`),
  });
  await waitUntil(() => events.includes("a:start"));
  const secondBatch = queue.enqueueBatch({
    id: "playlist-b", priority: "normal",
    tasks: [{ id: "shared", run: async () => true }],
    onTaskStart: () => events.push("b:start"),
    onTaskSettled: (_id, result) => events.push(`b:settled:${result}`),
  });
  expect(await secondBatch).toEqual([undefined]);
  finishFirst();
  await firstBatch;
  expect(events).toEqual(["a:start", "a:settled:true"]);
});
