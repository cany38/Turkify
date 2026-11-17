package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.JSObject;

import org.junit.Test;

/**
 * The two guards that decide whether a bridge failure counts as YouTube
 * trouble and how large an upload body may be before it is decoded.
 */
public class TurkifyPluginGuardTest {
    @Test
    public void onlyYoutubeRoutesCanPauseEveryDownload() {
        assertTrue(TurkifyPlugin.youtubeContext("/api/youtube/link", null));
        assertTrue(TurkifyPlugin.youtubeContext("/api/youtube/trending", null));
        assertTrue(TurkifyPlugin.youtubeContext("/api/stream/resolve", null));
        assertTrue(TurkifyPlugin.youtubeContext("/api/format", null));
        assertTrue(TurkifyPlugin.youtubeContext("/api/download", "{\"source\":\"youtube\"}"));

        // A 403 or 429 from these must not stop every download.
        assertFalse(TurkifyPlugin.youtubeContext("/api/spotify/similar", null));
        assertFalse(TurkifyPlugin.youtubeContext("/api/media/save", null));
        assertFalse(TurkifyPlugin.youtubeContext("/api/download", "{\"source\":\"spotify\"}"));
        assertFalse(TurkifyPlugin.youtubeContext("/api/download", "not json"));
        assertFalse(TurkifyPlugin.youtubeContext(null, null));
    }

    @Test
    public void sizesABodyBeforeDecodingIt() {
        JSObject plain = new JSObject();
        assertEquals(1000L, TurkifyPlugin.declaredBodySize("x".repeat(1000), plain));
        assertEquals(0L, TurkifyPlugin.declaredBodySize(null, plain));

        JSObject base64 = new JSObject();
        base64.put("x-turkify-body-encoding", "base64");
        // Four base64 characters carry three bytes.
        assertEquals(3L, TurkifyPlugin.declaredBodySize("QUJD", base64));
        // The header name is matched without regard to case.
        JSObject upper = new JSObject();
        upper.put("X-Turkify-Body-Encoding", "BASE64");
        assertEquals(3L, TurkifyPlugin.declaredBodySize("QUJD", upper));
    }
}
