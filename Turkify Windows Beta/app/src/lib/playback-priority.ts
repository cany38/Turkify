/**
 * A playback request jumps ahead of cosmetic probes.
 *
 * The `/api/format` probe that fills the codec badge also runs yt-dlp and
 * takes seconds. When the user taps a track, sound is what they are waiting
 * for; the badge can wait. This gate stops new badge probes while a playback
 * source resolves. An ongoing probe is not cut, only the next one is held.
 *
 * Counts at module level: several resolves can overlap (fast tapping), and
 * the gate opens only after all of them finish.
 */

let active = 0;
const waiters = new Set<() => void>();

function release(): void {
  active = Math.max(0, active - 1);
  if (active === 0) {
    // Loop over a copy: a woken waiter may re-register.
    for (const wake of [...waiters]) {
      waiters.delete(wake);
      wake();
    }
  }
}

/**
 * Reports that a playback resolve started. Calling the returned function
 * once releases; calling it twice does not corrupt the counter.
 */
export function beginPlaybackResolve(): () => void {
  active += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
  };
}

export function isPlaybackResolving(): boolean {
  return active > 0;
}

/**
 * Waits until playback resolving finishes. Returns instantly when idle.
 *
 * `timeoutMs`: the gate must not stay shut forever. A leaked resolve (an
 * unexpected error path) gets an upper bound so badges never stall for good.
 */
export function waitForIdlePlayback(timeoutMs = 30_000): Promise<void> {
  if (active === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      waiters.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    waiters.add(finish);
  });
}

/** Testing only: resets the counter and the waiters. */
export function resetPlaybackPriority(): void {
  active = 0;
  for (const wake of [...waiters]) {
    waiters.delete(wake);
    wake();
  }
}
