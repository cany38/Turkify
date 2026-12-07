import { expect, test } from "@playwright/test";

import { applyEqGain, DEFAULT_EQ, DEFAULT_REMIX, needsAudioGraph, shouldBypassEffectPath } from "../src/lib/audio-effects";

test("plain playback stays off the Web Audio graph", () => {
  // The reason this matters: once an <audio> element goes through
  // createMediaElementSource it can never leave, and iOS suspends the
  // AudioContext on background/lock, which silences playback.
  expect(needsAudioGraph(DEFAULT_REMIX, DEFAULT_EQ)).toBe(false);
});

test("speed alone does not need the graph, it rides on playbackRate", () => {
  expect(needsAudioGraph({ ...DEFAULT_REMIX, speed: 1.25 }, DEFAULT_EQ)).toBe(false);
  expect(needsAudioGraph({ ...DEFAULT_REMIX, speed: 0.8 }, DEFAULT_EQ)).toBe(false);
});

test("reverb, bass or a moved equalizer band all need the graph", () => {
  expect(needsAudioGraph({ ...DEFAULT_REMIX, reverb: 0.3 }, DEFAULT_EQ)).toBe(true);
  expect(needsAudioGraph({ ...DEFAULT_REMIX, bass: 0.5 }, DEFAULT_EQ)).toBe(true);

  const oneBandUp = [...DEFAULT_EQ];
  oneBandUp[0] = 6;
  expect(needsAudioGraph(DEFAULT_REMIX, oneBandUp)).toBe(true);

  // A flat equalizer, however it is spelled, is still flat.
  expect(needsAudioGraph(DEFAULT_REMIX, DEFAULT_EQ.map(() => 0))).toBe(false);
});

test("a speed-only remix stays out of the limiter/effect-ceiling path", () => {
  // Speed is applied by the element/source, not the graph. Opening the effect
  // path for it would add the 0.88 ceiling and limiter for no reason.
  expect(shouldBypassEffectPath({ ...DEFAULT_REMIX, speed: 0.8 })).toBe(true);
  expect(shouldBypassEffectPath({ ...DEFAULT_REMIX, speed: 1.25 })).toBe(true);
  expect(shouldBypassEffectPath({ ...DEFAULT_REMIX, speed: 1.5 })).toBe(true);
  expect(shouldBypassEffectPath({ ...DEFAULT_REMIX, speed: 1.5 }, true)).toBe(false);
  expect(shouldBypassEffectPath({ ...DEFAULT_REMIX, speed: 1.5, reverb: 0.2 })).toBe(false);
  expect(shouldBypassEffectPath({ ...DEFAULT_REMIX, speed: 1.5, bass: 0.2 })).toBe(false);
});

test("offline EQ renders the chosen curve immediately, realtime smooths", () => {
  // An OfflineAudioContext starts at 0 dB; setTargetAtTime would fade the EQ
  // in over the first ~100 ms of the exported file. The offline path must set
  // the value at once so the export matches what the player was doing.
  const calls: string[] = [];
  const param = {
    setValueAtTime(value: number) {
      calls.push(`value:${value}`);
    },
    setTargetAtTime(value: number) {
      calls.push(`target:${value}`);
    },
  };
  applyEqGain(param, 6, false, 0, 0.02);
  expect(calls).toEqual(["value:6"]);
  applyEqGain(param, -4, true, 0, 0.02);
  expect(calls).toEqual(["value:6", "target:-4"]);
});
