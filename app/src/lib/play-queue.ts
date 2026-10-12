/**
 * "Add to queue", the way Spotify does it: a queued song plays right after
 * the one playing now, behind anything queued before it, and then the list
 * carries on where it was.
 */

/** What happened to a song sent to the queue. */
export type QueueResult =
  /** Lined up after the current song (and earlier queued ones). */
  | "queued"
  /** Nothing is loaded yet; the caller starts the song instead. */
  | "idle"
  /** It is the song playing now. */
  | "current"
  /** It has no playable source. */
  | "unplayable";

/**
 * Moves the queued items right behind the anchor, in the order they were
 * queued, and leaves everything else where it was. Items not in the list yet
 * are inserted; an anchor that is missing puts them at the front.
 *
 * Works on tracks and on bare id lists (the shuffle order) alike.
 */
export function placeQueued<T>(
  items: readonly T[],
  queued: readonly T[],
  idOf: (item: T) => string,
  anchorId: string,
): T[] {
  const queuedIds = new Set(queued.map(idOf));
  const rest = items.filter((item) => !queuedIds.has(idOf(item)));
  const at = rest.findIndex((item) => idOf(item) === anchorId) + 1;
  return [...rest.slice(0, at), ...queued, ...rest.slice(at)];
}
