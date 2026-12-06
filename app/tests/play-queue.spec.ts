import { expect, test } from "@playwright/test";

import {
  afterOutsideStart,
  backToResume,
  emptyQueue,
  enqueue,
  hasUpcoming,
  queueRows,
  removeSong,
  startEntry,
  upcomingIndex,
  type QueueState,
} from "../src/lib/play-queue";

/** "Add to queue" keeps its own line apart from the list that is playing. */

const id = (value: string) => value;
let key = 0;
const add = (state: QueueState<string>, ...songs: string[]) =>
  songs.reduce((next, song) => enqueue(next, song, ++key, id), state);
const statuses = (state: QueueState<string>) =>
  queueRows(state).map(({ entry, status }) => `${entry.track}:${status}`);

test("queued songs wait in the order they were added", () => {
  const state = add(emptyQueue<string>(), "x", "y");
  expect(statuses(state)).toEqual(["x:upcoming", "y:upcoming"]);
  expect(upcomingIndex(state)).toBe(0);
});

test("next walks the queue, remembering the list song to come back to", () => {
  let state = add(emptyQueue<string>(), "x", "y");
  state = startEntry(state, upcomingIndex(state), "list-b");
  expect(statuses(state)).toEqual(["x:playing", "y:upcoming"]);
  state = startEntry(state, upcomingIndex(state), "x");
  expect(statuses(state)).toEqual(["x:played", "y:playing"]);
  expect(state.resume).toBe("list-b");
  expect(hasUpcoming(state)).toBe(false);
});

test("previous steps back through the queue, then back to the list song", () => {
  let state = add(emptyQueue<string>(), "x", "y");
  state = startEntry(state, 0, "list-b");
  state = startEntry(state, 1, "x");
  state = startEntry(state, state.pos - 1, "y");
  expect(statuses(state)).toEqual(["x:playing", "y:upcoming"]);
  expect(state.resume).toBe("list-b");
  state = backToResume(state);
  expect(statuses(state)).toEqual(["x:upcoming", "y:upcoming"]);
  expect(upcomingIndex(state)).toBe(0);
});

test("adding again moves a waiting song to the end instead of doubling it", () => {
  const state = add(emptyQueue<string>(), "x", "y", "x");
  expect(statuses(state)).toEqual(["y:upcoming", "x:upcoming"]);
});

test("a song played from the queue can be queued again", () => {
  let state = add(emptyQueue<string>(), "x", "y");
  state = startEntry(state, 0, "list-b");
  state = startEntry(state, 1, "x");
  state = add(state, "x");
  expect(statuses(state)).toEqual(["x:played", "y:playing", "x:upcoming"]);
});

test("a song picked elsewhere ends the playing queue song and leaves the rest waiting", () => {
  let state = add(emptyQueue<string>(), "x", "y", "z");
  state = startEntry(state, 0, "list-b");
  state = afterOutsideStart(state, "list-e", id);
  expect(statuses(state)).toEqual(["x:played", "y:upcoming", "z:upcoming"]);
  expect(state.resume).toBeNull();
});

test("picking a waiting song elsewhere takes it out of the queue", () => {
  let state = add(emptyQueue<string>(), "x", "y");
  state = afterOutsideStart(state, "y", id);
  expect(statuses(state)).toEqual(["x:upcoming"]);
});

test("the queue empties once nothing in it is left to play", () => {
  let state = add(emptyQueue<string>(), "x");
  state = startEntry(state, 0, "list-b");
  expect(afterOutsideStart(state, "list-c", id)).toEqual(emptyQueue());
});

test("a deleted song leaves the queue, and the position stays on the same song", () => {
  let state = add(emptyQueue<string>(), "x", "y", "z");
  state = startEntry(state, 0, "list-b");
  state = startEntry(state, 1, "x");
  state = removeSong(state, "x", id);
  expect(statuses(state)).toEqual(["y:playing", "z:upcoming"]);
  expect(state.resume).toBe("list-b");
});

test("deleting the song playing from the queue leaves the next one waiting", () => {
  let state = add(emptyQueue<string>(), "x", "y");
  state = startEntry(state, 0, "list-b");
  state = removeSong(state, "x", id);
  expect(statuses(state)).toEqual(["y:upcoming"]);
  expect(state.resume).toBe("list-b");

  const resumed = startEntry(state, upcomingIndex(state), state.resume ?? "x");
  expect(statuses(resumed)).toEqual(["y:playing"]);
  expect(resumed.resume).toBe("list-b");
  expect(removeSong(resumed, "y", id)).toEqual(emptyQueue());
});
