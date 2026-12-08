package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.fail;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.lang.reflect.Method;

import org.json.JSONObject;
import org.junit.Test;

public class YoutubeLinkDownloadIdentityTest {
    @Test
    public void canonicalizesYoutubeLinkVariantsToTheSameVideoId() throws Exception {
        Method parser = requiredMethod("youtubeVideoId", String.class);

        assertEquals("dQw4w9WgXcQ", parser.invoke(null, "https://www.youtube.com/watch?v=dQw4w9WgXcQ"));
        assertEquals("dQw4w9WgXcQ", parser.invoke(null, "https://youtu.be/dQw4w9WgXcQ?t=42"));
        assertEquals("dQw4w9WgXcQ", parser.invoke(null, "https://music.youtube.com/embed/dQw4w9WgXcQ"));
        assertNull(parser.invoke(null, "https://example.com/watch?v=dQw4w9WgXcQ"));
    }

    @Test
    public void mapsYoutubeVideoMetadataWithTheSameCanonicalExternalId() throws Exception {
        Method mapper = requiredMethod("mapYoutubeVideo", JSONObject.class, String.class);
        JSONObject item = new JSONObject()
                .put("id", "dQw4w9WgXcQ")
                .put("snippet", new JSONObject()
                        .put("title", "Never Gonna Give You Up")
                        .put("channelTitle", "Rick Astley"))
                .put("contentDetails", new JSONObject().put("duration", "PT3M33S"));

        JSONObject track = (JSONObject) mapper.invoke(null, item, "dQw4w9WgXcQ");
        assertEquals("youtube-dQw4w9WgXcQ", track.getString("id"));
        assertEquals("youtube-dQw4w9WgXcQ", track.getString("externalId"));
        assertEquals(213, track.getInt("duration"));
    }

    @Test
    public void findsAnExistingAudioFileByExternalIdBeforeStartingAnotherDownload() throws Exception {
        Method finder = requiredMethod("findExistingAudioFile", File.class, JSONObject.class, String.class);
        Path directory = Files.createTempDirectory("turkify-duplicate-test");
        try {
            Files.write(directory.resolve("random-name.m4a"), "audio".getBytes(StandardCharsets.UTF_8));
            JSONObject metadata = new JSONObject().put("random-name.m4a", new JSONObject()
                    .put("externalId", "youtube-dQw4w9WgXcQ"));

            assertEquals("random-name.m4a", finder.invoke(null, directory.toFile(), metadata, "youtube-dQw4w9WgXcQ"));
            assertNull(finder.invoke(null, directory.toFile(), metadata, "youtube-other"));
        } finally {
            Files.deleteIfExists(directory.resolve("random-name.m4a"));
            Files.deleteIfExists(directory);
        }
    }

    @Test
    public void derivesTheSameDownloadIdentityThatMetadataStores() throws Exception {
        Method identity = TurkifyPlugin.class.getDeclaredMethod("downloadExternalId", JSONObject.class, String.class);
        identity.setAccessible(true);

        assertEquals("youtube-dQw4w9WgXcQ", identity.invoke(null,
                new JSONObject().put("videoId", "dQw4w9WgXcQ"), "youtube"));
        assertEquals("spotify-6oQfI53GimM1PtejkdwcyK", identity.invoke(null,
                new JSONObject().put("spotifyId", "spotify-6oQfI53GimM1PtejkdwcyK"), "spotify"));
        assertEquals("instagram-ABCDE12345", identity.invoke(null,
                new JSONObject().put("instagramUrl", "https://www.instagram.com/reel/ABCDE12345/"), "instagram"));
        assertNull(identity.invoke(null,
                new JSONObject().put("instagramUrl", "https://evil.example/reel/ABCDE12345/"), "instagram"));
    }

    @Test
    public void rejectsSecondReservationWhileFirstDownloadIsFinishing() throws Exception {
        Method reserve = requiredGateMethod("reserveExternalId", String.class);
        AutoCloseable first = (AutoCloseable) reserve.invoke(null, "youtube-dQw4w9WgXcQ");
        assertNotNull(first);
        try {
            assertNull(reserve.invoke(null, "youtube-dQw4w9WgXcQ"));
        } finally {
            first.close();
        }
    }

    @Test
    public void allowsReservationAgainAfterTheFirstDownloadFinishes() throws Exception {
        Method reserve = requiredGateMethod("reserveExternalId", String.class);
        AutoCloseable first = (AutoCloseable) reserve.invoke(null, "youtube-after-finish");
        assertNotNull(first);
        first.close();

        AutoCloseable next = (AutoCloseable) reserve.invoke(null, "youtube-after-finish");
        assertNotNull(next);
        next.close();
    }

    @Test
    public void reportsMachineReadableCodesForYoutubeLinkInputErrors() throws Exception {
        TurkifySearchService service = new TurkifySearchService();

        TurkifySearchService.Result invalid = service.youtubeLink(
                "/api/youtube/link?url=https%3A%2F%2Fexample.com%2Fwatch", new JSONObject());

        assertEquals(400, invalid.status);
        assertEquals("YOUTUBE_LINK_INVALID", new JSONObject(invalid.body).getString("code"));
    }

    @Test
    public void rejectsAnInvalidInstagramLinkBeforeStartingPython() throws Exception {
        TurkifySearchService service = new TurkifySearchService();

        TurkifySearchService.Result invalid = service.instagramLink(
                "/api/instagram/link?url=https%3A%2F%2Fevil.example%2Freel%2FABCDE12345%2F");

        assertEquals(400, invalid.status);
        assertEquals("INVALID_URL", new JSONObject(invalid.body).getString("code"));
    }

    private static Method requiredMethod(String name, Class<?>... parameterTypes) {
        try {
            Method method = name.equals("findExistingAudioFile")
                    ? TurkifyStorage.class.getDeclaredMethod(name, parameterTypes)
                    : TurkifySearchService.class.getDeclaredMethod(name, parameterTypes);
            method.setAccessible(true);
            return method;
        } catch (NoSuchMethodException error) {
            fail("Eksik regression API: " + name);
            throw new AssertionError(error);
        }
    }

    private static Method requiredGateMethod(String name, Class<?>... parameterTypes) {
        try {
            Method method = TurkifyDownloadGate.class.getDeclaredMethod(name, parameterTypes);
            method.setAccessible(true);
            return method;
        } catch (NoSuchMethodException error) {
            fail("Eksik download reservation API: " + name);
            throw new AssertionError(error);
        }
    }
}
