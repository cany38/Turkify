import assert from "node:assert/strict";
import test from "node:test";

import {
  completedTransferAnnouncementKey,
  createProgressId,
  readNativeMediaAction,
  readNativeMediaSeekSeconds,
  readSettingsAdoptionResult,
  shouldRestoreDirectPlayback,
} from "../src/lib/android-runtime.ts";

test("download progress ids fall back when randomUUID is unavailable", () => {
  const id = createProgressId({}, () => 123, () => 0.5);

  assert.match(id, /^fallback-123-[a-z0-9]+-1$/);
});

test("fallback download progress ids stay unique in the same clock tick", () => {
  const first = createProgressId({}, () => 123, () => 0.5);
  const second = createProgressId({}, () => 123, () => 0.5);

  assert.notEqual(first, second);
});

test("native media commands accept only player transport actions", () => {
  assert.equal(readNativeMediaAction({ action: "play" }), "play");
  assert.equal(readNativeMediaAction({ action: "next" }), "next");
  assert.equal(readNativeMediaAction({ action: "like" }), "like");
  assert.equal(readNativeMediaAction({ action: "seek", seconds: 32 }), "seek");
  assert.equal(readNativeMediaAction({ action: "delete" }), null);
  assert.equal(readNativeMediaAction(null), null);
});

test("native seek commands accept only finite non-negative seconds", () => {
  assert.equal(readNativeMediaSeekSeconds({ action: "seek", seconds: 32 }), 32);
  assert.equal(readNativeMediaSeekSeconds({ action: "seek", seconds: 0 }), 0);
  assert.equal(readNativeMediaSeekSeconds({ action: "seek", seconds: -1 }), null);
  assert.equal(readNativeMediaSeekSeconds({ action: "play", seconds: 32 }), null);
});

test("a completed transfer is announced once by its stable job id", () => {
  assert.equal(completedTransferAnnouncementKey({ id: "job-1", state: "done" }), "job-1");
  assert.equal(completedTransferAnnouncementKey({ id: "job-1", state: "running" }), null);
  assert.equal(completedTransferAnnouncementKey({ id: "", state: "done" }), null);
});

test("settings adoption results reject malformed event details", () => {
  assert.deepEqual(readSettingsAdoptionResult({ ok: true }), { ok: true, message: null });
  assert.deepEqual(readSettingsAdoptionResult({ ok: false, message: "storage failed" }), {
    ok: false,
    message: "storage failed",
  });
  assert.equal(readSettingsAdoptionResult({ ok: false }), null);
  assert.equal(readSettingsAdoptionResult("failed"), null);
});

test("a neutral effect state requests a return to direct audio", () => {
  assert.equal(
    shouldRestoreDirectPlayback(
      true,
      { speed: 1, reverb: 0, bass: 0 },
      [0, 0, 0, 0, 0, 0, 0, 0],
    ),
    true,
  );
  assert.equal(
    shouldRestoreDirectPlayback(
      true,
      { speed: 1, reverb: 0.2, bass: 0 },
      [0, 0, 0, 0, 0, 0, 0, 0],
    ),
    false,
  );
  assert.equal(
    shouldRestoreDirectPlayback(
      false,
      { speed: 1, reverb: 0, bass: 0 },
      [0, 0, 0, 0, 0, 0, 0, 0],
    ),
    false,
  );
});

test("music effects request a playback-sized AudioContext buffer", async () => {
  const runtime = await import("../src/lib/android-runtime.ts");
  assert.equal(typeof runtime.createPlaybackAudioContext, "function");

  let receivedOptions;
  class FakeAudioContext {
    constructor(options) {
      receivedOptions = options;
    }
  }

  runtime.createPlaybackAudioContext(FakeAudioContext);
  assert.deepEqual(receivedOptions, { latencyHint: "playback" });
});
