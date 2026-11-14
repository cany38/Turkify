/**
 * iOS/Safari exposes `navigator.audioSession`, which tells the system what
 * kind of audio this page makes. Without it Safari can treat a page as
 * "ambient" audio: it ducks under other apps and stops at screen lock, which
 * is not what a music player wants.
 *
 * The API is Safari-only and not in the DOM lib types, so it is declared here
 * and always feature-detected. On every other browser this is a no-op.
 */

type AudioSessionType = "auto" | "playback" | "transient" | "transient-solo" | "ambient" | "play-and-record";

interface AudioSessionLike {
  type?: AudioSessionType;
}

interface NavigatorWithAudioSession extends Navigator {
  audioSession?: AudioSessionLike;
}

/** Declares this page as a music player. Returns whether the hint was taken. */
export function markPlaybackAudioSession(nav: Navigator | undefined = typeof navigator !== "undefined" ? navigator : undefined): boolean {
  try {
    const session = (nav as NavigatorWithAudioSession | undefined)?.audioSession;
    if (!session) return false;
    session.type = "playback";
    return true;
  } catch {
    // A read-only or throwing implementation must never break playback.
    return false;
  }
}
