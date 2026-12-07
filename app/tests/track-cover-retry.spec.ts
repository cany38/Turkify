import { expect, test } from "@playwright/test";

import {
  COVER_MAX_ATTEMPTS,
  coverRetryUrl,
  preloadCover,
} from "../src/components/track-cover";

type Behavior = "load" | "error" | "timeout";

let behaviors: Behavior[] = [];
let attempts: string[] = [];
let timers = new Map<number, () => void>();
let nextTimer = 0;

class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  decoding = "async";
  fetchPriority = "auto";
  private current = "";

  get src(): string {
    return this.current;
  }

  set src(value: string) {
    this.current = value;
    if (value === "") return;
    attempts.push(value);
    const behavior = behaviors[attempts.length - 1] ?? "timeout";
    if (behavior === "load") this.onload?.();
    else if (behavior === "error") this.onerror?.();
  }
}

function fakeSetTimeout(callback: () => void): number {
  const id = ++nextTimer;
  timers.set(id, callback);
  queueMicrotask(() => {
    const pending = timers.get(id);
    if (!pending) return;
    timers.delete(id);
    pending();
  });
  return id;
}

function fakeClearTimeout(id: number): void {
  timers.delete(id);
}

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

test.beforeEach(() => {
  attempts = [];
  behaviors = [];
  timers = new Map();
  nextTimer = 0;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      Image: FakeImage,
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
    },
  });
});

test.afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else delete (globalThis as { window?: unknown }).window;
});

test("retry URL is cache-busted and leaves data/blob URLs alone", () => {
  expect(coverRetryUrl("https://cdn.test/cover.jpg")).toBe(
    "https://cdn.test/cover.jpg?turkifyCoverRetry=1",
  );
  expect(coverRetryUrl("https://cdn.test/cover.jpg?size=large#hero")).toBe(
    "https://cdn.test/cover.jpg?size=large&turkifyCoverRetry=1#hero",
  );
  expect(coverRetryUrl("data:image/png;base64,abc")).toBe("data:image/png;base64,abc");
  expect(coverRetryUrl("blob:https://cdn.test/id")).toBe("blob:https://cdn.test/id");
});

test("a timed-out cover is retried once and recovers", async () => {
  behaviors = ["timeout", "load"];
  const url = "https://cdn.test/slow.jpg";
  await expect(preloadCover(url, false)).resolves.toBe(true);
  expect(attempts).toEqual([url, coverRetryUrl(url)]);
});

test("a failed cover is retried once and then left alone", async () => {
  behaviors = ["error", "error"];
  const url = "https://cdn.test/missing.jpg";
  await expect(preloadCover(url, true)).resolves.toBe(false);
  expect(attempts).toHaveLength(COVER_MAX_ATTEMPTS);
});

test("a cover that loads on the first attempt is not retried", async () => {
  behaviors = ["load"];
  const url = "https://cdn.test/ready.jpg";
  await expect(preloadCover(url, true)).resolves.toBe(true);
  expect(attempts).toEqual([url]);
});