package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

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
}
