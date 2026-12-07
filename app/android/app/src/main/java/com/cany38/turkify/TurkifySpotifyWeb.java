package com.cany38.turkify;

import com.chaquo.python.Python;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Spotify search and smart mix candidates without keys, through
 * {@code turkify_spotify.py}: the web player's anonymous session, the same
 * way playlist import already reads lists. The Web API refuses every call
 * from an app whose owner has no Premium, so the phone keeps no Spotify keys.
 *
 * Kept apart from {@link TurkifySearchService} so that class stays free of
 * Chaquopy and its JVM unit tests run without Python.
 */
final class TurkifySpotifyWeb {
    static final class Page {
        final List<JSONObject> tracks;
        /** Spotify's own cursor; null once the results run out. */
        final Integer nextOffset;
        /** Readable failure; null when the page arrived. */
        final String error;

        private Page(List<JSONObject> tracks, Integer nextOffset, String error) {
            this.tracks = tracks;
            this.nextOffset = nextOffset;
            this.error = error;
        }
    }

    private TurkifySpotifyWeb() {}

    static Page search(String query, int offset, int limit) {
        try {
            String json = Python.getInstance()
                    .getModule("turkify_spotify")
                    .callAttr("search_tracks_json", query, offset, limit)
                    .toString();
            JSONObject body = new JSONObject(json);
            if (!body.optBoolean("ok", false)) {
                return new Page(new ArrayList<>(), null, body.optString("error", "Spotify araması başarısız."));
            }
            List<JSONObject> tracks = new ArrayList<>();
            JSONArray items = body.optJSONArray("tracks");
            for (int index = 0; items != null && index < items.length(); index++) {
                JSONObject item = items.optJSONObject(index);
                if (item != null) tracks.add(item);
            }
            Integer next = body.isNull("nextOffset") ? null : body.optInt("nextOffset");
            return new Page(tracks, next, null);
        } catch (Exception error) {
            String message = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
            return new Page(new ArrayList<>(), null, "Spotify araması başarısız: " + message);
        }
    }

    /**
     * Smart mix candidates for a playing song: {"results", "relatedArtists"},
     * or on failure {"results": [], "relatedArtists": [], "error"} with the
     * real reason, which the player shows.
     */
    static JSONObject similar(String artist, String title, int limit) {
        try {
            String json = Python.getInstance()
                    .getModule("turkify_spotify")
                    .callAttr("similar_json", artist, title, limit)
                    .toString();
            JSONObject answer = new JSONObject(json);
            if (answer.optJSONArray("results") == null) answer.put("results", new JSONArray());
            if (answer.optJSONArray("relatedArtists") == null) answer.put("relatedArtists", new JSONArray());
            return answer;
        } catch (Exception error) {
            String message = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
            try {
                return new JSONObject()
                        .put("results", new JSONArray())
                        .put("relatedArtists", new JSONArray())
                        .put("error", message);
            } catch (Exception ignored) {
                return new JSONObject();
            }
        }
    }

    /** The result rows of a similar answer; never null. */
    static List<JSONObject> tracks(JSONObject answer) {
        List<JSONObject> tracks = new ArrayList<>();
        JSONArray items = answer == null ? null : answer.optJSONArray("results");
        for (int index = 0; items != null && index < items.length(); index++) {
            JSONObject item = items.optJSONObject(index);
            if (item != null) tracks.add(item);
        }
        return tracks;
    }

    /** The related artist names of a similar answer; never null. */
    static JSONArray relatedArtists(JSONObject answer) {
        JSONArray names = answer == null ? null : answer.optJSONArray("relatedArtists");
        return names == null ? new JSONArray() : names;
    }
}
