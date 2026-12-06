/**
 * "Add to queue", the way Spotify does it: the queue lives apart from the
 * list that is playing. While it has songs left, next and the end of a song
 * take them in order - no shuffle, no suggestions in between. Previous steps
 * back through it. Once it runs out, the list carries on from the song that
 * was playing when the queue took over, in its own mode again.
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

/** One "Add to queue" press; the key tells two adds of the same song apart. */
export interface QueueEntry<T> {
  key: number;
  track: T;
}

/**
 * - `entries[0..pos-1]` already played (dimmed in the panel).
 * - With `active`, `entries[pos]` is the song playing now; otherwise a list
 *   song plays and `entries[pos..]` are still to come.
 * - `resume` is the list song that was playing when the queue took over.
 */
export interface QueueState<T> {
  entries: QueueEntry<T>[];
  pos: number;
  active: boolean;
  resume: T | null;
}

export function emptyQueue<T>(): QueueState<T> {
  return { entries: [], pos: 0, active: false, resume: null };
}

/** Index of the next queue song to play; at or past the end when none is left. */
export function upcomingIndex<T>(state: QueueState<T>): number {
  return state.active ? state.pos + 1 : state.pos;
}

export function hasUpcoming<T>(state: QueueState<T>): boolean {
  return upcomingIndex(state) < state.entries.length;
}

/** Lines a song up at the end; a copy of it still waiting moves there instead of doubling. */
export function enqueue<T>(
  state: QueueState<T>,
  track: T,
  key: number,
  idOf: (track: T) => string,
): QueueState<T> {
  const from = upcomingIndex(state);
  const id = idOf(track);
  const entries = state.entries.filter((entry, index) => index < from || idOf(entry.track) !== id);
  return { ...state, entries: [...entries, { key, track }] };
}

/**
 * A queue song starts. Moving between queue songs keeps the list song to
 * resume from; stepping in from the list remembers the list song playing now.
 */
export function startEntry<T>(state: QueueState<T>, index: number, playing: T | null): QueueState<T> {
  return {
    ...state,
    pos: index,
    active: true,
    resume: state.active ? state.resume : (state.resume ?? playing),
  };
}

/** Previous from the first queue song: back to the list song, the queue waits again. */
export function backToResume<T>(state: QueueState<T>): QueueState<T> {
  return { ...state, pos: 0, active: false, resume: null };
}

/**
 * A song started outside the queue (picked in a list, a refill, a restart of
 * the list). The queue song playing counts as played, a waiting copy of the
 * new song leaves the queue, and a queue with nothing left empties.
 */
export function afterOutsideStart<T>(
  state: QueueState<T>,
  trackId: string,
  idOf: (track: T) => string,
): QueueState<T> {
  if (state.entries.length === 0) return state;
  const pos = state.active ? state.pos + 1 : state.pos;
  const waiting = state.entries.findIndex((entry, index) => index >= pos && idOf(entry.track) === trackId);
  const entries = waiting >= 0
    ? [...state.entries.slice(0, waiting), ...state.entries.slice(waiting + 1)]
    : state.entries;
  if (pos >= entries.length) return emptyQueue();
  return { entries, pos, active: false, resume: null };
}

/** A deleted song leaves the queue wherever it is; played/waiting stay as they were. */
export function removeSong<T>(
  state: QueueState<T>,
  trackId: string,
  idOf: (track: T) => string,
): QueueState<T> {
  if (!state.entries.some((entry) => idOf(entry.track) === trackId)) return state;
  const playingGone = state.active && state.entries[state.pos] !== undefined && idOf(state.entries[state.pos]!.track) === trackId;
  const removedBefore = state.entries
    .slice(0, state.pos)
    .filter((entry) => idOf(entry.track) === trackId).length;
  const entries = state.entries.filter((entry) => idOf(entry.track) !== trackId);
  const pos = state.pos - removedBefore;
  const active = state.active && !playingGone;
  if (!active && pos >= entries.length) return emptyQueue();
  return { entries, pos, active, resume: state.resume };
}

export type QueueRowStatus = "played" | "playing" | "upcoming";

export function queueRows<T>(state: QueueState<T>): { entry: QueueEntry<T>; status: QueueRowStatus }[] {
  return state.entries.map((entry, index) => ({
    entry,
    status: index < state.pos
      ? "played"
      : index === state.pos && state.active
        ? "playing"
        : "upcoming",
  }));
}
