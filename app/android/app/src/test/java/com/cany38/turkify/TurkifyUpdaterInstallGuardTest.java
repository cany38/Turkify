package com.cany38.turkify;

import static org.junit.Assert.assertThrows;

import org.junit.Test;

/** Browser release handoff requires a newer version and the official GitHub repo URL. */
public class TurkifyUpdaterInstallGuardTest {
    private static TurkifyUpdater.Manifest manifest(long code, String url) {
        return new TurkifyUpdater.Manifest(code, "1.1.104", url, "a".repeat(64), 1234, "notes");
    }

    @Test
    public void releaseOpenRequiresNewerCodeAndOfficialRepoPrefix() throws Exception {
        String validUrl = "https://github.com/cany38/Turkify/releases/download/v1.1.0/Turkify-Android.apk";
        TurkifyUpdater.validateReleaseOpen(manifest(149, validUrl), 148);
        assertThrows(Exception.class, () -> TurkifyUpdater.validateReleaseOpen(
                manifest(148, validUrl), 148));
        assertThrows(Exception.class, () -> TurkifyUpdater.validateReleaseOpen(
                manifest(149, "https://example.invalid/Turkify-Android.apk"), 148));
        assertThrows(Exception.class, () -> TurkifyUpdater.validateReleaseOpen(
                manifest(149, null), 148));
    }
}
