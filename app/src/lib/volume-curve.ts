/**
 * Volume bar position (0..1) to the amplitude actually played.
 *
 * The ear hears level in decibels, so a straight line left most of the bar
 * loud: 10% was still only -20 dB. A cube went too far the other way (the
 * middle already -18 dB). The square sits between: about -1 dB at 90%,
 * -12 dB at the middle, -40 dB at 10%, and the bottom is close to silence.
 */
export function volumeToGain(position: number): number {
  if (!Number.isFinite(position)) return 0;
  const clamped = Math.max(0, Math.min(1, position));
  return clamped * clamped;
}
