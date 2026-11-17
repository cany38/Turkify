import { expect, test } from "@playwright/test";

import { DEFAULT_EQ, DEFAULT_REMIX, needsAudioGraph } from "../src/lib/audio-effects";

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
