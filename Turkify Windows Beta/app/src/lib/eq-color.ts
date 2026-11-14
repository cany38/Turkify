"use client";

import { EQ_MAX_DB } from "../lib/audio-effects";

/**
 * Gain color scale: red at the bottom, orange/yellow in the middle, dark
 * green at the top. The value is taken directly as band gain (dB).
 *
 * The scale is managed from one place; both band position and color use the
 * same normalized value (`t`, 0 = bottom, 1 = top).
 */
const STOPS: { t: number; rgb: [number, number, number] }[] = [
  { t: 0.0, rgb: [239, 68, 68] }, // red
  { t: 0.25, rgb: [249, 115, 22] }, // orange
  { t: 0.5, rgb: [234, 179, 8] }, // yellow
  { t: 0.75, rgb: [132, 204, 22] }, // green
  { t: 1.0, rgb: [21, 128, 61] }, // dark green
];

/** Interpolates a color for a normalized position (0..1). */
export function rampColor(t: number, alpha = 1): string {
  const clamped = Math.min(1, Math.max(0, t));
  let lower = STOPS[0];
  let upper = STOPS[STOPS.length - 1];
  for (let i = 0; i < STOPS.length - 1; i += 1) {
    const a = STOPS[i];
    const b = STOPS[i + 1];
    if (a && b && clamped >= a.t && clamped <= b.t) {
      lower = a;
      upper = b;
      break;
    }
  }
  const span = upper.t - lower.t || 1;
  const f = (clamped - lower.t) / span;
  const rgb = lower.rgb.map((value, index) => Math.round(value + ((upper.rgb[index] ?? value) - value) * f));
  const [r, g, b] = rgb;
  return alpha >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** Fits band gain (dB) onto the color scale. */
export function gainColor(db: number, alpha = 1): string {
  return rampColor((db + EQ_MAX_DB) / (EQ_MAX_DB * 2), alpha);
}

/** Fits band gain onto a 0..1 position (for slider fill ratios). */
export function gainPosition(db: number): number {
  // A band value that is not a number would reach CSS as "NaN%"; the centre
  // of the track keeps the row drawn while the real value comes back.
  if (!Number.isFinite(db)) return 0.5;
  return Math.min(1, Math.max(0, (db + EQ_MAX_DB) / (EQ_MAX_DB * 2)));
}

/** Short frequency label like 60 -> "60", 12000 -> "12K". */
export function formatFrequency(hz: number): string {
  if (hz >= 1000) {
    const k = hz / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  return String(hz);
}
