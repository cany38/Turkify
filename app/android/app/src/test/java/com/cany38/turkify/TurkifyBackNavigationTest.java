package com.cany38.turkify;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** Only an explicit true from the page may keep the activity in the foreground. */
public class TurkifyBackNavigationTest {
    @Test
    public void webViewResultMustBeExactlyTrue() {
        assertTrue(TurkifyBackNavigation.handledResult("true"));
        assertTrue(TurkifyBackNavigation.handledResult(" true "));
        assertFalse(TurkifyBackNavigation.handledResult("false"));
        assertFalse(TurkifyBackNavigation.handledResult("truefalse"));
        assertFalse(TurkifyBackNavigation.handledResult(null));
        assertFalse(TurkifyBackNavigation.handledResult("undefined"));
    }
}
