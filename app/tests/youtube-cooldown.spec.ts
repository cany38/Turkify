import { expect, test } from "@playwright/test";

import {
  BADGE_GAP_MS,
  BADGE_MAX_PER_MINUTE,
  BOT_CHECK_COOLDOWN_MS,
  badgeWaitMs,
  isYoutubeBotCheck,
  markBadgeStart,
  noteYoutubeFailure,
  resetYoutubeLimiter,
  takeBadgeSlot,
  youtubeCooldownRemaining,
} from "../src/lib/youtube-cooldown";

const BOT_CHECK_LINE =
  "ERROR: [youtube] KjTyZwLAZKY: Sign in to confirm you're not a bot. Use --cookies-from-browser";

test.beforeEach(() => resetYoutubeLimiter());

test("badge runs are spaced out by the gap", () => {
  const t = 1_000_000;
  expect(badgeWaitMs(t)).toBe(0);
  markBadgeStart(t);
  expect(badgeWaitMs(t + 1_000)).toBe(BADGE_GAP_MS - 1_000);
  expect(badgeWaitMs(t + BADGE_GAP_MS)).toBe(0);
});

test("no more than the per-minute cap start in any rolling minute", () => {
  const t = 1_000_000;
  for (let index = 0; index < BADGE_MAX_PER_MINUTE; index += 1) {
    markBadgeStart(t + index * BADGE_GAP_MS);
  }
  const afterLast = t + (BADGE_MAX_PER_MINUTE - 1) * BADGE_GAP_MS + BADGE_GAP_MS;
  // The gap alone would allow a run here; the minute window does not.
  expect(badgeWaitMs(afterLast)).toBe(t + 60_000 - afterLast);
  expect(badgeWaitMs(t + 60_000)).toBe(0);
});

test("a bot check switches badges off for the cooldown", () => {
  const t = 1_000_000;
  noteYoutubeFailure(BOT_CHECK_LINE, t);
  expect(youtubeCooldownRemaining(t + 1)).toBe(BOT_CHECK_COOLDOWN_MS - 1);
  expect(youtubeCooldownRemaining(t + BOT_CHECK_COOLDOWN_MS)).toBe(0);
});

test("rate limiting counts as a bot check, an expired stream address does not", () => {
  expect(isYoutubeBotCheck("ERROR: unable to download video data: HTTP Error 429: Too Many Requests")).toBe(true);
  expect(isYoutubeBotCheck(BOT_CHECK_LINE)).toBe(true);
  expect(isYoutubeBotCheck("ERROR: unable to download video data: HTTP Error 403: Forbidden")).toBe(false);
  noteYoutubeFailure("HTTP Error 403: Forbidden");
  expect(youtubeCooldownRemaining()).toBe(0);
});

test("a slot is refused while cooling down, and given up when the caller aborts", async () => {
  expect(await takeBadgeSlot(new AbortController().signal)).toBe("ok");

  const aborted = new AbortController();
  aborted.abort();
  expect(await takeBadgeSlot(aborted.signal)).toBe("aborted");

  // The next slot has to wait out the gap; the caller leaves before it opens.
  const leaving = new AbortController();
  const pending = takeBadgeSlot(leaving.signal);
  setTimeout(() => leaving.abort(), 20);
  expect(await pending).toBe("aborted");

  noteYoutubeFailure(BOT_CHECK_LINE);
  expect(await takeBadgeSlot(new AbortController().signal)).toBe("cooldown");
});

test("an aborted waiter releases its reserved slot", async () => {
  expect(await takeBadgeSlot(new AbortController().signal)).toBe("ok");

  const leaving = new AbortController();
  const pending = takeBadgeSlot(leaving.signal);
  setTimeout(() => leaving.abort(), 20);
  expect(await pending).toBe("aborted");

  // Only the first real start remains; the ghost reservation would add a
  // second gap and push the next badge much further out.
  expect(badgeWaitMs(Date.now())).toBeLessThan(BADGE_GAP_MS);
});

test("a waiter that meets a cooldown releases its reserved slot", async () => {
  // Put the next slot a short, known distance away instead of a full gap.
  markBadgeStart(Date.now() - BADGE_GAP_MS + 250);
  const pending = takeBadgeSlot(new AbortController().signal);
  setTimeout(() => noteYoutubeFailure(BOT_CHECK_LINE), 20);
  expect(await pending).toBe("cooldown");

  expect(badgeWaitMs(Date.now())).toBeLessThan(1_000);
});
