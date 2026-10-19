/** What the page tells the native media card (the notification and lock screen). */
export interface NativePlaybackSnapshot {
  playing: boolean;
  title: string | null;
  artist: string | null;
  cover: string | null;
  /** https cover of a song that is not downloaded; the native side caches it. */
  coverUrl: string | null;
  position: number;
  duration: number;
  playbackRate: number;
  liked: boolean;
}

export interface SentNativePlayback {
  snapshot: NativePlaybackSnapshot;
  /** Date.now() when it was sent. */
  at: number;
}

/** How far, in seconds, the card's own clock may be off before it is corrected. */
const POSITION_DRIFT_SECONDS = 2;

/**
 * Whether the card needs a new report. The native side runs the clock on
 * from the last position at the last speed, so the song simply playing on is
 * no change; a seek, a stall or a restart shows up as the position leaving
 * that clock.
 */
export function nativePlaybackChanged(
  sent: SentNativePlayback | null,
  next: NativePlaybackSnapshot | null,
  now: number,
): boolean {
  if (!next) return false;
  if (!sent) return true;
  const last = sent.snapshot;
  if (
    last.playing !== next.playing ||
    last.title !== next.title ||
    last.artist !== next.artist ||
    last.cover !== next.cover ||
    last.coverUrl !== next.coverUrl ||
    last.liked !== next.liked ||
    last.playbackRate !== next.playbackRate ||
    Math.abs(last.duration - next.duration) >= 1
  ) {
    return true;
  }
  const expected = last.playing
    ? last.position + ((now - sent.at) / 1000) * last.playbackRate
    : last.position;
  return Math.abs(next.position - expected) > POSITION_DRIFT_SECONDS;
}
