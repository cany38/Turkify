package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class TurkifyStorageAliasTest {
    @Test
    public void copiesOnlyValidPreviousFileNamesIntoTrackPayloads() throws Exception {
        JSONObject meta = new JSONObject()
                .put("previousFileNames", new JSONArray()
                        .put("Old Name.webm")
                        .put("テトリス.opus")
                        .put("../escape.mp3")
                        .put(".hidden.mp3")
                        .put("notes.txt"));
        JSONObject item = new JSONObject();

        TurkifyStorage.copyPreviousFileNames(meta, item);

        JSONArray previous = item.getJSONArray("previousFileNames");
        assertEquals(2, previous.length());
        assertEquals("Old Name.webm", previous.getString(0));
        assertEquals("テトリス.opus", previous.getString(1));
    }

    @Test
    public void omitsMissingAndEmptyPreviousFileNames() throws Exception {
        JSONObject item = new JSONObject();
        TurkifyStorage.copyPreviousFileNames(new JSONObject(), item);
        assertTrue(!item.has("previousFileNames"));

        TurkifyStorage.copyPreviousFileNames(
                new JSONObject().put("previousFileNames", new JSONArray()), item);
        assertTrue(!item.has("previousFileNames"));
    }

    @Test
    public void clearsMediaStoreUnknownLabelsWithoutTouchingRealMetadata() {
        assertEquals("", TurkifyStorage.cleanMediaStoreLabel("<unknown>"));
        assertEquals("", TurkifyStorage.cleanMediaStoreLabel(" <UnKnOwN> "));
        assertEquals("", TurkifyStorage.cleanMediaStoreLabel(null));
        assertEquals("Aylin", TurkifyStorage.cleanMediaStoreLabel("Aylin"));
    }
}