/**
 * Where the 16:9 video picture sits on a touch screen.
 *
 * Pure geometry, kept out of the touch layer component so a test can import
 * it without pulling in the component's icons and the browser-only
 * `next/image` module.
 */

export type TouchVideoMode = "corner" | "expanded" | "fullscreen";

export interface VideoBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The corner window takes half the screen, within these limits. */
const CORNER_MIN_WIDTH = 168;
const CORNER_MAX_WIDTH = 290;
/** Gap between the picture and the player bar or the screen edge. */
export const EDGE_GAP = 12;
export const SIDE_GAP = 16;
/** Kept clear for the status bar above the centred picture. */
export const TOP_GAP = 40;
export const EXPANDED_MAX_WIDTH = 960;
export const EXPANDED_MIN_ROOM = 90;
/** Height of the bars at the bottom until the player bar has been measured. */
export const BAR_ROOM_FALLBACK = 224;

/**
 * Where the 16:9 picture sits on a touch screen. Measured against the top of
 * the player bar, so neither window ever slides underneath it.
 */
export function touchVideoBox(
  vw: number,
  vh: number,
  barTop: number | null,
  mode: TouchVideoMode,
): VideoBox {
  if (mode === "fullscreen") {
    // Fit, not fill: filling an upright phone would cut both sides off.
    const w = Math.min(vw, (vh * 16) / 9);
    const h = (w * 9) / 16;
    return { x: Math.round((vw - w) / 2), y: Math.round((vh - h) / 2), w, h };
  }
  const barEdge = barTop ?? vh - BAR_ROOM_FALLBACK;
  if (mode === "corner") {
    const w = Math.min(CORNER_MAX_WIDTH, Math.max(CORNER_MIN_WIDTH, Math.round(vw / 2)));
    const h = (w * 9) / 16;
    return { x: vw - w - EDGE_GAP, y: Math.round(barEdge - h - EDGE_GAP), w, h };
  }
  const room = Math.max(EXPANDED_MIN_ROOM, barEdge - TOP_GAP - EDGE_GAP);
  const w = Math.min(EXPANDED_MAX_WIDTH, vw - SIDE_GAP * 2, (room * 16) / 9);
  const h = (w * 9) / 16;
  return { x: Math.round((vw - w) / 2), y: Math.round(TOP_GAP + (room - h) / 2), w, h };
}
