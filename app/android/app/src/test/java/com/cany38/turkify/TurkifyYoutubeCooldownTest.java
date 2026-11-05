package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import org.junit.Before;
import org.junit.Test;

public class TurkifyYoutubeCooldownTest {
    private static final String BOT_CHECK =
            "ERROR: [youtube] KjTyZwLAZKY: Sign in to confirm you're not a bot.";

    @Before
    public void reset() {
        TurkifyYoutubeCooldown.reset();
    }

    @Test
    public void badgeRunsAreSpacedOutByTheGap() {
        long t = 1_000_000L;
        assertEquals(0L, TurkifyYoutubeCooldown.waitMs(t));
        TurkifyYoutubeCooldown.markStart(t);
        assertEquals(TurkifyYoutubeCooldown.BADGE_GAP_MS - 1_000L, TurkifyYoutubeCooldown.waitMs(t + 1_000L));
        assertEquals(0L, TurkifyYoutubeCooldown.waitMs(t + TurkifyYoutubeCooldown.BADGE_GAP_MS));
    }

    @Test
    public void noMoreThanTheCapStartInAnyMinute() {
        long t = 1_000_000L;
        for (int index = 0; index < TurkifyYoutubeCooldown.BADGE_MAX_PER_MINUTE; index++) {
            TurkifyYoutubeCooldown.markStart(t + index * TurkifyYoutubeCooldown.BADGE_GAP_MS);
        }
        long afterLast = t + TurkifyYoutubeCooldown.BADGE_MAX_PER_MINUTE * TurkifyYoutubeCooldown.BADGE_GAP_MS;
        // The gap alone would allow a run here; the minute window does not.
        assertEquals(t + 60_000L - afterLast, TurkifyYoutubeCooldown.waitMs(afterLast));
        assertEquals(0L, TurkifyYoutubeCooldown.waitMs(t + 60_000L));
    }

    @Test
    public void theBotCheckIsRecognisedAndAnExpiredAddressIsNot() {
        assertTrue(TurkifyYoutubeCooldown.isBotCheck(new IOException(BOT_CHECK)));
        assertTrue(TurkifyYoutubeCooldown.isBotCheck(new IOException("HTTP Error 429: Too Many Requests")));
        assertTrue(TurkifyYoutubeCooldown.isBotCheck(new RuntimeException("wrapped", new IOException(BOT_CHECK))));
        assertFalse(TurkifyYoutubeCooldown.isBotCheck(new IOException("HTTP Error 403: Forbidden")));
        assertFalse(TurkifyYoutubeCooldown.isBotCheck(null));
    }

    @Test
    public void aBotCheckSwitchesBadgesOff() {
        TurkifyYoutubeCooldown.noteFailure(new IOException("HTTP Error 403: Forbidden"));
        assertEquals(0L, TurkifyYoutubeCooldown.cooldownRemaining());
        assertEquals(TurkifyYoutubeCooldown.Slot.OK, TurkifyYoutubeCooldown.takeBadgeSlot(() -> false));

        TurkifyYoutubeCooldown.noteFailure(new IOException(BOT_CHECK));
        assertTrue(TurkifyYoutubeCooldown.cooldownRemaining() > TurkifyYoutubeCooldown.BOT_CHECK_COOLDOWN_MS - 5_000L);
        assertEquals(TurkifyYoutubeCooldown.Slot.COOLDOWN, TurkifyYoutubeCooldown.takeBadgeSlot(() -> false));
    }

    @Test
    public void aProbeCutLooseGivesUpItsWait() {
        assertEquals(TurkifyYoutubeCooldown.Slot.OK, TurkifyYoutubeCooldown.takeBadgeSlot(() -> false));
        // The next slot is a gap away; the caller is already gone.
        assertEquals(TurkifyYoutubeCooldown.Slot.ABORTED, TurkifyYoutubeCooldown.takeBadgeSlot(() -> true));
    }
}
