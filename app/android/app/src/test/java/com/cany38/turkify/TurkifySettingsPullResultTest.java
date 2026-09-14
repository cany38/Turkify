package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class TurkifySettingsPullResultTest {
    @Test
    public void reportsPulledHistoryWithoutAllowingNegativeCounts() {
        TurkifySettingsPullResult pulled = TurkifySettingsPullResult.pulled(4);
        TurkifySettingsPullResult clamped = TurkifySettingsPullResult.pulled(-5);

        assertEquals("pulled", pulled.state);
        assertEquals(4, pulled.historyEntries);
        assertNull(pulled.error);
        assertEquals(0, clamped.historyEntries);
    }

    @Test
    public void distinguishesMissingStagingFromTransferErrors() {
        TurkifySettingsPullResult missing = TurkifySettingsPullResult.notStaged();
        TurkifySettingsPullResult failed = TurkifySettingsPullResult.error("x".repeat(500));

        assertEquals("not_staged", missing.state);
        assertNull(missing.error);
        assertEquals("error", failed.state);
        assertTrue(failed.error.length() <= 320);
        assertEquals(0, failed.historyEntries);
    }
}
