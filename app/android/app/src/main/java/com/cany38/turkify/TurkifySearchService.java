package com.cany38.turkify;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.Charset;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Iterator;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class TurkifySearchService {
    static final class Result {
        final int status;
        final String body;

        Result(int status, JSONObject body) {
            this.status = status;
            this.body = body.toString();
        }
    }

    private static final String SUGGEST_URL = "https://suggestqueries.google.com/complete/search";
    private static final Map<String, SuggestEntry> SUGGEST_CACHE = new LinkedHashMap<>();
    private static final String YOUTUBE_SEARCH = "https://www.googleapis.com/youtube/v3/search";
    private static final String YOUTUBE_VIDEOS = "https://www.googleapis.com/youtube/v3/videos";
    private static final Pattern YOUTUBE_VIDEO_ID = Pattern.compile("[A-Za-z0-9_-]{6,20}");
    private static final Pattern YOUTUBE_DURATION = Pattern.compile(
            "PT(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)S)?", Pattern.CASE_INSENSITIVE);

    Result search(String requestUrl, JSONObject headers) throws Exception {
        Map<String, String> params = queryParameters(requestUrl);
        String query = params.getOrDefault("q", "").trim();
        String sources = params.getOrDefault("sources", "spotify,youtube");
        if (query.length() < 2) {
            return new Result(200, baseResponse(query, new JSONArray()));
        }

        String youtubeKey = header(headers, "x-youtube-api-key");
        boolean wantsSpotify = sources.contains("spotify");
        boolean wantsYoutube = sources.contains("youtube");

        List<JSONObject> spotify = new ArrayList<>();
        List<JSONObject> youtube = new ArrayList<>();
        JSONArray errors = new JSONArray();
        boolean youtubeAuthFailed = false;
        boolean youtubeQuotaExceeded = false;
        String nextYoutubeToken = "";
        Integer nextSpotifyOffset = null;
        int spotifyOffset = parsePositiveInt(params.get("spotifyOffset"));
        int limit = wantsSpotify && wantsYoutube ? 5 : 10;
        // A page turn without a Spotify cursor means Spotify already ran out;
        // asking again would only repeat its first page (same rule as desktop).
        boolean pageTurn = params.containsKey("spotifyOffset") || params.containsKey("youtubePageToken");

        // Spotify needs no key: the web player's own search, so its failures always show.
        if (wantsSpotify && (!pageTurn || params.containsKey("spotifyOffset"))) {
            TurkifySpotifyWeb.Page page = TurkifySpotifyWeb.search(query, spotifyOffset, limit);
            if (page.error != null) {
                errors.put(page.error);
            } else {
                spotify = page.tracks;
                nextSpotifyOffset = page.nextOffset;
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
        if (wantsYoutube && (youtubeKey.isBlank() || youtubeAuthFailed)) body.put("needsYoutubeKey", true);
        if (nextSpotifyOffset != null) body.put("nextSpotifyOffset", nextSpotifyOffset);
        if (!nextYoutubeToken.isBlank()) body.put("nextYoutubePageToken", nextYoutubeToken);
        return new Result(200, body);
    }

    Result youtubeLink(String requestUrl, JSONObject headers) throws Exception {
        String raw = queryParameters(requestUrl).getOrDefault("url", "");
        String videoId = youtubeVideoId(raw);
        if (videoId == null) {
            return youtubeLinkError(400, "YOUTUBE_LINK_INVALID");
        }
        String apiKey = header(headers, "x-youtube-api-key");
        if (apiKey.isBlank()) {
            return youtubeLinkError(503, "YOUTUBE_API_KEY_MISSING");
        }

        String url = YOUTUBE_VIDEOS + "?part=snippet,contentDetails&id="
                + encode(videoId) + "&key=" + encode(apiKey);
        HttpResult response = request("GET", url, Map.of(), null);
        if (response.status < 200 || response.status >= 300) {
            return youtubeLinkError(response.status, response.status == 429
                    ? "YOUTUBE_LINK_QUOTA_EXCEEDED"
                    : "YOUTUBE_LINK_UNAVAILABLE");
        }

        JSONObject root = new JSONObject(response.body);
        JSONArray items = root.optJSONArray("items");
        JSONObject item = items == null || items.length() == 0 ? null : items.optJSONObject(0);
        if (item == null) {
            return youtubeLinkError(404, "YOUTUBE_LINK_NOT_FOUND");
        }
        return new Result(200, new JSONObject().put("track", mapYoutubeVideo(item, videoId)));
    }

    // Same service, parameters and cache rules as the desktop /api/suggest route.
    Result suggest(String requestUrl) throws Exception {
        String query = queryParameters(requestUrl).getOrDefault("q", "").trim();
        if (query.length() < 2 || query.length() > 200) {
            return new Result(200, new JSONObject().put("suggestions", new JSONArray()));
        }
        String key = query.toLowerCase(new Locale("tr", "TR"));
        synchronized (SUGGEST_CACHE) {
            SuggestEntry hit = SUGGEST_CACHE.get(key);
            if (hit != null && hit.expires > System.currentTimeMillis()) {
                return new Result(200, new JSONObject().put("suggestions", new JSONArray(hit.values)));
            }
        }
        List<String> values;
        try {
            String url = SUGGEST_URL + "?client=firefox&ds=yt&hl=tr&gl=TR&q=" + encode(query);
            HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(2_500);
            connection.setReadTimeout(2_500);
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                connection.disconnect();
                return new Result(200, new JSONObject().put("suggestions", new JSONArray()));
            }
            byte[] bytes;
            try (InputStream stream = connection.getInputStream()) {
                bytes = readAll(stream);
            } finally {
                connection.disconnect();
            }
            values = parseSuggestions(decodeSuggestBody(bytes));
        } catch (Exception ignored) {
            // Suggestions must not block search; failures are never cached.
            return new Result(200, new JSONObject().put("suggestions", new JSONArray()));
        }
        synchronized (SUGGEST_CACHE) {
            if (SUGGEST_CACHE.size() >= 300) {
                Iterator<String> oldest = SUGGEST_CACHE.keySet().iterator();
                oldest.next();
                oldest.remove();
            }
            SUGGEST_CACHE.put(key, new SuggestEntry(values, System.currentTimeMillis() + 300_000L));
        }
        return new Result(200, new JSONObject().put("suggestions", new JSONArray(values)));
    }

    /** The service mostly sends Turkish letters as windows-1254; strict UTF-8 first. */
    static String decodeSuggestBody(byte[] bytes) {
        try {
            return StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes))
                    .toString();
        } catch (CharacterCodingException error) {
            return new String(bytes, Charset.forName("windows-1254"));
        }
    }

    static List<String> parseSuggestions(String body) throws JSONException {
        JSONArray root = new JSONArray(body);
        JSONArray items = root.optJSONArray(1);
        LinkedHashSet<String> unique = new LinkedHashSet<>();
        if (items != null) {
            for (int index = 0; index < items.length() && unique.size() < 8; index++) {
                Object item = items.opt(index);
                if (item instanceof String && ((String) item).length() <= 200) unique.add((String) item);
            }
        }
        return new ArrayList<>(unique);
    }

    private static byte[] readAll(InputStream stream) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = stream.read(buffer)) != -1) out.write(buffer, 0, read);
        return out.toByteArray();
    }

    private static Result youtubeLinkError(int status, String code) throws JSONException {
        return new Result(status, new JSONObject().put("code", code));
    }

    static String youtubeVideoId(String value) {
        String raw = value == null ? "" : value.trim();
        if (YOUTUBE_VIDEO_ID.matcher(raw).matches()) return raw;
        if (raw.isBlank()) return null;
        try {
            URI uri = new URI(raw.matches("(?i)^https?://.*") ? raw : "https://" + raw);
            String host = uri.getHost();
            if (host == null) return null;
            host = host.toLowerCase(Locale.ROOT).replaceFirst("^www\\.", "");
            String candidate = null;
            if (host.equals("youtu.be")) {
                candidate = firstPathPart(uri.getPath());
            } else if (host.equals("youtube.com") || host.equals("m.youtube.com") || host.equals("music.youtube.com")) {
                candidate = queryParameter(uri.getRawQuery(), "v");
                if (candidate == null) {
                    String[] parts = uri.getPath() == null ? new String[0] : uri.getPath().split("/");
                    if (parts.length >= 3 && (parts[1].equals("shorts") || parts[1].equals("embed") || parts[1].equals("live"))) {
                        candidate = parts[2];
                    }
                }
            }
            return candidate != null && YOUTUBE_VIDEO_ID.matcher(candidate).matches() ? candidate : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    static JSONObject mapYoutubeVideo(JSONObject item, String videoId) throws JSONException {
        JSONObject snippet = item.optJSONObject("snippet");
        JSONObject details = item.optJSONObject("contentDetails");
        JSONObject thumbnails = snippet == null ? null : snippet.optJSONObject("thumbnails");
        String cover = thumbnail(thumbnails, "high", thumbnail(thumbnails, "medium", thumbnail(thumbnails, "default", "/covers/demo-01.svg")));
        return new JSONObject()
                .put("id", "youtube-" + videoId)
                .put("externalId", "youtube-" + videoId)
                .put("title", snippet == null ? "YouTube video" : snippet.optString("title", "YouTube video"))
                .put("artist", snippet == null ? "YouTube" : snippet.optString("channelTitle", "YouTube"))
                .put("album", "YouTube")
                .put("duration", parseYoutubeDuration(details == null ? "" : details.optString("duration", "")))
                .put("cover", cover)
                .put("source", "youtube")
                .put("videoId", videoId)
                .put("externalUrl", "https://www.youtube.com/watch?v=" + videoId);
    }

    /**
     * Smart mix candidates for a playing song, same contract as desktop
     * `/api/spotify/similar`: the artist's top tracks, then those of its
     * closest related artists, from the Spotify web player without a key.
     * Versions of the seed and songs the user owns are filtered on the page.
     * A failure answers 502 with the real reason, which the player shows.
     */
    Result similar(String requestUrl) throws Exception {
        Map<String, String> params = queryParameters(requestUrl);
        String artist = params.getOrDefault("artist", "").trim();
        String title = params.getOrDefault("title", "").trim();
        int requested = parsePositiveInt(params.get("limit"));
        int limit = requested <= 0 ? 12 : Math.min(requested, 30);
        if (artist.isEmpty()) return new Result(200, new JSONObject().put("results", new JSONArray()));
        JSONObject answer = TurkifySpotifyWeb.similar(artist, title, limit);
        return new Result(answer.has("error") ? 502 : 200, answer);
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

    private static String firstPathPart(String path) {
        if (path == null) return null;
        for (String part : path.split("/")) if (!part.isBlank()) return part;
        return null;
    }

    private static String queryParameter(String rawQuery, String wanted) {
        if (rawQuery == null) return null;
        for (String pair : rawQuery.split("&")) {
            String[] parts = pair.split("=", 2);
            if (parts.length == 2 && wanted.equals(decode(parts[0]))) return decode(parts[1]);
        }
        return null;
    }

    private static int parseYoutubeDuration(String value) {
        Matcher matcher = YOUTUBE_DURATION.matcher(value == null ? "" : value);
        if (!matcher.matches()) return 0;
        long hours = parseLong(matcher.group(1));
        long minutes = parseLong(matcher.group(2));
        long seconds = parseLong(matcher.group(3));
        return (int) Math.min(Integer.MAX_VALUE, hours * 3600L + minutes * 60L + seconds);
    }

    private static long parseLong(String value) {
        try { return value == null ? 0L : Long.parseLong(value); }
        catch (NumberFormatException ignored) { return 0L; }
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

    private static final class SuggestEntry {
        final List<String> values;
        final long expires;

        SuggestEntry(List<String> values, long expires) {
            this.values = values;
            this.expires = expires;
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
