package com.cany38.turkify;

import java.util.ArrayDeque;
import java.util.Locale;
import java.util.function.BooleanSupplier;

/**
 * Keeps the phone's anonymous YouTube traffic under the bot check, the same
 * rules as the desktop's youtube-cooldown.
 *
 * Too many unsigned requests from one address and YouTube answers "Sign in
 * to confirm you're not a bot" - and from then on blocks everything from that
 * address, playback and downloads included, for hours. On the home Wi-Fi the
 * phone and the computer share that address. Codec badges are the one kind
 * of request nobody asked for, so they are the part that gives way: spaced
 * out, capped per minute, and switched off for a while as soon as any
 * request meets the check.
 */
final class TurkifyYoutubeCooldown {
    static final long BADGE_GAP_MS = 5_000L;
    static final int BADGE_MAX_PER_MINUTE = 6;
    static final long BOT_CHECK_COOLDOWN_MS = 30L * 60L * 1000L;
    private static final long MINUTE_MS = 60_000L;
    /** Sleeps in short steps so a playback cut is noticed quickly. */
    private static final long SLEEP_STEP_MS = 250L;

    enum Slot { OK, COOLDOWN, ABORTED }

    private static final ArrayDeque<Long> STARTS = new ArrayDeque<>();
    private static long cooldownUntil;

    private TurkifyYoutubeCooldown() {}

    /**
     * The real check and plain rate limiting. A bare 403 is left out on
     * purpose: an expired stream address answers 403 too.
     */
    static boolean isBotCheck(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            String message = current.getMessage();
            if (message == null) continue;
            String lower = message.toLowerCase(Locale.ROOT);
            if (lower.contains("sign in to confirm")
                    || lower.contains("not a bot")
                    // turkify_downloader.py rewrites the bot check to these texts.
                    || lower.contains("geçici blokladı")
                    || lower.contains("hız limiti")
                    || lower.contains("http error 429")
                    || lower.contains("too many requests")) {
                return true;
            }
        }
        return false;
    }

    /** Fed with any failed YouTube request; a bot check switches badges off. */
    static synchronized void noteFailure(Throwable error) {
        if (!isBotCheck(error)) return;
        cooldownUntil = Math.max(cooldownUntil, System.currentTimeMillis() + BOT_CHECK_COOLDOWN_MS);
    }

    static synchronized long cooldownRemaining() {
        return Math.max(0L, cooldownUntil - System.currentTimeMillis());
    }

    /** How long the next badge run has to wait; 0 means it may start now. */
    static synchronized long waitMs(long now) {
        while (!STARTS.isEmpty() && now - STARTS.peekFirst() >= MINUTE_MS) STARTS.pollFirst();
        long wait = 0L;
        Long last = STARTS.peekLast();
        if (last != null) wait = Math.max(wait, last + BADGE_GAP_MS - now);
        if (STARTS.size() >= BADGE_MAX_PER_MINUTE) {
            // Only the last minute is kept: the run MAX places back is the one
            // whose minute has to pass before another may start.
            Long[] window = STARTS.toArray(new Long[0]);
            long oldestCounted = window[window.length - BADGE_MAX_PER_MINUTE];
            wait = Math.max(wait, oldestCounted + MINUTE_MS - now);
        }
        return Math.max(0L, wait);
    }

    static synchronized void markStart(long now) {
        STARTS.addLast(now);
    }

    /** Waits for a badge slot and takes it, unless cooling down or cut loose first. */
    static Slot takeBadgeSlot(BooleanSupplier aborted) {
        for (;;) {
            if (aborted.getAsBoolean()) return Slot.ABORTED;
            if (cooldownRemaining() > 0L) return Slot.COOLDOWN;
            synchronized (TurkifyYoutubeCooldown.class) {
                long now = System.currentTimeMillis();
                if (waitMs(now) == 0L) {
                    markStart(now);
                    return Slot.OK;
                }
            }
            try {
                Thread.sleep(Math.min(SLEEP_STEP_MS, Math.max(1L, waitMs(System.currentTimeMillis()))));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return Slot.ABORTED;
            }
        }
    }

    /** Tests only. */
    static synchronized void reset() {
        STARTS.clear();
        cooldownUntil = 0L;
    }
}
