package com.cany38.turkify;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * The parsing that stands between another phone and this one's files. Every
 * value here arrives off the wire, so the tests are about what is refused as
 * much as what is accepted.
 */
public class TurkifyLanServerTest {
    @Test
    public void readsTheRequestedByteRange() {
        assertArrayEquals(new long[] { 10, 19 }, TurkifyLanServer.parseRange("bytes=10-19", 100));
        assertArrayEquals(new long[] { 10, 99 }, TurkifyLanServer.parseRange("bytes=10-", 100));
        // The suffix form asks for the last N bytes, not bytes 0..N.
        assertArrayEquals(new long[] { 80, 99 }, TurkifyLanServer.parseRange("bytes=-20", 100));
        // An end past the file is clamped rather than refused, as HTTP expects.
        assertArrayEquals(new long[] { 90, 99 }, TurkifyLanServer.parseRange("bytes=90-500", 100));
    }

    @Test
    public void refusesRangesItCannotSatisfy() {
        assertNull(TurkifyLanServer.parseRange("items=0-1", 100));
        assertNull(TurkifyLanServer.parseRange("bytes=100-120", 100));
        assertNull(TurkifyLanServer.parseRange("bytes=20-10", 100));
        assertNull(TurkifyLanServer.parseRange("bytes=abc-def", 100));
        // Multipart ranges would need a multipart body; one range or none.
        assertNull(TurkifyLanServer.parseRange("bytes=0-1,5-6", 100));
    }

    @Test
    public void servesOnlyTrackAndCoverTypes() {
        assertEquals("audio/mpeg", TurkifyLanServer.contentTypeFor("Sezen Aksu - Firuze.mp3"));
        assertEquals("audio/wav", TurkifyLanServer.contentTypeFor("sample.wav"));
        assertEquals("audio/aac", TurkifyLanServer.contentTypeFor("sample.aac"));
        assertEquals("audio/flac", TurkifyLanServer.contentTypeFor("sample.flac"));
        assertEquals("audio/x-ms-wma", TurkifyLanServer.contentTypeFor("sample.wma"));
        assertEquals("video/mp4", TurkifyLanServer.contentTypeFor("video.mp4"));
        assertEquals("video/x-matroska", TurkifyLanServer.contentTypeFor("video.mkv"));
        assertEquals("video/quicktime", TurkifyLanServer.contentTypeFor("video.mov"));
        assertEquals("video/x-msvideo", TurkifyLanServer.contentTypeFor("video.avi"));
        assertEquals("audio/webm", TurkifyLanServer.contentTypeFor("ACIDO 2 - Super Slowed.WEBM"));
        assertEquals("image/jpeg", TurkifyLanServer.contentTypeFor("cover-1.jpg"));
        // The bookkeeping files in the same folder are not for sharing.
        assertNull(TurkifyLanServer.contentTypeFor(".turkify-library.json"));
        assertNull(TurkifyLanServer.contentTypeFor("notes.txt"));
        assertNull(TurkifyLanServer.contentTypeFor("noextension"));
    }

    @Test
    public void letsVideosPastTheAudioCap() {
        long audioCap = 200L * 1024 * 1024;
        long videoCap = 4096L * 1024 * 1024;
        // A 671 MB downloaded video came back 404 under the old single cap.
        assertEquals(videoCap, TurkifyLanServer.maxServedBytes("533985bede154834b2facf99ac029922.mp4"));
        assertEquals(videoCap, TurkifyLanServer.maxServedBytes("clip.MKV"));
        assertEquals(videoCap, TurkifyLanServer.maxServedBytes("podcast.webm"));
        assertEquals(audioCap, TurkifyLanServer.maxServedBytes("Sezen Aksu - Firuze.mp3"));
        assertEquals(audioCap, TurkifyLanServer.maxServedBytes("cover-1.jpg"));
        // The puller on the other end has to accept what this side serves.
        assertEquals(videoCap, TurkifyTransfer.maxBytesFor("533985bede154834b2facf99ac029922.mp4"));
        assertEquals(audioCap, TurkifyTransfer.maxBytesFor("Sezen Aksu - Firuze.mp3"));
    }

    @Test
    public void picksTheNamedCookieOutOfTheHeader() {
        assertEquals("abc", TurkifyLanServer.cookieValue("turkify_lan=abc", "turkify_lan"));
        assertEquals("abc",
                TurkifyLanServer.cookieValue("other=1; turkify_lan=abc; third=2", "turkify_lan"));
        // A prefix match would accept the wrong cookie entirely.
        assertNull(TurkifyLanServer.cookieValue("turkify_lan_extra=abc", "turkify_lan"));
        assertNull(TurkifyLanServer.cookieValue(null, "turkify_lan"));
    }

    @Test
    public void comparesTokensWithoutReturningEarly() {
        assertTrue(TurkifyLanServer.constantTimeEquals("s3cret-token", "s3cret-token"));
        assertFalse(TurkifyLanServer.constantTimeEquals("s3cret-token", "s3cret-tokeX"));
        // A length difference must fail too, not read past the shorter value.
        assertFalse(TurkifyLanServer.constantTimeEquals("s3cret-token", "s3cret"));
        assertFalse(TurkifyLanServer.constantTimeEquals("s3cret", ""));
    }

    @Test
    public void decodesTheRequestedFileName() {
        assertEquals("Sezen Aksu - Firuze.mp3",
                TurkifyLanServer.queryValue("f=Sezen%20Aksu%20-%20Firuze.mp3", "f"));
        // "format" must not answer a lookup for "f".
        assertNull(TurkifyLanServer.queryValue("format=opus", "f"));
        assertNull(TurkifyLanServer.queryValue("", "f"));
    }
}
