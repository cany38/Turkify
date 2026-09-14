package com.cany38.turkify;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class TurkifyStorageExternalIdTest {
    @Test
    public void collapsesTheDoubledSpotifyPrefixOfOlderDownloads() {
        assertEquals("spotify-6oQfI53GimM1PtejkdwcyK",
                TurkifyStorage.normalizeExternalId("spotify-spotify-6oQfI53GimM1PtejkdwcyK"));
        assertEquals("spotify-abc", TurkifyStorage.normalizeExternalId("spotify-spotify-spotify-abc"));
    }

    @Test
    public void leavesCorrectIdsAlone() {
        assertEquals("spotify-abc", TurkifyStorage.normalizeExternalId("spotify-abc"));
        assertEquals("youtube-dQw4w9WgXcQ", TurkifyStorage.normalizeExternalId("youtube-dQw4w9WgXcQ"));
        assertEquals("", TurkifyStorage.normalizeExternalId(null));
    }
}
