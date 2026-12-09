package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.io.File;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.stream.Stream;

/**
 * Video podcasts use the same native delete path as audio. These tests build
 * the storage object without an Android Context (the deletion code only needs
 * its music directory) and exercise the real file/metadata logic.
 */
public class TurkifyStorageVideoDeleteTest {
    @Test
    public void deletesMp4VideoCoverAndMetadataAndDropsItFromList() throws Exception {
        Path root = Files.createTempDirectory("turkify-video-delete-");
        try {
            File dir = root.toFile();
            TurkifyStorage storage = storageAt(dir);
            Path video = root.resolve("clip.mp4");
            Path cover = root.resolve("clip.jpg");
            Files.write(video, new byte[] {1, 2, 3, 4});
            Files.write(cover, new byte[] {5, 6, 7});
            JSONObject entry = new JSONObject()
                    .put("title", "Clip")
                    .put("artist", "Camera")
                    .put("duration", 12)
                    .put("video", true)
                    .put("coverFile", "clip.jpg");
            JSONObject metadata = new JSONObject().put("clip.mp4", entry);
            Files.write(root.resolve(".turkify-meta.json"),
                    metadata.toString().getBytes(StandardCharsets.UTF_8));

            JSONArray before = storage.listTracks();
            assertEquals(1, before.length());
            assertEquals("clip.mp4", before.getJSONObject(0).getString("fileName"));
            assertTrue(before.getJSONObject(0).getBoolean("video"));

            assertTrue(storage.deleteTrack("clip.mp4"));

            assertFalse(Files.exists(video));
            assertFalse(Files.exists(cover));
            JSONObject afterMeta = new JSONObject(new String(
                    Files.readAllBytes(root.resolve(".turkify-meta.json")), StandardCharsets.UTF_8));
            assertFalse(afterMeta.has("clip.mp4"));
            assertEquals(0, storage.listTracks().length());
        } finally {
            deleteTree(root);
        }
    }

    @Test
    public void everyVideoExtensionPassesTheNativeNameGate() {
        for (String ext : new String[] {"mp4", "mkv", "mov", "webm"}) {
            String name = "clip." + ext;
            assertEquals(name, BridgeRequestValidator.safePulledAudioFileName(name));
            assertTrue(BridgeRequestValidator.isAudioExtension("." + ext));
        }
    }

    private static TurkifyStorage storageAt(File directory) throws Exception {
        Class<?> unsafeClass = Class.forName("sun.misc.Unsafe");
        Field unsafeField = unsafeClass.getDeclaredField("theUnsafe");
        unsafeField.setAccessible(true);
        Object unsafe = unsafeField.get(null);
        TurkifyStorage storage = (TurkifyStorage) unsafeClass
                .getMethod("allocateInstance", Class.class)
                .invoke(unsafe, TurkifyStorage.class);
        setField(storage, "musicDirectory", directory);
        setField(storage, "fallbackDirectories", new ArrayList<File>());
        return storage;
    }

    private static void setField(Object target, String name, Object value) throws Exception {
        Field field = TurkifyStorage.class.getDeclaredField(name);
        field.setAccessible(true);
        field.set(target, value);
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