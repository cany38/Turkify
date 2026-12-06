/**
 * Keeps this machine's anonymous YouTube traffic under the bot check.
 *
 * Too many unsigned requests from one address and YouTube answers "Sign in
 * to confirm you're not a bot" - and from then on blocks everything from that
 * address, playback and downloads included, for hours. Codec badges are the
 * one kind of request nobody asked for, so they are the part that gives way:
 * spaced out, capped per minute, and switched off entirely for a while as
 * soon as any request meets the check.
 *
 * State lives on globalThis so the dev server's HMR keeps a single limiter.
 */

/** Minimum time between two badge runs of yt-dlp. */
export const BADGE_GAP_MS = 5_000;
/** Badge runs allowed in any rolling minute. */
export const BADGE_MAX_PER_MINUTE = 6;
/** How long badges stay off after a request met the bot check. */
export const BOT_CHECK_COOLDOWN_MS = 30 * 60 * 1000;

const MINUTE_MS = 60_000;

// The real check and plain rate limiting. A bare 403 is left out on purpose:
// an expired stream address answers 403 too, and that is no reason to stop.
//
// 429 is bounded to HTTP response / status / error contexts so that durations
// (e.g. 04:29), bitrates, or byte counts never lock YouTube badges for 30 minutes.
//
// "Sign in to confirm your age" is left out too, and that one mattered: the
// old pattern matched any "sign in to confirm", so a single age-restricted
// video in a search result switched every codec badge off for half an hour.
// The age gate is per video and has nothing to do with rate limiting.
// "Please sign in. This helps protect our community." is likewise per video
// and is answered by the embedded-player fallback, not by backing off.
const BOT_CHECK =
  /(?:not a bot|too many requests|(?:HTTP(?:\s+Error)?|status(?:\s+code)?|code|error|returned)\s*:?\s*429\b|\b429\s+Too Many Requests\b)/i;

interface LimiterState {
  starts: number[];
  cooldownUntil: number;
}

const limiterGlobal = globalThis as typeof globalThis & {
  __turkifyYoutubeLimiter?: LimiterState;
};
const state = (limiterGlobal.__turkifyYoutubeLimiter ??= { starts: [], cooldownUntil: 0 });

export function isYoutubeBotCheck(output: string): boolean {
  return BOT_CHECK.test(output);
}

/** Fed with a failed yt-dlp run's output; a bot check switches badges off. */
export function noteYoutubeFailure(output: string, now = Date.now()): void {
  if (!isYoutubeBotCheck(output)) return;
  state.cooldownUntil = Math.max(state.cooldownUntil, now + BOT_CHECK_COOLDOWN_MS);
}

export function youtubeCooldownRemaining(now = Date.now()): number {
  return Math.max(0, state.cooldownUntil - now);
}

/** How long the next badge run has to wait; 0 means it may start now. */
export function badgeWaitMs(now = Date.now()): number {
  state.starts = state.starts.filter((start) => now - start < MINUTE_MS);
  let wait = 0;
  const last = state.starts[state.starts.length - 1];
  if (last !== undefined) wait = Math.max(wait, last + BADGE_GAP_MS - now);
  if (state.starts.length >= BADGE_MAX_PER_MINUTE) {
    const oldestInWindow = state.starts[state.starts.length - BADGE_MAX_PER_MINUTE];
    wait = Math.max(wait, oldestInWindow + MINUTE_MS - now);
  }
  return Math.max(0, wait);
}

export function markBadgeStart(now = Date.now()): void {
  state.starts.push(now);
}

/**
 * Claims the next badge slot for `now` and records it straight away, so a
 * second caller computes its wait from this reservation instead of waking on
 * the same timer and racing for the same slot. Returns when the slot opens.
 */
function reserveBadgeSlot(now: number): number {
  const slot = now + badgeWaitMs(now);
  state.starts.push(slot);
  return slot;
}

/** Drops a reservation that will never run; other callers' slots stay put. */
function releaseBadgeSlot(slot: number): void {
  const index = state.starts.indexOf(slot);
  if (index >= 0) state.starts.splice(index, 1);
}

function sleep(milliseconds: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Waits for a badge slot and takes it. "cooldown" while a bot check is fresh,
 * "aborted" when the caller gave up first; "ok" means the run may start.
 */
export async function takeBadgeSlot(signal: AbortSignal): Promise<"ok" | "cooldown" | "aborted"> {
  if (signal.aborted) return "aborted";
  if (youtubeCooldownRemaining() > 0) return "cooldown";
  // Reserve the slot before waiting: simultaneous callers then hold distinct
  // times instead of all waking together for one slot.
  const slot = reserveBadgeSlot(Date.now());
  let taken = false;
  try {
    for (;;) {
      if (signal.aborted) return "aborted";
      if (youtubeCooldownRemaining() > 0) return "cooldown";
      const now = Date.now();
      if (now >= slot) {
        taken = true;
        return "ok";
      }
      if (!(await sleep(slot - now, signal))) return "aborted";
    }
  } finally {
    // An aborted waiter or one that met a cooldown must not leave a ghost
    // reservation behind; it would push every later badge back.
    if (!taken) releaseBadgeSlot(slot);
  }
}

/** Tests only. */
export function resetYoutubeLimiter(): void {
  state.starts = [];
  state.cooldownUntil = 0;
}
