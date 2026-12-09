package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

/** Update metadata parsing and release URL guards are fail-closed. */
public class TurkifyUpdaterTest {
    @Test
    public void manifestUsesVersionCodeAndRequiresEveryField() throws Exception {
        JSONObject json = new JSONObject()
                .put("versionCode", 149)
                .put("versionName", "1.1.104")
                .put("url", "https://github.com/cany38/Turkify/releases/download/v1.1.0/Turkify-Android.apk")
                .put("sha256", "a".repeat(64))
                .put("size", 1234)
                .put("notes", "Updater and back navigation");
        TurkifyUpdater.Manifest manifest = TurkifyUpdater.parseManifest(json.toString());
        assertEquals(149L, manifest.versionCode);
        assertEquals("1.1.104", manifest.versionName);
        assertEquals(1234L, manifest.size);
        assertTrue(TurkifyUpdater.isNewer(manifest, 148L));
        assertFalse(TurkifyUpdater.isNewer(manifest, 149L));
        assertFalse(TurkifyUpdater.isNewer(manifest, 150L));

        assertThrows(Exception.class, () -> TurkifyUpdater.parseManifest(
                json.remove("sha256").toString()));
        json.put("sha256", "a".repeat(64));
        json.put("url", "http://github.com/cany38/Turkify/releases/download/v1.1.0/Turkify-Android.apk");
        assertThrows(Exception.class, () -> TurkifyUpdater.parseManifest(json.toString()));
    }
}
