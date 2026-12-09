import { expect, test } from "@playwright/test";

import { prefetchQuery, shouldPrefetchNext } from "../src/lib/prefetch-next";

test("the next remote track is prefetched only in the last 20 seconds", () => {
  expect(shouldPrefetchNext(179, 200)).toBe(false);
  expect(shouldPrefetchNext(180, 200)).toBe(true);
  expect(shouldPrefetchNext(199.5, 200)).toBe(true);
  expect(shouldPrefetchNext(200, 200)).toBe(false);
});

test("a song must play five seconds before its successor is prefetched", () => {
  expect(shouldPrefetchNext(4, 18)).toBe(false);
  expect(shouldPrefetchNext(5, 18)).toBe(true);
});

test("unknown durations never trigger a prefetch", () => {
  expect(shouldPrefetchNext(60, 0)).toBe(false);
  expect(shouldPrefetchNext(Number.NaN, 200)).toBe(false);
});

test("only remote stream addresses are prefetched", () => {
  expect(prefetchQuery("/api/stream?q=song&format=aac")).toBe("q=song&format=aac");
  expect(prefetchQuery("/api/stream")).toBeNull();
  expect(prefetchQuery("blob:http://localhost/1")).toBeNull();
  expect(prefetchQuery("/audio/song.m4a")).toBeNull();
  expect(prefetchQuery(undefined)).toBeNull();
});
