package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import static org.junit.Assert.assertTrue;

import static org.junit.Assert.assertFalse;

import org.junit.Test;

public class BridgeRequestValidatorTest {
    @Test
    public void acceptsOnlyLocalApiRoutes() throws Exception {
        Class<?> validator = Class.forName("com.cany38.turkify.BridgeRequestValidator");
        var routeFor = validator.getMethod("routeFor", String.class);

        assertEquals("/api/search", routeFor.invoke(null, "/api/search?q=daft+punk"));
        assertNull(routeFor.invoke(null, "https://evil.example/api/search"));
        assertNull(routeFor.invoke(null, "/covers/demo.svg"));
        assertNull(routeFor.invoke(null, "/api/library/../secrets"));
        assertNull(routeFor.invoke(null, "/api/library/%2e%2e/secrets"));
    }

    @Test
    public void acceptsOnlyPlainSupportedAudioFileNames() throws Exception {
        Class<?> validator = Class.forName("com.cany38.turkify.BridgeRequestValidator");
        var safeAudioFileName = validator.getMethod("safeAudioFileName", String.class);

        assertEquals("track-01.m4a", safeAudioFileName.invoke(null, "track-01.m4a"));
        assertNull(safeAudioFileName.invoke(null, "../track.m4a"));
        assertNull(safeAudioFileName.invoke(null, "folder/track.m4a"));
        assertEquals("track.mp3", safeAudioFileName.invoke(null, "track.mp3"));
        assertNull(safeAudioFileName.invoke(null, "track.exe"));
    }

    /**
     * Which bundle a page is asking for. Getting this wrong is not cosmetic:
     * answering "what did another device give me" with this device's own
     * staged snapshot is what left a finished transfer with no API keys, no
     * per-song remix profiles and an empty Most Played.
     */
    @Test
    public void tellsTheReceivedBundleApartFromThisDevicesOwn() {
        assertTrue(BridgeRequestValidator.wantsPulledBundle("/api/device-keys?pulled=1"));
        assertTrue(BridgeRequestValidator.wantsPulledBundle("/api/device-keys?a=b&pulled=1"));
        assertTrue(BridgeRequestValidator.wantsPulledBundle("/api/device-keys?pulled=1&a=b"));

        // The plain route is a paired device asking for this one's offer.
        assertFalse(BridgeRequestValidator.wantsPulledBundle("/api/device-keys"));
        assertFalse(BridgeRequestValidator.wantsPulledBundle(null));
        // A substring match would have accepted these.
        assertFalse(BridgeRequestValidator.wantsPulledBundle("/api/device-keys?notpulled=1"));
        assertFalse(BridgeRequestValidator.wantsPulledBundle("/api/device-keys?pulled=10"));
        assertFalse(BridgeRequestValidator.wantsPulledBundle("/api/device-keys?pulled=0"));
        assertFalse(BridgeRequestValidator.wantsPulledBundle("/api/media?f=pulled=1.mp3"));
    }
}
