package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;
import java.util.stream.Stream;

public class TurkifyStorageDataDeleteTest {
    @Test
    public void clearsNestedContentsButKeepsTheRootAndOutsideFiles() throws Exception {
        Path root = Files.createTempDirectory("turkify-clear-");
        Path outside = Files.createTempDirectory("turkify-keep-");
        try {
            Path nested = Files.createDirectories(root.resolve(".turkify-codec-staging/job"));
            Files.write(root.resolve(".turkify-library.json"),
                    "{\"likedIds\":[]}".getBytes(StandardCharsets.UTF_8));
            Files.write(nested.resolve("part.tmp"),
                    "partial".getBytes(StandardCharsets.UTF_8));
            Path keep = outside.resolve("keep.txt");
            Files.write(keep, "keep".getBytes(StandardCharsets.UTF_8));

            int deleted = TurkifyStorage.deleteDirectoryContents(root.toFile());

            assertTrue(deleted >= 3);
            assertTrue(Files.isDirectory(root));
            try (Stream<Path> entries = Files.list(root)) {
                assertEquals(0, entries.count());
            }
            assertTrue(Files.exists(keep));
        } finally {
            deleteTree(root);
            deleteTree(outside);
        }
    }

    @Test
    public void missingOrNonDirectoryTargetsAreNoops() throws Exception {
        Path root = Files.createTempDirectory("turkify-clear-missing-");
        try {
            assertEquals(0, TurkifyStorage.deleteDirectoryContents(root.resolve("missing").toFile()));
            Path file = Files.write(root.resolve("file.txt"),
                    "x".getBytes(StandardCharsets.UTF_8));
            assertEquals(0, TurkifyStorage.deleteDirectoryContents(file.toFile()));
            assertTrue(Files.exists(file));
        } finally {
            deleteTree(root);
        }
    }

    private static void deleteTree(Path root) {
        if (root == null || !Files.exists(root)) return;
        try (Stream<Path> paths = Files.walk(root)) {
            paths.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException ignored) {
                }
            });
        } catch (IOException ignored) {
        }
    }
}