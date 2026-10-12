/** A playback request jumps ahead of cosmetic probes: sound is what the user is waiting for. */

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

/** Reports that a playback resolve started; calling the returned function once releases. */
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

/** Waits until playback resolving finishes; returns instantly when idle. */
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
