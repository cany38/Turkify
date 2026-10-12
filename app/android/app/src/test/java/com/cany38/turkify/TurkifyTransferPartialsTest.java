package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.List;

/**
 * What a transfer that died mid-file is allowed to leave behind.
 *
 * A track is published by renaming its staging file into an audio name, so
 * the only thing an interrupted run can leave is a `.part-` file. Those are
 * invisible to the library by construction; the sweep is what keeps them from
 * piling up on a phone the user is copying music to precisely because space
 * is short.
 */
public class TurkifyTransferPartialsTest {
    private static File freshDir() throws IOException {
        File dir = Files.createTempDirectory("turkify-partials").toFile();
        dir.deleteOnExit();
        return dir;
    }

    private static void write(File dir, String name) throws IOException {
        Files.write(new File(dir, name).toPath(), "bytes".getBytes(StandardCharsets.UTF_8));
    }

    @Test
    public void clearsStagingFilesAndLeavesRealTracksAlone() throws IOException {
        File dir = freshDir();
        write(dir, "Song.mp3.part-1234-8c1f");
        write(dir, "Other Song.webm.part-9");
        write(dir, "Song.mp3");
        write(dir, "cover-1.jpg");
        write(dir, ".turkify-meta.json");

        assertEquals(2, TurkifyTransfer.sweepPartials(dir));

        List<String> left = Arrays.asList(dir.list());
        assertEquals(3, left.size());
        assertTrue(left.contains("Song.mp3"));
        assertTrue(left.contains("cover-1.jpg"));
        assertTrue(left.contains(".turkify-meta.json"));
    }

    @Test
    public void sweepingAFolderThatIsNotThereIsNotAnError() {
        assertEquals(0, TurkifyTransfer.sweepPartials(new File("/turkify-no-such-folder-here")));
    }

    @Test
    public void aStagingNameCouldNeverPassAsATrack() {
        // The sweep is housekeeping, not the safety net: the name gate is.
        assertNull(BridgeRequestValidator.safePulledAudioFileName("Song.mp3" + TurkifyTransfer.PART_SUFFIX + "1234"));
        assertNull(BridgeRequestValidator.safeAudioFileName("song.mp3" + TurkifyTransfer.PART_SUFFIX + "1234"));
        // And the real name still passes, so the gate is not simply refusing.
        assertEquals("Song.mp3", BridgeRequestValidator.safePulledAudioFileName("Song.mp3"));
    }
}
