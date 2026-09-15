package com.cany38.turkify;

import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Iterator;

final class TurkifySearchService {
    static final class Result {
        final int status;
        final String body;

        Result(int status, JSONObject body) {
            this.status = status;
            this.body = body.toString();
        }
    }

    private static final String SPOTIFY_TOKEN = "https://accounts.spotify.com/api/token";
    private static final String SPOTIFY_SEARCH = "https://api.spotify.com/v1/search";
    private static final String YOUTUBE_SEARCH = "https://www.googleapis.com/youtube/v3/search";

    Result search(String requestUrl, JSONObject headers) throws Exception {
        Map<String, String> params = queryParameters(requestUrl);
        String query = params.getOrDefault("q", "").trim();
        String sources = params.getOrDefault("sources", "spotify,youtube");
        if (query.length() < 2) {
            return new Result(200, baseResponse(query, new JSONArray()));
        }

        String spotifyId = header(headers, "x-spotify-client-id");
        String spotifySecret = header(headers, "x-spotify-client-secret");
        String youtubeKey = header(headers, "x-youtube-api-key");
        boolean wantsSpotify = sources.contains("spotify");
        boolean wantsYoutube = sources.contains("youtube");
        if (spotifyId.isBlank() && youtubeKey.isBlank()) {
            return new Result(503, new JSONObject().put("error", "Arama için Spotify veya YouTube API anahtarı gerekli."));
        }

        List<JSONObject> spotify = new ArrayList<>();
        List<JSONObject> youtube = new ArrayList<>();
        JSONArray errors = new JSONArray();
        boolean spotifyAuthFailed = false;
        boolean youtubeAuthFailed = false;
        boolean youtubeQuotaExceeded = false;
        String nextYoutubeToken = "";
        int spotifyOffset = parsePositiveInt(params.get("spotifyOffset"));
        int limit = wantsSpotify && wantsYoutube ? 5 : 10;

        if (wantsSpotify && !spotifyId.isBlank() && !spotifySecret.isBlank()) {
            try {
                spotify = spotify(query, spotifyId, spotifySecret, spotifyOffset, limit);
            } catch (HttpFailure error) {
                spotifyAuthFailed = error.status == 400 || error.status == 401 || error.status == 403;
                errors.put("Spotify hatası (" + error.status + ").");
            }
        }

        if (wantsYoutube && !youtubeKey.isBlank()) {
            try {
                YoutubePage page = youtube(query, youtubeKey, params.getOrDefault("youtubePageToken", ""), limit);
                youtube = page.items;
                nextYoutubeToken = page.nextPageToken;
            } catch (HttpFailure error) {
                youtubeAuthFailed = error.status == 400 || error.status == 403;
                // A spent quota (429) travels on its own flag, like desktop: the
                // page shows the short red warning with the hours until reset.
                if (error.status == 429) {
                    youtubeQuotaExceeded = true;
                } else {
                    errors.put("YouTube hatası (" + error.status + ").");
                }
            }
        }

        JSONArray interleaved = new JSONArray();
        int longest = Math.max(spotify.size(), youtube.size());
        for (int index = 0; index < longest; index++) {
            if (index < spotify.size()) interleaved.put(spotify.get(index));
            if (index < youtube.size()) interleaved.put(youtube.get(index));
        }

        JSONObject body = baseResponse(query, interleaved);
        if (errors.length() > 0) body.put("errors", errors);
        if (youtubeQuotaExceeded) body.put("youtubeQuotaExceeded", true);
        if (wantsSpotify && (spotifyId.isBlank() || spotifySecret.isBlank() || spotifyAuthFailed)) body.put("needsSpotifyKeys", true);
        if (wantsYoutube && (youtubeKey.isBlank() || youtubeAuthFailed)) body.put("needsYoutubeKey", true);
        if (!spotify.isEmpty()) body.put("nextSpotifyOffset", spotifyOffset + spotify.size());
        if (!nextYoutubeToken.isBlank()) body.put("nextYoutubePageToken", nextYoutubeToken);
        return new Result(200, body);
    }

    private String spotifyToken(String clientId, String clientSecret) throws Exception {
        String credentials = clientId + ":" + clientSecret;
        String basic = Base64.encodeToString(credentials.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
        HttpResult tokenResponse = request(
                "POST",
                SPOTIFY_TOKEN,
                Map.of("Authorization", "Basic " + basic, "Content-Type", "application/x-www-form-urlencoded"),
                "grant_type=client_credentials"
        );
        if (tokenResponse.status < 200 || tokenResponse.status >= 300) throw new HttpFailure(tokenResponse.status);
        String token = new JSONObject(tokenResponse.body).optString("access_token", "");
        if (token.isBlank()) throw new HttpFailure(401);
        return token;
    }

    private List<JSONObject> spotify(String query, String clientId, String clientSecret, int offset, int limit) throws Exception {
        String token = spotifyToken(clientId, clientSecret);
        return spotifyTrackSearch(token, query, limit, offset);
    }

    private List<JSONObject> spotifyTrackSearch(String token, String query, int limit, int offset) throws Exception {
        String url = SPOTIFY_SEARCH + "?q=" + encode(query) + "&type=track&limit=" + limit + "&offset=" + offset;
        HttpResult response = request("GET", url, Map.of("Authorization", "Bearer " + token), null);
        if (response.status < 200 || response.status >= 300) throw new HttpFailure(response.status);
        JSONObject tracks = new JSONObject(response.body).optJSONObject("tracks");
        JSONArray items = tracks == null ? null : tracks.optJSONArray("items");
        List<JSONObject> result = new ArrayList<>();
        if (items == null) return result;
        for (int index = 0; index < items.length(); index++) {
            JSONObject item = items.optJSONObject(index);
            if (item == null) continue;
            JSONObject album = item.optJSONObject("album");
            JSONArray artists = item.optJSONArray("artists");
            StringBuilder artist = new StringBuilder();
            if (artists != null) {
                for (int a = 0; a < artists.length(); a++) {
                    if (a > 0) artist.append(", ");
                    JSONObject artistItem = artists.optJSONObject(a);
                    if (artistItem != null) artist.append(artistItem.optString("name", ""));
                }
            }
            String cover = "/covers/demo-01.svg";
            if (album != null) {
                JSONArray images = album.optJSONArray("images");
                if (images != null && images.length() > 0) cover = images.optJSONObject(0).optString("url", cover);
            }
            result.add(new JSONObject()
                    .put("id", "spotify-" + item.optString("id"))
                    .put("title", item.optString("name", "Unknown"))
                    .put("artist", artist.length() == 0 ? "Unknown artist" : artist.toString())
                    .put("album", album == null ? "Spotify" : album.optString("name", "Spotify"))
                    .put("duration", Math.round(item.optLong("duration_ms", 0) / 1000.0))
                    .put("cover", cover)
                    .put("source", "spotify")
                    .put("externalUrl", optionalString(item.optJSONObject("external_urls"), "spotify"))
                    .put("previewUrl", item.isNull("preview_url") ? JSONObject.NULL : item.optString("preview_url")));
        }
        return result;
    }

    private static final long SIMILAR_TTL_MS = 60L * 60L * 1000L;
    private static final Map<String, SimilarEntry> SIMILAR_CACHE = new java.util.concurrent.ConcurrentHashMap<>();

    private static final class SimilarEntry {
        final long expiresAt;
        final List<JSONObject> results;

        SimilarEntry(long expiresAt, List<JSONObject> results) {
            this.expiresAt = expiresAt;
            this.results = results;
        }
    }

    /**
     * Smart mix candidates for a playing song, same contract as desktop
     * `/api/spotify/similar`: two pages of the artist's tracks, then up to three
     * of its genres. Versions of the seed and songs the user owns are filtered
     * on the page. Any failure answers an empty list so playback never breaks.
     */
    Result similar(String requestUrl, JSONObject headers) throws Exception {
        Map<String, String> params = queryParameters(requestUrl);
        String artist = params.getOrDefault("artist", "").trim();
        int requested = parsePositiveInt(params.get("limit"));
        int limit = requested <= 0 ? 12 : Math.min(requested, 30);
        String clientId = header(headers, "x-spotify-client-id");
        String clientSecret = header(headers, "x-spotify-client-secret");
        if (artist.isEmpty() || clientId.isBlank() || clientSecret.isBlank()) {
            return new Result(200, new JSONObject().put("results", new JSONArray()));
        }
        String cacheKey = artist.toLowerCase(java.util.Locale.ROOT).replaceAll("\\s+", " ");
        SimilarEntry cached = SIMILAR_CACHE.get(cacheKey);
        List<JSONObject> merged;
        if (cached != null && cached.expiresAt > System.currentTimeMillis()) {
            merged = cached.results;
        } else {
            merged = new ArrayList<>();
            try {
                String token = spotifyToken(clientId, clientSecret);
                String artistName = artist;
                List<String> genres = new ArrayList<>();
                String artistUrl = SPOTIFY_SEARCH + "?q=" + encode("artist:\"" + artist + "\"") + "&type=artist&limit=1";
                HttpResult artistResponse = request("GET", artistUrl, Map.of("Authorization", "Bearer " + token), null);
                if (artistResponse.status >= 200 && artistResponse.status < 300) {
                    JSONObject artists = new JSONObject(artistResponse.body).optJSONObject("artists");
                    JSONArray items = artists == null ? null : artists.optJSONArray("items");
                    JSONObject first = items == null ? null : items.optJSONObject(0);
                    if (first != null) {
                        artistName = first.optString("name", artist);
                        JSONArray genreArray = first.optJSONArray("genres");
                        for (int g = 0; genreArray != null && g < genreArray.length() && genres.size() < 3; g++) {
                            String genre = genreArray.optString(g, "").trim();
                            if (!genre.isEmpty()) genres.add(genre);
                        }
                    }
                }
                List<JSONObject> candidates = new ArrayList<>();
                String artistQuery = "artist:\"" + artistName + "\"";
                candidates.addAll(spotifyTrackSearch(token, artistQuery, 10, 0));
                candidates.addAll(spotifyTrackSearch(token, artistQuery, 10, 10));
                for (String genre : genres) {
                    try {
                        candidates.addAll(spotifyTrackSearch(token, "genre:\"" + genre + "\"", 10, 0));
                    } catch (Exception ignored) {
                        // A failed genre page leaves the artist pages.
                    }
                }
                java.util.Set<String> seen = new java.util.HashSet<>();
                for (JSONObject candidate : candidates) {
                    String id = candidate.optString("id", "");
                    if (id.isEmpty() || !seen.add(id)) continue;
                    merged.add(candidate);
                    if (merged.size() >= 30) break;
                }
                SIMILAR_CACHE.put(cacheKey, new SimilarEntry(System.currentTimeMillis() + SIMILAR_TTL_MS, merged));
            } catch (Exception error) {
                merged = new ArrayList<>();
            }
        }
        JSONArray results = new JSONArray();
        for (int i = 0; i < merged.size() && i < limit; i++) results.put(merged.get(i));
        return new Result(200, new JSONObject().put("results", results));
    }

    private YoutubePage youtube(String query, String apiKey, String pageToken, int limit) throws Exception {
        StringBuilder url = new StringBuilder(YOUTUBE_SEARCH)
                .append("?part=snippet&type=video&videoCategoryId=10&maxResults=").append(limit)
                .append("&q=").append(encode(query)).append("&key=").append(encode(apiKey));
        if (!pageToken.isBlank()) url.append("&pageToken=").append(encode(pageToken));
        HttpResult response = request("GET", url.toString(), Map.of(), null);
        if (response.status < 200 || response.status >= 300) throw new HttpFailure(response.status);
        JSONObject root = new JSONObject(response.body);
        JSONArray items = root.optJSONArray("items");
        List<JSONObject> result = new ArrayList<>();
        if (items != null) {
            for (int index = 0; index < items.length(); index++) {
                JSONObject item = items.optJSONObject(index);
                JSONObject id = item == null ? null : item.optJSONObject("id");
                JSONObject snippet = item == null ? null : item.optJSONObject("snippet");
                String videoId = id == null ? "" : id.optString("videoId", "");
                if (snippet == null || videoId.isBlank()) continue;
                JSONObject thumbnails = snippet.optJSONObject("thumbnails");
                String cover = thumbnail(thumbnails, "high", thumbnail(thumbnails, "medium", "/covers/demo-01.svg"));
                result.add(new JSONObject()
                        .put("id", "youtube-" + videoId)
                        .put("title", snippet.optString("title", "Unknown"))
                        .put("artist", snippet.optString("channelTitle", "YouTube"))
                        .put("album", "YouTube")
                        .put("duration", 0)
                        .put("cover", cover)
                        .put("source", "youtube")
                        .put("videoId", videoId)
                        .put("externalUrl", "https://www.youtube.com/watch?v=" + videoId));
            }
        }
        return new YoutubePage(result, root.optString("nextPageToken", ""));
    }

    private static String thumbnail(JSONObject thumbnails, String key, String fallback) {
        if (thumbnails == null) return fallback;
        JSONObject value = thumbnails.optJSONObject(key);
        return value == null ? fallback : value.optString("url", fallback);
    }

    private static JSONObject baseResponse(String query, JSONArray results) throws JSONException {
        return new JSONObject().put("source", "mixed").put("query", query).put("results", results);
    }

    static String header(JSONObject headers, String name) {
        if (headers == null) return "";
        String direct = headers.optString(name, "");
        if (!direct.isBlank()) return direct.trim();
        Iterator<String> keys = headers.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            if (key.equalsIgnoreCase(name)) return headers.optString(key, "").trim();
        }
        return "";
    }

    private static String optionalString(JSONObject object, String key) {
        return object == null ? "" : object.optString(key, "");
    }

    private static Map<String, String> queryParameters(String requestUrl) throws Exception {
        Map<String, String> values = new HashMap<>();
        String rawQuery = new URI(requestUrl).getRawQuery();
        if (rawQuery == null || rawQuery.isBlank()) return values;
        for (String pair : rawQuery.split("&")) {
            String[] parts = pair.split("=", 2);
            values.put(decode(parts[0]), parts.length > 1 ? decode(parts[1]) : "");
        }
        return values;
    }

    private static int parsePositiveInt(String value) {
        try {
            return Math.max(0, Integer.parseInt(value));
        } catch (Exception ignored) {
            return 0;
        }
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    private static String decode(String value) {
        return URLDecoder.decode(value, StandardCharsets.UTF_8);
    }

    private static HttpResult request(String method, String url, Map<String, String> headers, String body) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(12_000);
        connection.setReadTimeout(20_000);
        connection.setInstanceFollowRedirects(true);
        connection.setRequestProperty("Accept", "application/json");
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            connection.setRequestProperty(entry.getKey(), entry.getValue());
        }
        if (body != null) {
            connection.setDoOutput(true);
            connection.getOutputStream().write(body.getBytes(StandardCharsets.UTF_8));
        }
        int status = connection.getResponseCode();
        InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
        StringBuilder text = new StringBuilder();
        if (stream != null) {
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) text.append(line);
            }
        }
        connection.disconnect();
        return new HttpResult(status, text.toString());
    }

    private static final class HttpResult {
        final int status;
        final String body;

        HttpResult(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private static final class YoutubePage {
        final List<JSONObject> items;
        final String nextPageToken;

        YoutubePage(List<JSONObject> items, String nextPageToken) {
            this.items = items;
            this.nextPageToken = nextPageToken;
        }
    }

    private static final class HttpFailure extends Exception {
        final int status;
        HttpFailure(int status) { this.status = status; }
    }
}
