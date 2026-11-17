package com.cany38.turkify;

import static org.junit.Assert.assertEquals;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class TurkifySuggestTest {
    @Test
    public void decodesUtf8AndWindows1254Bodies() {
        String body = "[\"şarkı\",[\"şarkı sözleri\"]]";
        assertEquals(body, TurkifySearchService.decodeSuggestBody(body.getBytes(StandardCharsets.UTF_8)));
        assertEquals(body, TurkifySearchService.decodeSuggestBody(body.getBytes(Charset.forName("windows-1254"))));
    }

    @Test
    public void keepsEightUniqueStringSuggestions() throws Exception {
        List<String> values = TurkifySearchService.parseSuggestions(
                "[\"a\",[\"a1\",\"a1\",3,\"a2\",\"a3\",\"a4\",\"a5\",\"a6\",\"a7\",\"a8\",\"a9\"]]");
        assertEquals(List.of("a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"), values);
        assertEquals(List.of(), TurkifySearchService.parseSuggestions("[\"a\"]"));
    }

    @Test
    public void collectsGridAndStandardRenderersAndSkipsLiveOrLongMusicVideos() throws Exception {
        JSONObject gridVideo = new JSONObject()
                .put("videoId", "grid123456")
                .put("title", new JSONObject().put("simpleText", "Grid Song"))
                .put("lengthSeconds", "215")
                .put("shortBylineText", new JSONObject().put("simpleText", "Grid Artist"));
        JSONObject liveBadge = new JSONObject()
                .put("videoId", "live123456")
                .put("title", new JSONObject().put("simpleText", "7/24 Radyo"))
                .put("badges", new JSONArray().put(new JSONObject()
                        .put("metadataBadgeRenderer", new JSONObject().put("style", "BADGE_STYLE_TYPE_LIVE_NOW"))));
        JSONObject liveOverlay = new JSONObject()
                .put("videoId", "live789012")
                .put("title", new JSONObject().put("simpleText", "Canli"))
                .put("thumbnailOverlays", new JSONArray().put(new JSONObject()
                        .put("thumbnailOverlayTimeStatusRenderer", new JSONObject()
                                .put("style", "LIVE")
                                .put("text", new JSONObject().put("simpleText", "CANLI")))));
        JSONObject longUpload = new JSONObject()
                .put("videoId", "long123456")
                .put("title", new JSONObject().put("simpleText", "Full Album Mix"))
                .put("lengthText", new JSONObject().put("simpleText", "42:00"));
        JSONObject overlayDuration = new JSONObject()
                .put("videoId", "ov12345678")
                .put("title", new JSONObject().put("simpleText", "Overlay Duration"))
                .put("thumbnailOverlays", new JSONArray().put(new JSONObject()
                        .put("thumbnailOverlayTimeStatusRenderer", new JSONObject()
                                .put("style", "DEFAULT")
                                .put("text", new JSONObject().put("simpleText", "3:30")))));

        List<JSONObject> collected = new ArrayList<>();
        TurkifySearchService.collectVideos(new JSONObject()
                .put("a", new JSONObject().put("gridVideoRenderer", gridVideo))
                .put("b", new JSONObject().put("videoRenderer", overlayDuration)), collected);
        assertEquals(2, collected.size());

        JSONObject mappedGrid = TurkifySearchService.mapInnerTubeVideo(gridVideo, false);
        assertNotNull(mappedGrid);
        assertEquals(215, mappedGrid.getInt("duration"));
        assertEquals("Grid Artist", mappedGrid.getString("artist"));

        JSONObject mappedOverlay = TurkifySearchService.mapInnerTubeVideo(overlayDuration, false);
        assertNotNull(mappedOverlay);
        assertEquals(210, mappedOverlay.getInt("duration"));

        assertTrue(TurkifySearchService.isLiveVideo(liveBadge));
        assertTrue(TurkifySearchService.isLiveVideo(liveOverlay));
        assertFalse(TurkifySearchService.isLiveVideo(overlayDuration));
        assertNull(TurkifySearchService.mapInnerTubeVideo(liveBadge, false));
        assertNull(TurkifySearchService.mapInnerTubeVideo(liveOverlay, false));
        assertNull(TurkifySearchService.mapInnerTubeVideo(longUpload, false));
        assertNotNull(TurkifySearchService.mapInnerTubeVideo(longUpload, true));
    }

    /**
     * A duration that overflows int must not wrap into a plausible number: the
     * wrapped value used to land in the track list as a bogus length, and a
     * large negative one slipped past the "too long" filter entirely.
     */
    @Test
    public void refusesDurationsThatWouldOverflow() throws Exception {
        JSONObject absurd = new JSONObject()
                .put("videoId", "absurd12345")
                .put("title", new JSONObject().put("simpleText", "Absurd Length"))
                .put("lengthText", new JSONObject().put("simpleText", "999999999:00:00"));

        JSONObject mapped = TurkifySearchService.mapInnerTubeVideo(absurd, false);
        assertNotNull(mapped);
        assertEquals(0, mapped.getInt("duration"));

        // The same guard on the seconds form: a value past int range reads as 0.
        JSONObject absurdSeconds = new JSONObject()
                .put("videoId", "absurd67890")
                .put("title", new JSONObject().put("simpleText", "Absurd Seconds"))
                .put("lengthSeconds", "99999999999999999999");
        JSONObject mappedSeconds = TurkifySearchService.mapInnerTubeVideo(absurdSeconds, false);
        assertNotNull(mappedSeconds);
        assertEquals(0, mappedSeconds.getInt("duration"));
    }
}
