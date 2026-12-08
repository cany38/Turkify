package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class TurkifyInstagramTest {
    @Test
    public void canonicalizesEverySupportedPublicForm() {
        assertLink("https://www.instagram.com/reel/ABCDE12345/?igsh=tracking", "reel", "ABCDE12345");
        assertLink("HTTPS://WWW.INSTAGRAM.COM/reel/ABCDE12345/?igsh=tracking", "reel", "ABCDE12345");
        assertLink("https://www.instagram.com/reels/ABCDE12345/", "reel", "ABCDE12345");
        assertLink("https://instagram.com/p/ABCDE12345/?utm_source=x", "p", "ABCDE12345");
        assertLink("instagram.com/p/ABCDE12345", "p", "ABCDE12345");
        assertLink("https://m.instagram.com/tv/ABCDE12345/", "tv", "ABCDE12345");
        assertLink("https://www.instagram.com/share/ABCDE12345", "p", "ABCDE12345");
        assertLink("https://www.instagram.com/share/reel/ABCDE12345", "p", "ABCDE12345");
        assertLink("https://instagr.am/p/ABCDE12345", "p", "ABCDE12345");
        assertLink("https://www.instagram.com:443/p/ABCDE12345/", "p", "ABCDE12345");
    }

    @Test
    public void rejectsForeignHostsCredentialsPortsAndBadShortcodes() {
        String[] bad = {
                "https://instagram.com.evil.example/p/ABCDE12345/",
                "https://www.instagram.com.evil.example/p/ABCDE12345/",
                "https://www.instagram.com@evil.example/p/ABCDE12345/",
                "https://evil.example@instagram.com/p/ABCDE12345/",
                "https://instagram.com./p/ABCDE12345/",
                "https://127.0.0.1/p/ABCDE12345/",
                "https://localhost/p/ABCDE12345/",
                "https://www.instagram.com:444/p/ABCDE12345/",
                "https://www.instagram.com/p/shor/",
                "https://www.instagram.com/p/ABCDE12345@evil.example/",
                "ftp://instagram.com/p/ABCDE12345/",
                "https://instagr.am/reel/ABCDE12345/",
        };
        for (String value : bad) assertNull(value, TurkifyInstagram.parse(value));
    }

    @Test
    public void mediaUrlsRequireHttpsAllowlistedPublicHosts() {
        assertTrue(TurkifyInstagram.isAllowedMediaUrl("https://scontent.cdninstagram.com/v/image.jpg"));
        assertTrue(TurkifyInstagram.isAllowedMediaUrl("https://scontent.xx.fbcdn.net/video.mp4"));
        assertTrue(TurkifyInstagram.isAllowedMediaUrl("https://cdninstagram.com/v/image.jpg"));
        assertTrue(TurkifyInstagram.isAllowedMediaUrl("https://lookaside.facebook.com/x.jpg"));
        assertFalse(TurkifyInstagram.isAllowedMediaUrl("http://scontent.cdninstagram.com/v/image.jpg"));
        assertFalse(TurkifyInstagram.isAllowedMediaUrl("https://fbcdn.net.evil.example/video.mp4"));
        assertFalse(TurkifyInstagram.isAllowedMediaUrl("https://evil-cdninstagram.com/video.mp4"));
        assertFalse(TurkifyInstagram.isAllowedMediaUrl("https://user@scontent.cdninstagram.com/video.mp4"));
        assertFalse(TurkifyInstagram.isAllowedMediaUrl("https://scontent.cdninstagram.com:444/video.mp4"));
        assertFalse(TurkifyInstagram.isAllowedMediaUrl("https://127.0.0.1/video.mp4"));
        assertFalse(TurkifyInstagram.isAllowedMediaUrl("https://169.254.169.254/video.mp4"));
        assertFalse(TurkifyInstagram.isAllowedMediaUrl("https://[::1]/video.mp4"));
    }

    @Test
    public void privateAndLocalHostsAreRecognised() {
        assertTrue(TurkifyInstagram.isPrivateOrLocalHost("localhost"));
        assertTrue(TurkifyInstagram.isPrivateOrLocalHost("foo.localhost"));
        assertTrue(TurkifyInstagram.isPrivateOrLocalHost("10.0.0.1"));
        assertTrue(TurkifyInstagram.isPrivateOrLocalHost("127.0.0.1."));
        assertTrue(TurkifyInstagram.isPrivateOrLocalHost("192.168.1.1"));
        assertTrue(TurkifyInstagram.isPrivateOrLocalHost("172.16.0.1"));
        assertTrue(TurkifyInstagram.isPrivateOrLocalHost("100.64.0.1"));
        assertTrue(TurkifyInstagram.isPrivateOrLocalHost("::1"));
        assertTrue(TurkifyInstagram.isPrivateOrLocalHost("fe80::1"));
        assertFalse(TurkifyInstagram.isPrivateOrLocalHost("cdninstagram.com"));
        assertFalse(TurkifyInstagram.isPrivateOrLocalHost("8.8.8.8"));
    }

    @Test
    public void downloadIdentityUsesTheSameInstagramShortcode() throws Exception {
        JSONObject payload = new JSONObject()
                .put("instagramUrl", "https://www.instagram.com/reel/ABCDE12345/?igsh=x");
        assertEquals("instagram-ABCDE12345", TurkifyStorage.externalIdFor(payload, "instagram"));
        assertNull(TurkifyStorage.externalIdFor(
                new JSONObject().put("instagramUrl", "https://evil.example/reel/ABCDE12345/"),
                "instagram"));
    }

    private static void assertLink(String input, String kind, String shortcode) {
        TurkifyInstagram.Link link = TurkifyInstagram.parse(input);
        assertNotNull(input, link);
        assertEquals(kind, link.kind);
        assertEquals(shortcode, link.shortcode);
        assertEquals("https://www.instagram.com/" + kind + "/" + shortcode + "/", link.canonicalUrl);
    }
}