package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.json.JSONObject;
import org.junit.Test;

import java.util.HashSet;
import java.util.Set;

/**
 * Cross-platform dedup: Windows names by title-artist, APK by random hex.
 * The same song must match by externalId, not by file name.
 */
public class TurkifyTransferExternalIdTest {
    @Test
    public void normalizesOnlyKnownExternalIds() {
        assertEquals("youtube-xyz", TurkifyTransfer.normalizeExternalId("youtube-xyz"));
        assertEquals("spotify-abc", TurkifyTransfer.normalizeExternalId("  spotify-abc  "));
        assertNull(TurkifyTransfer.normalizeExternalId("disk-song.mp3"));
        assertNull(TurkifyTransfer.normalizeExternalId(""));
        assertNull(TurkifyTransfer.normalizeExternalId(null));
    }

    @Test
    public void collectsLocalExternalIdsFromMetadata() throws Exception {
        JSONObject metadata = new JSONObject()
                .put("9f3a.m4a", new JSONObject().put("externalId", "youtube-xyz"))
                .put("song.m4a", new JSONObject().put("title", "No id"));
        Set<String> ids = TurkifyTransfer.localExternalIds(metadata);
        assertEquals(1, ids.size());
        assertEquals(true, ids.contains("youtube-xyz"));
    }

    @Test
    public void findsLocalFileByExternalIdOnce() throws Exception {
        JSONObject metadata = new JSONObject()
                .put("9f3a.m4a", new JSONObject().put("externalId", "youtube-xyz"))
                .put("other.m4a", new JSONObject().put("externalId", "youtube-other"));
        assertEquals("9f3a.m4a", TurkifyTransfer.findLocalFileByExternalId(metadata, "youtube-xyz", new HashSet<>()));
        Set<String> claimed = new HashSet<>();
        claimed.add("9f3a.m4a");
        assertNull(TurkifyTransfer.findLocalFileByExternalId(metadata, "youtube-xyz", claimed));
        assertNull(TurkifyTransfer.findLocalFileByExternalId(metadata, "youtube-missing", new HashSet<>()));
    }

    @Test
    public void filenameMatchClaimsExternalIdBeforeLaterDuplicate() {
        Set<String> localNames = new HashSet<>();
        localNames.add("tarkan - dudu.m4a");
        Set<String> seenNames = new HashSet<>();
        Set<String> seenExternal = new HashSet<>();

        assertEquals(false, TurkifyTransfer.shouldQueueRemoteTrack(
                "Tarkan - Dudu.m4a", "youtube-xyz", false,
                localNames, new HashSet<>(), seenNames, seenExternal));
        assertEquals(false, TurkifyTransfer.shouldQueueRemoteTrack(
                "Dudu copy.m4a", "youtube-xyz", false,
                localNames, new HashSet<>(), seenNames, seenExternal));
        assertEquals(true, seenExternal.contains("youtube-xyz"));
    }
}
