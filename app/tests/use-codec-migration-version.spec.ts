import { expect, test } from "@playwright/test";

import {
  createCodecMigrationVersionTracker,
  shouldApplyPollResponse,
} from "../src/hooks/use-codec-migration";

test("poll responses apply only while their version is current", () => {
  expect(shouldApplyPollResponse(4, 4)).toBe(true);
  expect(shouldApplyPollResponse(3, 4)).toBe(false);
});

test("a poll started before an action is invalidated when the action starts", () => {
  const versions = createCodecMigrationVersionTracker();
  const pollVersion = versions.beginPoll();

  versions.beginAction();

  expect(versions.isCurrent(pollVersion)).toBe(false);
});

test("a poll started while an action is running is discarded by the action result", () => {
  const versions = createCodecMigrationVersionTracker();
  versions.beginAction();
  const pollVersion = versions.beginPoll();

  versions.completeAction();

  expect(versions.isCurrent(pollVersion)).toBe(false);
});

test("a poll started before the action result cannot overwrite it", () => {
  const versions = createCodecMigrationVersionTracker();
  const pollVersion = versions.beginPoll();
  versions.beginAction();

  versions.completeAction();

  expect(versions.isCurrent(pollVersion)).toBe(false);
});

test("a poll started after the action result can apply fresh server status", () => {
  const versions = createCodecMigrationVersionTracker();
  versions.beginAction();
  versions.completeAction();

  const pollVersion = versions.beginPoll();

  expect(versions.isCurrent(pollVersion)).toBe(true);
});

test("the newest poll wins when polls overlap", () => {
  const versions = createCodecMigrationVersionTracker();
  const first = versions.beginPoll();
  const second = versions.beginPoll();

  expect(versions.isCurrent(first)).toBe(false);
  expect(versions.isCurrent(second)).toBe(true);
});
