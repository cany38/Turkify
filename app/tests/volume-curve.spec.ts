import { expect, test } from "@playwright/test";

import { volumeToGain } from "../src/lib/volume-curve";

const db = (gain: number) => 20 * Math.log10(gain);

test("the bottom of the volume bar is close to silence", () => {
  // A straight line left 10% at -20 dB, loud enough that the bar seemed broken.
  expect(db(volumeToGain(0.1))).toBeLessThan(-35);
  expect(db(volumeToGain(0.03))).toBeLessThan(-55);
  expect(volumeToGain(0)).toBe(0);
});

test("the middle is clearly quieter without dropping off a cliff", () => {
  expect(volumeToGain(1)).toBe(1);
  expect(db(volumeToGain(0.9))).toBeGreaterThan(-2);
  // A cube put the middle at -18 dB and the bar felt too steep.
  expect(db(volumeToGain(0.5))).toBeLessThan(-10);
  expect(db(volumeToGain(0.5))).toBeGreaterThan(-14);
});

test("every step down the bar is quieter than the one above", () => {
  for (let step = 1; step <= 100; step += 1) {
    expect(volumeToGain(step / 100)).toBeGreaterThan(volumeToGain((step - 1) / 100));
  }
});

test("out-of-range positions are clamped, not passed through", () => {
  expect(volumeToGain(-0.5)).toBe(0);
  expect(volumeToGain(1.7)).toBe(1);
  expect(volumeToGain(Number.NaN)).toBe(0);
});
