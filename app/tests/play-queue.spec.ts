import { expect, test } from "@playwright/test";

import { placeQueued } from "../src/lib/play-queue";

/** "Add to queue" lines songs up right after the one playing, oldest first. */

const id = (value: string) => value;

test("a queued song plays next, and the list carries on after it", () => {
  expect(placeQueued(["a", "b", "c", "d"], ["x"], id, "b")).toEqual(["a", "b", "x", "c", "d"]);
});

test("a second queued song goes behind the first", () => {
  const once = placeQueued(["a", "b", "c"], ["x"], id, "a");
  expect(placeQueued(once, ["x", "y"], id, "a")).toEqual(["a", "x", "y", "b", "c"]);
});

test("a song already in the list moves up instead of playing twice", () => {
  expect(placeQueued(["a", "b", "c", "d"], ["d"], id, "a")).toEqual(["a", "d", "b", "c"]);
});

test("a song played earlier in the list comes round again after the current one", () => {
  expect(placeQueued(["a", "b", "c"], ["a"], id, "c")).toEqual(["b", "c", "a"]);
});

test("without the current song in the list the queue goes to the front", () => {
  expect(placeQueued(["a", "b"], ["x"], id, "missing")).toEqual(["x", "a", "b"]);
});
