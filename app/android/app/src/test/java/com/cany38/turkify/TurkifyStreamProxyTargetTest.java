package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class TurkifyStreamProxyTargetTest {
    @Test
    public void keepsTheRowsTitleArtistAndDurationForTheFallback() {
        TurkifyStreamProxy.Target target = TurkifyStreamProxy.targetForParams(
                "opus", "", "Bu Partide Yalnızsın (Remastered 2011)", "Lin Pesto, Konuk",
                "", "Bu Partide Yalnızsın (Remastered 2011) Lin Pesto, Konuk", "201.4");

        assertNotNull(target);
        assertEquals("search", target.source);
        assertEquals("opus", target.format);
        assertEquals("Bu Partide Yalnızsın (Remastered 2011)", target.title);
        assertEquals("Lin Pesto, Konuk", target.artist);
        assertEquals(201, target.expectedDuration);
        assertTrue(target.key().contains("Bu Partide Yalnızsın"));
    }

    @Test
    public void cacheKeysSeparateTheSameQueryWithDifferentMetadata() {
        TurkifyStreamProxy.Target first = TurkifyStreamProxy.targetForParams(
                "aac", "", "Aynı Şarkı", "Birinci Sanatçı", "", "Aynı Şarkı", "200");
        TurkifyStreamProxy.Target second = TurkifyStreamProxy.targetForParams(
                "aac", "", "Aynı Şarkı", "İkinci Sanatçı", "", "Aynı Şarkı", "200");

        assertNotNull(first);
        assertNotNull(second);
        assertTrue(!first.key().equals(second.key()));
    }

    @Test
    public void rejectsShortQueriesAndUnsafeVideoIds() {
        assertNull(TurkifyStreamProxy.targetForParams(
                "aac", "", "", "", "", "a", "0"));
        assertNull(TurkifyStreamProxy.targetForParams(
                "aac", "", "", "", "../bad", "", "0"));
        assertNotNull(TurkifyStreamProxy.targetForParams(
                "aac", "480", "", "", "dQw4w9WgXcQ", "", "0"));
    }

    @Test
    public void parsesAnInstagramStreamTargetFromItsCanonicalPageUrl() {
        TurkifyStreamProxy.Target target = TurkifyStreamProxy.targetForParams(
                "aac", "", "Reel", "Creator", "", "", "0",
                "https://www.instagram.com/reel/ABCDE12345/?igsh=tracking");

        assertNotNull(target);
        assertEquals("instagram", target.source);
        assertEquals("https://www.instagram.com/reel/ABCDE12345/", target.value);
        assertTrue(target.key().contains("instagram"));
        assertNull(TurkifyStreamProxy.targetForParams(
                "aac", "", "", "", "", "", "0", "https://evil.example/reel/ABCDE12345/"));
    }
}