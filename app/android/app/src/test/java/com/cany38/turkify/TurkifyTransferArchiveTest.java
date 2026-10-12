package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class TurkifyTransferArchiveTest {
    @Test
    public void writesTheSameManifestShapeAndSkipsOversizedAudio() throws Exception {
        Path root = Files.createTempDirectory("turkify-transfer-test");
        try {
            Files.write(root.resolve("Dudu.m4a"), new byte[] {1, 2, 3, 4, 5});
            Files.write(root.resolve("Dudu.jpg"), new byte[] {9, 8, 7});
            Files.write(root.resolve("Dudu2.m4a"), new byte[] {6, 7, 8, 9});
            try (RandomAccessFile large = new RandomAccessFile(root.resolve("too-large.m4a").toFile(), "rw")) {
                large.setLength(TurkifyTransferArchive.MAX_AUDIO_BYTES + 1L);
            }
            JSONObject metadata = new JSONObject().put("Dudu.m4a", new JSONObject()
                    .put("title", "Dudu")
                    .put("artist", "Tarkan")
                    .put("album", "Ölürüm Sana")
                    .put("duration", 245)
                    .put("origin", "youtube")
                    .put("externalId", "youtube-same")
                    .put("libraryId", "android-lib"))
                    .put("Dudu2.m4a", new JSONObject()
                            .put("title", "Dudu başka ad")
                            .put("origin", "youtube")
                            .put("externalId", "youtube-same")
                            .put("libraryId", "android-copy-lib"));
            Files.write(root.resolve(".turkify-meta.json"), metadata.toString().getBytes(StandardCharsets.UTF_8));

            JSONObject library = new JSONObject()
                    .put("likedIds", new JSONArray().put("download-android-lib"))
                    .put("playlists", new JSONArray())
                    .put("removedTrackIds", new JSONArray())
                    .put("externalTracks", new JSONArray());
            JSONObject settings = new JSONObject()
                    .put("audioFormat", "aac")
                    .put("history", new JSONObject().put("download-android-lib", new JSONObject().put("count", 2)));
            File archive = root.resolve("Turkify-iPhone-test.tar").toFile();

            TurkifyTransferArchive.Summary summary = TurkifyTransferArchive.write(
                    archive, root.toFile(), library, settings, 1_000L);

            assertEquals(1, summary.tracks);
            assertEquals(1, summary.covers);
            assertEquals(1, summary.skippedLarge);
            byte[] bytes = Files.readAllBytes(archive.toPath());
            assertTrue(bytes.length > 2048);
            String manifest = new String(bytes, 512, readOctal(bytes, 124, 12), StandardCharsets.UTF_8);
            JSONObject parsed = new JSONObject(manifest);
            assertEquals("turkify-transfer", parsed.getString("format"));
            JSONObject track = parsed.getJSONArray("tracks").getJSONObject(0);
            assertEquals("download-android-lib", track.getString("trackId"));
            assertEquals("youtube-same", track.getString("externalId"));
            assertEquals("youtube", track.getString("origin"));
            assertEquals("media/00001.m4a", track.getString("entry"));
            assertEquals("covers/00001.jpg", track.getJSONObject("cover").getString("entry"));
            assertEquals("aac", parsed.getJSONObject("settings").getString("audioFormat"));
        } finally {
            deleteTree(root.toFile());
        }
    }

    private static int readOctal(byte[] bytes, int offset, int length) {
        String value = new String(bytes, offset, length, StandardCharsets.US_ASCII).trim();
        return Integer.parseInt(value, 8);
    }

    private static void deleteTree(File file) {
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) deleteTree(child);
        }
        file.delete();
    }
}
