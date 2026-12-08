package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;
import java.util.stream.Stream;

public class TurkifyStorageLibraryTest {
    @Test
    public void emptyFirstInstallIsMissingWithRevisionZero() throws Exception {
        Path dir = Files.createTempDirectory("turkify-library-empty-");
        try {
            TurkifyStorage.LibraryAnswer answer = TurkifyStorage.readLibraryResponse(dir.toFile());

            assertEquals(200, answer.status);
            assertEquals(JSONObject.NULL, answer.body.get("state"));
            assertEquals(0, answer.body.getInt("revision"));
            assertFalse(answer.body.getBoolean("exists"));
        } finally {
            deleteTree(dir);
        }
    }

    @Test
    public void existingLegacyAndRevisionedRecordsLoadWithoutLosingState() throws Exception {
        Path dir = Files.createTempDirectory("turkify-library-existing-");
        try {
            JSONObject legacy = state("legacy-1", "Eski Liste");
            Files.write(dir.resolve(".turkify-library.json"),
                    legacy.toString().getBytes(StandardCharsets.UTF_8));

            TurkifyStorage.LibraryAnswer legacyAnswer = TurkifyStorage.readLibraryResponse(dir.toFile());
            assertEquals(200, legacyAnswer.status);
            assertTrue(legacyAnswer.body.getBoolean("exists"));
            assertEquals(0, legacyAnswer.body.getInt("revision"));
            assertEquals("legacy-1", legacyAnswer.body.getJSONObject("state")
                    .getJSONArray("likedIds").getString(0));
            assertFalse(legacyAnswer.body.getJSONObject("state").has("revision"));

            JSONObject stored = state("song-1", "Yeni Liste");
            stored.put("version", 1);
            stored.put("revision", 7);
            Files.write(dir.resolve(".turkify-library.json"),
                    stored.toString().getBytes(StandardCharsets.UTF_8));

            TurkifyStorage.LibraryAnswer answer = TurkifyStorage.readLibraryResponse(dir.toFile());
            assertEquals(200, answer.status);
            assertTrue(answer.body.getBoolean("exists"));
            assertEquals(7, answer.body.getInt("revision"));
            assertEquals("song-1", answer.body.getJSONObject("state")
                    .getJSONArray("likedIds").getString(0));
            assertFalse(answer.body.getJSONObject("state").has("revision"));
            assertFalse(answer.body.getJSONObject("state").has("version"));
        } finally {
            deleteTree(dir);
        }
    }

    @Test
    public void corruptAndOversizedInputsFollowTheHttpContract() throws Exception {
        Path dir = Files.createTempDirectory("turkify-library-corrupt-");
        try {
            File file = dir.resolve(".turkify-library.json").toFile();
            Files.write(file.toPath(), "{\"likedIds\":[\"broken\"".getBytes(StandardCharsets.UTF_8));

            TurkifyStorage.LibraryAnswer syntax = TurkifyStorage.readLibraryResponse(dir.toFile());
            assertEquals(200, syntax.status);
            assertEquals(JSONObject.NULL, syntax.body.get("state"));
            assertEquals(0, syntax.body.getInt("revision"));
            assertFalse(syntax.body.getBoolean("exists"));

            Files.write(file.toPath(), "{\"version\":1,\"likedIds\":{}}".getBytes(StandardCharsets.UTF_8));
            TurkifyStorage.LibraryAnswer invalid = TurkifyStorage.readLibraryResponse(dir.toFile());
            assertEquals(503, invalid.status);
            assertEquals("LIBRARY_INVALID", invalid.body.getString("code"));

            Files.write(file.toPath(), "[1,2,3]".getBytes(StandardCharsets.UTF_8));
            TurkifyStorage.LibraryAnswer array = TurkifyStorage.readLibraryResponse(dir.toFile());
            assertEquals(503, array.status);
            assertEquals("LIBRARY_INVALID", array.body.getString("code"));

            String oversized = "{\"state\":{\"likedIds\":[\"" + repeat('x', TurkifyStorage.MAX_LIBRARY_BYTES) + "\"]}}";
            TurkifyStorage.LibraryAnswer tooLarge = TurkifyStorage.writeLibrary(dir.toFile(), oversized);
            assertEquals(413, tooLarge.status);
        } finally {
            deleteTree(dir);
        }
    }

    @Test
    public void putRoundTripsAndIncrementsTheRevision() throws Exception {
        Path dir = Files.createTempDirectory("turkify-library-put-");
        try {
            TurkifyStorage.LibraryAnswer first = TurkifyStorage.writeLibrary(dir.toFile(),
                    new JSONObject().put("state", state("a", "Liste")).put("baseRevision", 0).toString());
            assertEquals(200, first.status);
            assertTrue(first.body.getBoolean("exists"));
            assertEquals(1, first.body.getInt("revision"));
            assertFalse(first.body.getJSONObject("state").has("revision"));

            JSONObject onDisk = new JSONObject(new String(
                    Files.readAllBytes(dir.resolve(".turkify-library.json")), StandardCharsets.UTF_8));
            assertEquals(1, onDisk.getInt("revision"));
            assertEquals(1, onDisk.getInt("version"));

            TurkifyStorage.LibraryAnswer second = TurkifyStorage.writeLibrary(dir.toFile(),
                    new JSONObject().put("state", state("b", "Liste")).put("baseRevision", 1).toString());
            assertEquals(200, second.status);
            assertEquals(2, second.body.getInt("revision"));

            TurkifyStorage.LibraryAnswer read = TurkifyStorage.readLibraryResponse(dir.toFile());
            assertEquals(2, read.body.getInt("revision"));
            assertEquals("b", read.body.getJSONObject("state").getJSONArray("likedIds").getString(0));

            TurkifyStorage.LibraryAnswer stale = TurkifyStorage.writeLibrary(dir.toFile(),
                    new JSONObject().put("state", state("c", "Liste")).put("baseRevision", 1).toString());
            assertEquals(409, stale.status);
            assertEquals("LIBRARY_CONFLICT", stale.body.getString("code"));
            assertEquals(2, stale.body.getInt("revision"));
            assertTrue(stale.body.getBoolean("exists"));

            TurkifyStorage.LibraryAnswer baseRequired = TurkifyStorage.writeLibrary(dir.toFile(),
                    new JSONObject().put("state", state("d", "Liste")).toString());
            assertEquals(409, baseRequired.status);
            assertEquals("LIBRARY_BASE_REQUIRED", baseRequired.body.getString("code"));
        } finally {
            deleteTree(dir);
        }
    }

    private static JSONObject state(String likedId, String playlistName) throws Exception {
        return new JSONObject()
                .put("likedIds", new JSONArray().put(likedId))
                .put("playlists", new JSONArray().put(new JSONObject()
                        .put("id", "playlist-1")
                        .put("name", playlistName)
                        .put("trackIds", new JSONArray().put(likedId))
                        .put("createdAt", 1)))
                .put("removedTrackIds", new JSONArray())
                .put("externalTracks", new JSONArray());
    }

    private static String repeat(char value, int count) {
        char[] chars = new char[count];
        java.util.Arrays.fill(chars, value);
        return new String(chars);
    }

    private static void deleteTree(Path root) {
        if (root == null || !Files.exists(root)) return;
        try (Stream<Path> paths = Files.walk(root)) {
            paths.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (Exception ignored) {
                }
            });
        } catch (Exception ignored) {
        }
    }
}