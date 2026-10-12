/** iOS/Safari `navigator.audioSession`: without it the page is "ambient" audio that ducks and stops at lock. No-op elsewhere. */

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
