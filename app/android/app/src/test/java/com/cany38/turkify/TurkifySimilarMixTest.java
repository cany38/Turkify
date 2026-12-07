package com.cany38.turkify;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

public class TurkifySimilarMixTest {
    private static JSONObject video(String id, String title, String duration, String channel) throws Exception {
        return new JSONObject()
                .put("videoId", id)
                .put("title", new JSONObject().put("simpleText", title))
                .put("lengthText", new JSONObject().put("simpleText", duration))
                .put("shortBylineText", new JSONObject().put("simpleText", channel))
                .put("thumbnail", new JSONObject().put("thumbnails", new JSONArray()
                        .put(new JSONObject().put("url", "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg"))));
    }

    @Test
    public void buildsTheRdMixIdAndWatchUrl() {
        assertEquals("RDdQw4w9WgXcQ", TurkifySearchService.youtubeMixListId("dQw4w9WgXcQ"));
        assertNull(TurkifySearchService.youtubeMixListId(""));
        assertNull(TurkifySearchService.youtubeMixListId("not a video id"));
        assertEquals(
                "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ",
                TurkifySearchService.youtubeMixUrl("dQw4w9WgXcQ"));
    }

    @Test
    public void readsMixRowsFromTheWatchPageInitialData() throws Exception {
        JSONObject seed = video("seed1234567", "The Seed", "3:20", "Seed Channel");
        JSONObject normal = video("mix12345678", "Related Song", "3:34", "Related Channel");
        JSONObject duplicate = video("mix12345678", "Related Song Again", "3:34", "Related Channel");
        JSONObject longMix = video("long1234567", "One Hour Mix", "1:02:33", "Mix Channel");
        JSONObject live = video("live1234567", "Live Radio", "0:00", "Live Channel")
                .put("thumbnailOverlays", new JSONArray().put(new JSONObject()
                        .put("thumbnailOverlayTimeStatusRenderer", new JSONObject()
                                .put("style", "LIVE")
                                .put("text", new JSONObject().put("simpleText", "CANLI")))));
        JSONArray rows = new JSONArray()
                .put(new JSONObject().put("playlistPanelVideoRenderer", seed))
                .put(new JSONObject().put("playlistPanelVideoRenderer", normal))
                .put(new JSONObject().put("playlistPanelVideoRenderer", duplicate))
                .put(new JSONObject().put("playlistPanelVideoRenderer", longMix))
                .put(new JSONObject().put("playlistPanelVideoRenderer", live));
        JSONObject initialData = new JSONObject()
                .put("contents", new JSONObject().put("items", rows));
        String html = "<html><script>var ytInitialData = " + initialData + ";</script></html>";

        List<JSONObject> tracks = TurkifySearchService.parseYoutubeMixPage(html, "seed1234567", 25);
        assertEquals(1, tracks.size());
        assertEquals("youtube-mix12345678", tracks.get(0).getString("id"));
        assertEquals("Related Song", tracks.get(0).getString("title"));
        assertEquals("Related Channel", tracks.get(0).getString("artist"));
        assertEquals(214, tracks.get(0).getInt("duration"));
    }

    @Test
    public void capsTheMixAndDropsAnUnreadablePage() throws Exception {
        JSONArray rows = new JSONArray();
        for (int index = 0; index < 4; index++) {
            String id = "mix" + index + "1234567";
            rows.put(new JSONObject().put("playlistPanelVideoRenderer",
                    video(id, "Song " + index, "2:00", "Artist")));
        }
        String html = "var ytInitialData = " + new JSONObject()
                .put("contents", new JSONObject().put("items", rows)) + ";";
        assertEquals(2, TurkifySearchService.parseYoutubeMixPage(html, "", 2).size());
        assertEquals(0, TurkifySearchService.parseYoutubeMixPage("<html></html>", "", 25).size());
        assertEquals(0, TurkifySearchService.parseYoutubeMixPage("var ytInitialData = {broken", "", 25).size());
    }

    @Test
    public void spotifyRowsLeadAndTheMixFillsTheRestOnce() throws Exception {
        List<JSONObject> spotify = new ArrayList<>();
        spotify.add(new JSONObject().put("id", "spotify-a").put("videoId", ""));
        List<JSONObject> mix = new ArrayList<>();
        mix.add(new JSONObject().put("id", "spotify-a").put("videoId", "other"));
        mix.add(new JSONObject().put("id", "youtube-b").put("videoId", "b123456789"));
        mix.add(new JSONObject().put("id", "youtube-seed").put("videoId", "seed1234567"));
        List<JSONObject> merged = TurkifySearchService.mergeSimilarResults(spotify, mix, "seed1234567", 10);
        assertEquals(2, merged.size());
        assertEquals("spotify-a", merged.get(0).getString("id"));
        assertEquals("youtube-b", merged.get(1).getString("id"));
        assertEquals(1, TurkifySearchService.mergeSimilarResults(spotify, mix, "seed1234567", 1).size());
    }

    @Test
    public void similarAnswersAlwaysExposeTheirRelatedArtists() throws Exception {
        JSONObject answer = new JSONObject()
                .put("results", new JSONArray().put(new JSONObject().put("id", "spotify-a")))
                .put("relatedArtists", new JSONArray().put("Duman").put("Model"));
        assertEquals(1, TurkifySpotifyWeb.tracks(answer).size());
        JSONArray related = TurkifySpotifyWeb.relatedArtists(answer);
        assertEquals(2, related.length());
        assertEquals("Duman", related.getString(0));
        assertEquals(0, TurkifySpotifyWeb.relatedArtists(new JSONObject()).length());
        assertTrue(TurkifySpotifyWeb.tracks(null).isEmpty());
        assertEquals(3, TurkifySearchService.SIMILAR_MIN_SPOTIFY_RESULTS);
    }
}
