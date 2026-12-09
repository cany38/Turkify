package com.cany38.turkify;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import com.chaquo.python.PyObject;
import com.chaquo.python.Python;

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
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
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

    private static final Object PYTHON_MUTEX = new Object();
    private static final ExecutorService SOURCE_EXECUTOR = Executors.newFixedThreadPool(4, runnable -> {
        Thread thread = new Thread(runnable, "turkify-source-search");
        thread.setDaemon(true);
        return thread;
    });
    private static final ExecutorService PYTHON_SEARCH_EXECUTOR = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "turkify-py-search");
        thread.setDaemon(true);
        return thread;
    });

    /**
     * Executes YouTube fallback search via Chaquopy on an isolated single thread
     * with synchronization to prevent GIL race conditions and thread collisions.
     */
    Result searchYoutubeFallback(String query, int limit, boolean podcast) {
        if (query == null || query.isBlank()) {
            try {
                return new Result(200, baseResponse("", new JSONArray()));
            } catch (JSONException e) {
                return new Result(500, new JSONObject());
            }
        }
        Future<Result> future = PYTHON_SEARCH_EXECUTOR.submit(() -> {
            synchronized (PYTHON_MUTEX) {
                try {
                    PyObject module = Python.getInstance().getModule("turkify_downloader");
                    PyObject result = module.callAttr("search_youtube_json", query, limit, podcast);
                    String resultJson = result != null ? result.toString() : "{}";
                    return new Result(200, new JSONObject(resultJson));
                } catch (Exception e) {
                    android.util.Log.e("TurkifySearchService", "Python search failed: " + e.getMessage(), e);
                    try {
                        JSONObject err = baseResponse(query, new JSONArray())
                                .put("errors", new JSONArray().put("Python araması başarısız: " + e.getMessage()));
                        return new Result(503, err);
                    } catch (JSONException je) {
                        return new Result(503, new JSONObject());
                    }
                }
            }
        });

        try {
            return future.get(20, TimeUnit.SECONDS);
        } catch (Exception timeoutOrError) {
            future.cancel(true);
            try {
                JSONObject err = baseResponse(query, new JSONArray())
                        .put("errors", new JSONArray().put("Arama zaman aşımına uğradı."));
                return new Result(504, err);
            } catch (JSONException je) {
                return new Result(504, new JSONObject());
            }
        }
    }

    Result search(String requestUrl, JSONObject headers) throws Exception {
        Map<String, String> params = queryParameters(requestUrl);
        String query = params.getOrDefault("q", "").trim();
        String sources = params.getOrDefault("sources", "spotify,youtube");
        if (query.length() < 2) {
            return new Result(200, baseResponse(query, new JSONArray()));
        }

        String youtubeKey = header(headers, "x-youtube-api-key");
        boolean wantsSpotify = sources.contains("spotify");
        // The podcast (video) road is a YouTube search that also keeps long
        // uploads; it stands in for the music road when ticked.
        boolean podcast = sources.contains("podcast");
        boolean wantsYoutube = sources.contains("youtube") || podcast;

        List<JSONObject> spotify = new ArrayList<>();
        List<JSONObject> youtube = new ArrayList<>();
        JSONArray errors = new JSONArray();
        boolean youtubeQuotaExceeded = false;
        boolean usedBackupKey = false;
        String nextYoutubeToken = "";
        Integer nextSpotifyOffset = null;
        int spotifyOffset = parsePositiveInt(params.get("spotifyOffset"));
        int limit = 20;
        // A page turn without a Spotify cursor means Spotify already ran out;
        // asking again would only repeat its first page (same rule as desktop).
        boolean pageTurn = params.containsKey("spotifyOffset") || params.containsKey("youtubePageToken");

        Future<TurkifySpotifyWeb.Page> spotifyFuture = null;
        // Spotify needs no key: the web player's own search, run concurrently with YouTube.
        if (wantsSpotify && (!pageTurn || params.containsKey("spotifyOffset"))) {
            spotifyFuture = SOURCE_EXECUTOR.submit(() -> TurkifySpotifyWeb.search(query, spotifyOffset, limit));
        }

        // Keyless first: InnerTube needs no key and no quota. The stored key is
        // the backup road, dialled only when the keyless road throws or comes
        // back empty (which is what a silent shape change looks like).
        if (wantsYoutube) {
            String pageToken = params.getOrDefault("youtubePageToken", "");
            boolean keylessFailed = false;
            boolean keylessError = false;
            try {
                YoutubePage page = innerTubeSearch(query, pageToken, podcast);
                if (!page.items.isEmpty() || youtubeKey.isBlank()) {
                    youtube = page.items;
                    nextYoutubeToken = page.nextPageToken;
                } else {
                    keylessFailed = true;
                }
            } catch (Exception error) {
                if (youtubeKey.isBlank()) {
                    keylessError = true;
                } else {
                    keylessFailed = true;
                }
            }
            if (keylessFailed) {
                try {
                    YoutubePage page = youtube(query, youtubeKey, pageToken, limit, podcast);
                    youtube = page.items;
                    nextYoutubeToken = page.nextPageToken;
                    usedBackupKey = true;
                } catch (HttpFailure error) {
                    // A spent quota (429) travels on its own flag, like desktop: the
                    // page shows the short red warning with the hours until reset.
                    if (error.status == 429) {
                        youtubeQuotaExceeded = true;
                    } else {
                        errors.put("YouTube hatası (" + error.status + ").");
                    }
                }
            }
            if ((keylessError || (youtube.isEmpty() && !keylessFailed)) && youtubeKey.isBlank() && !pageTurn) {
                try {
                    Result fallback = searchYoutubeFallback(query, limit, podcast);
                    if (fallback.status == 200) {
                        JSONArray items = new JSONObject(fallback.body).optJSONArray("results");
                        if (items != null) {
                            for (int i = 0; i < items.length(); i++) {
                                JSONObject item = items.optJSONObject(i);
                                if (item != null) youtube.add(item);
                            }
                        }
                    }
                } catch (Throwable ignored) {
                    // Chaquopy may be unavailable in pure-JVM unit tests.
                }
            }
            if (keylessError && youtube.isEmpty()) {
                errors.put("YouTube aramasına ulaşılamadı.");
            }
        }

        if (spotifyFuture != null) {
            try {
                TurkifySpotifyWeb.Page page = spotifyFuture.get(20, TimeUnit.SECONDS);
                if (page.error != null) {
                    errors.put(page.error);
                } else {
                    spotify = page.tracks;
                    nextSpotifyOffset = page.nextOffset;
                }
            } catch (Exception error) {
                errors.put("Spotify aramasına ulaşılamadı.");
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
        if (usedBackupKey) body.put("usedBackupKey", true);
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

        // Keyless road (InnerTube player) first; the stored key is the backup.
        try {
            JSONObject track = innerTubeVideo(videoId);
            if (track != null) return new Result(200, new JSONObject().put("track", track));
            if (apiKey.isBlank()) return youtubeLinkError(404, "YOUTUBE_LINK_NOT_FOUND");
        } catch (Exception error) {
            if (apiKey.isBlank()) return youtubeLinkError(502, "YOUTUBE_LINK_UNAVAILABLE");
        }

        String url = YOUTUBE_VIDEOS + "?part=snippet,contentDetails&id="
                + encode(videoId) + "&key=" + encode(apiKey);
        HttpResult response = request("GET", url, Map.of(), null);
        if (response.status < 200 || response.status >= 300) {
            return youtubeLinkError(response.status, response.status == 429
                    ? "YOUTUBE_LINK_QUOTA_EXCEEDED"
                    : "YOUTUBE_LINK_UNAVAILABLE", true);
        }

        JSONObject root = new JSONObject(response.body);
        JSONArray items = root.optJSONArray("items");
        JSONObject item = items == null || items.length() == 0 ? null : items.optJSONObject(0);
        if (item == null) {
            return youtubeLinkError(404, "YOUTUBE_LINK_NOT_FOUND", true);
        }
        return new Result(200, new JSONObject().put("track", mapYoutubeVideo(item, videoId)).put("usedBackupKey", true));
    }

    Result instagramLink(String requestUrl) throws Exception {
        String raw = queryParameters(requestUrl).getOrDefault("url", "");
        TurkifyInstagram.Link link = TurkifyInstagram.parse(raw);
        if (link == null) {
            return instagramError(400, "INVALID_URL", "Geçerli bir Instagram bağlantısı yapıştır.");
        }
        Future<JSONObject> future = PYTHON_SEARCH_EXECUTOR.submit(() -> {
            synchronized (PYTHON_MUTEX) {
                PyObject module = Python.getInstance().getModule("turkify_downloader");
                // yt-dlp --dump-single-json --no-playlist --no-warnings -- <canonical>
                PyObject result = module.callAttr("instagram_link_json", link.canonicalUrl);
                return new JSONObject(result == null ? "{}" : result.toString());
            }
        });
        JSONObject answer;
        try {
            answer = future.get(30, TimeUnit.SECONDS);
        } catch (TimeoutException timeout) {
            future.cancel(true);
            return instagramError(504, "TIMEOUT", "Instagram bağlantısı zaman aşımına uğradı.");
        } catch (Exception error) {
            return instagramFailure(error.getMessage());
        }
        if (answer.has("error")) return instagramFailure(answer.optString("error"));
        JSONObject info = answer.optJSONObject("info");
        if (info == null) {
            return instagramError(502, "BAD_RESPONSE", "Instagram yanıtı okunamadı.");
        }

        String title = instagramText(info.optString("track"), "");
        if (title.isEmpty()) title = instagramText(info.optString("title"), "Instagram " + link.shortcode);
        String artist = instagramText(info.optString("artist"), "");
        if (artist.isEmpty()) artist = instagramText(info.optString("creator"), "");
        if (artist.isEmpty()) artist = instagramText(info.optString("uploader"), "");
        if (artist.isEmpty()) artist = instagramText(info.optString("channel"), "Instagram");
        double rawDuration = info.optDouble("duration", 0);
        int duration = Double.isFinite(rawDuration) && rawDuration > 0
                ? (int) Math.round(rawDuration)
                : 0;
        String thumbnail = instagramText(info.optString("thumbnail"), "");
        String cover = TurkifyInstagram.coverDataUrl(thumbnail);
        if (cover == null) {
            cover = TurkifyInstagram.isAllowedMediaUrl(thumbnail) ? thumbnail : "/covers/demo-01.svg";
        }
        JSONObject track = new JSONObject()
                .put("id", "instagram-" + link.shortcode)
                .put("title", title)
                .put("artist", artist)
                .put("album", "Instagram")
                .put("duration", duration)
                .put("cover", cover)
                .put("source", "instagram")
                .put("shortcode", link.shortcode)
                .put("externalUrl", link.canonicalUrl);
        return new Result(200, new JSONObject().put("track", track));
    }

    private static String instagramText(String value, String fallback) {
        String text = value == null ? "" : value.trim();
        if (text.isEmpty()) return fallback;
        return text.length() > 300 ? text.substring(0, 300) : text;
    }

    private static Result instagramFailure(String detail) throws JSONException {
        boolean missing = detail != null && Pattern.compile(
                "private|login|sign in|not available|unavailable|404|forbidden",
                Pattern.CASE_INSENSITIVE).matcher(detail).find();
        return instagramError(
                missing ? 404 : 502,
                missing ? "UNAVAILABLE" : "FETCH_FAILED",
                missing
                        ? "Bu Instagram içeriği gizli, silinmiş veya giriş istiyor."
                        : "Instagram içeriği okunamadı.");
    }

    private static Result instagramError(int status, String code, String message) throws JSONException {
        return new Result(status, new JSONObject().put("code", code).put("error", message));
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
            String url = SUGGEST_URL + "?client=firefox&ds=yt&hl=tr&gl=TR&oe=utf-8&q=" + encode(query);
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

    /** Same error, flagged as produced after the keyless road fell back. */
    private static Result youtubeLinkError(int status, String code, boolean usedBackupKey) throws JSONException {
        JSONObject body = new JSONObject().put("code", code);
        if (usedBackupKey) body.put("usedBackupKey", true);
        return new Result(status, body);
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
    /**
     * `/api/youtube/trending`: the items Discover sprinkles through its feed.
     * Keyless only here, so it is a search for Turkey's trending songs or
     * videos; a failure answers 502 with its reason, never an empty list.
     */
    Result trending(String requestUrl) throws Exception {
        Map<String, String> params = queryParameters(requestUrl);
        boolean music = "music".equals(params.getOrDefault("kind", ""));
        String query = music ? "Türkiye trend şarkılar" : "Türkiye trend videolar";
        try {
            YoutubePage page = innerTubeSearch(query, "", false);
            JSONArray results = new JSONArray();
            for (JSONObject track : page.items) results.put(track);
            return new Result(200, new JSONObject().put("results", results));
        } catch (Exception error) {
            String reason = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
            if (reason.length() > 160) reason = reason.substring(0, 160);
            return new Result(502, new JSONObject()
                    .put("results", new JSONArray())
                    .put("error", "YouTube trend listesine ulaşılamadı (" + reason + ")."));
        }
    }

    Result similar(String requestUrl) throws Exception {
        Map<String, String> params = queryParameters(requestUrl);
        String artist = params.getOrDefault("artist", "").trim();
        String title = params.getOrDefault("title", "").trim();
        String rawVideoId = params.getOrDefault("videoId", "").trim();
        String videoId = YOUTUBE_VIDEO_ID.matcher(rawVideoId).matches() ? rawVideoId : "";
        int requested = parsePositiveInt(params.get("limit"));
        int limit = requested <= 0 ? 12 : Math.min(requested, 30);
        if (artist.isEmpty()) {
            return new Result(200, new JSONObject()
                    .put("results", new JSONArray())
                    .put("relatedArtists", new JSONArray()));
        }
        JSONObject answer = TurkifySpotifyWeb.similar(artist, title, limit);
        boolean failed = answer.has("error");
        List<JSONObject> spotifyTracks = TurkifySpotifyWeb.tracks(answer);
        // Spotify knows little about a YouTube phonk/slowed/cover upload whose
        // channel is not an artist: its own Mix fills the rest. A failure keeps
        // its 502 and its reason instead of hiding behind the fallback.
        List<JSONObject> merged = spotifyTracks;
        if (!failed && spotifyTracks.size() < SIMILAR_MIN_SPOTIFY_RESULTS && !videoId.isEmpty()) {
            merged = mergeSimilarResults(spotifyTracks, youtubeMix(videoId, limit), videoId, limit);
        }
        JSONArray results = new JSONArray();
        for (JSONObject track : merged) results.put(track);
        JSONObject body = new JSONObject()
                .put("results", results)
                .put("relatedArtists", TurkifySpotifyWeb.relatedArtists(answer));
        if (failed) body.put("error", answer.optString("error"));
        return new Result(failed ? 502 : 200, body);
    }

    private YoutubePage youtube(String query, String apiKey, String pageToken, int limit, boolean podcast) throws Exception {
        StringBuilder url = new StringBuilder(YOUTUBE_SEARCH)
                .append("?part=snippet&type=video&maxResults=").append(limit)
                .append("&q=").append(encode(query)).append("&key=").append(encode(apiKey));
        // The music road restricts to the Music category; the podcast road
        // must not, or long uploads never surface.
        if (!podcast) url.append("&videoCategoryId=10");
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
                JSONObject track = new JSONObject()
                        .put("id", "youtube-" + videoId)
                        .put("title", snippet.optString("title", "Unknown"))
                        .put("artist", snippet.optString("channelTitle", "YouTube"))
                        .put("album", "YouTube")
                        .put("duration", 0)
                        .put("cover", cover)
                        .put("source", "youtube")
                        .put("videoId", videoId)
                        .put("externalUrl", "https://www.youtube.com/watch?v=" + videoId);
                if (podcast) track.put("podcast", true);
                result.add(track);
            }
        }
        return new YoutubePage(result, root.optString("nextPageToken", ""));
    }

    // --- Keyless YouTube (InnerTube) -----------------------------------------
    //
    // The same road youtube.com's own web player uses: the public web client
    // key, no account, no daily quota. The response shape is undocumented, so
    // every field is read defensively and an unusable row is dropped instead
    // of throwing.

    private static final String INNERTUBE_BASE = "https://www.youtube.com/youtubei/v1";
    private static final String INNERTUBE_WEB_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
    private static final String INNERTUBE_CLIENT_VERSION = "2.20240701.00.00";
    private static final String DESKTOP_USER_AGENT =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";
    private static final String FALLBACK_COVER = "/covers/demo-01.svg";
    /** InnerTube answers about twenty rows a page; a longer video is not a song. */
    private static final int MAX_PAGE_TRACKS = 20;
    private static final int MAX_TRACK_SECONDS = 1800;
    /** Podcast episodes run long; the podcast road accepts up to six hours. */
    private static final int MAX_PODCAST_SECONDS = 6 * 3600;
    /** Below this many Spotify hits the playing video's own YouTube Mix is asked. */
    static final int SIMILAR_MIN_SPOTIFY_RESULTS = 3;
    private static final int MIX_TRACK_LIMIT = 25;
    private static final long MIX_TTL_MS = 60 * 60 * 1000L;
    private static final long MIX_EMPTY_TTL_MS = 5 * 60 * 1000L;
    private static final int MIX_CACHE_MAX_ENTRIES = 100;
    private static final String MIX_INITIAL_DATA = "var ytInitialData = ";
    private static final Map<String, MixEntry> MIX_CACHE = new LinkedHashMap<>();

    private static JSONObject innerTubeContext() throws JSONException {
        return new JSONObject().put("client", new JSONObject()
                .put("clientName", "WEB")
                .put("clientVersion", INNERTUBE_CLIENT_VERSION)
                .put("hl", "tr")
                .put("gl", "TR"));
    }

    private static JSONObject innerTubePost(String path, JSONObject body) throws Exception {
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Type", "application/json");
        headers.put("User-Agent", DESKTOP_USER_AGENT);
        headers.put("Accept-Language", "tr-TR,tr;q=0.9,en;q=0.6");
        HttpResult response = request("POST", INNERTUBE_BASE + "/" + path + "?key=" + INNERTUBE_WEB_KEY,
                headers, body.toString());
        if (response.status < 200 || response.status >= 300) throw new HttpFailure(response.status);
        return new JSONObject(response.body);
    }

    /** Every `videoRenderer` in the tree, in document order. */
    static void collectVideos(Object node, List<JSONObject> out) {
        if (node instanceof JSONArray) {
            JSONArray array = (JSONArray) node;
            for (int index = 0; index < array.length(); index++) collectVideos(array.opt(index), out);
            return;
        }
        if (!(node instanceof JSONObject)) return;
        JSONObject object = (JSONObject) node;
        JSONObject video = object.optJSONObject("videoRenderer");
        if (video == null) video = object.optJSONObject("gridVideoRenderer");
        if (video != null) out.add(video);
        for (Iterator<String> keys = object.keys(); keys.hasNext(); ) {
            collectVideos(object.opt(keys.next()), out);
        }
    }

    /** The first continuation token in the tree; the last page carries none. */
    private static String firstContinuation(Object node) {
        if (node instanceof JSONArray) {
            JSONArray array = (JSONArray) node;
            for (int index = 0; index < array.length(); index++) {
                String found = firstContinuation(array.opt(index));
                if (found != null) return found;
            }
            return null;
        }
        if (!(node instanceof JSONObject)) return null;
        JSONObject object = (JSONObject) node;
        JSONObject command = object.optJSONObject("continuationCommand");
        if (command != null) {
            String token = command.optString("token", "");
            if (!token.isEmpty()) return token;
        }
        for (Iterator<String> keys = object.keys(); keys.hasNext(); ) {
            String found = firstContinuation(object.opt(keys.next()));
            if (found != null) return found;
        }
        return null;
    }

    /** `simpleText`, or the concatenated `runs`; YouTube alternates between them. */
    private static String textOf(Object node) {
        if (!(node instanceof JSONObject)) return "";
        JSONObject object = (JSONObject) node;
        String simple = object.optString("simpleText", "");
        if (!simple.isEmpty()) return simple.trim();
        JSONArray runs = object.optJSONArray("runs");
        if (runs == null) return "";
        StringBuilder text = new StringBuilder();
        for (int index = 0; index < runs.length(); index++) {
            JSONObject run = runs.optJSONObject(index);
            if (run != null) text.append(run.optString("text", ""));
        }
        return text.toString().trim();
    }

    /** "3:45" or "1:02:33" to seconds; 0 when unreadable. */
    private static int durationOfText(Object node) {
        String text = textOf(node);
        if (text.isEmpty()) return 0;
        long total = 0;
        for (String part : text.split(":")) {
            int value;
            try {
                value = Integer.parseInt(part.trim());
            } catch (NumberFormatException error) {
                return 0;
            }
            if (value < 0) return 0;
            total = total * 60 + value;
            // A run of absurd segments must not wrap into a plausible duration.
            if (total > Integer.MAX_VALUE) return 0;
        }
        return (int) total;
    }

    /** Cover URLs, largest last, as the renderer lists them. */
    private static String lastThumbnail(Object node) {
        if (!(node instanceof JSONObject)) return FALLBACK_COVER;
        JSONArray list = ((JSONObject) node).optJSONArray("thumbnails");
        if (list == null) return FALLBACK_COVER;
        String url = "";
        for (int index = 0; index < list.length(); index++) {
            JSONObject entry = list.optJSONObject(index);
            if (entry == null) continue;
            String candidate = entry.optString("url", "");
            if (!candidate.isEmpty()) url = candidate;
        }
        return url.isEmpty() ? FALLBACK_COVER : url;
    }

    /** Live broadcasts carry a live badge or LIVE thumbnail overlay and never play cleanly as tracks. */
    static boolean isLiveVideo(JSONObject video) {
        JSONArray badges = video.optJSONArray("badges");
        if (badges != null) {
            for (int index = 0; index < badges.length(); index++) {
                JSONObject badge = badges.optJSONObject(index);
                JSONObject renderer = badge == null ? null : badge.optJSONObject("metadataBadgeRenderer");
                if (renderer != null && "BADGE_STYLE_TYPE_LIVE_NOW".equals(renderer.optString("style", ""))) {
                    return true;
                }
            }
        }
        JSONArray overlays = video.optJSONArray("thumbnailOverlays");
        if (overlays != null) {
            for (int index = 0; index < overlays.length(); index++) {
                JSONObject overlay = overlays.optJSONObject(index);
                JSONObject renderer = overlay == null ? null : overlay.optJSONObject("thumbnailOverlayTimeStatusRenderer");
                if (renderer == null) continue;
                if ("LIVE".equals(renderer.optString("style", ""))) return true;
                String text = textOf(renderer.opt("text")).toUpperCase(Locale.ROOT);
                if ("LIVE".equals(text) || "CANLI".equals(text)) return true;
            }
        }
        return false;
    }

    /** Reads duration from `lengthText`, `thumbnailOverlays`, or `lengthSeconds`. */
    private static int extractVideoDuration(JSONObject video) {
        int fromText = durationOfText(video.opt("lengthText"));
        if (fromText > 0) return fromText;
        JSONArray overlays = video.optJSONArray("thumbnailOverlays");
        if (overlays != null) {
            for (int index = 0; index < overlays.length(); index++) {
                JSONObject overlay = overlays.optJSONObject(index);
                JSONObject renderer = overlay == null ? null : overlay.optJSONObject("thumbnailOverlayTimeStatusRenderer");
                if (renderer != null) {
                    int fromOverlay = durationOfText(renderer.opt("text"));
                    if (fromOverlay > 0) return fromOverlay;
                }
            }
        }
        int fromField = parsePositiveInt(video.optString("lengthSeconds", "0"));
        return Math.max(0, fromField);
    }

    /** A `videoRenderer` to the search-result shape; null for anything unusable. */
    static JSONObject mapInnerTubeVideo(JSONObject video, boolean podcast) throws JSONException {
        String videoId = video.optString("videoId", "");
        String title = textOf(video.opt("title"));
        if (videoId.isEmpty() || title.isEmpty() || isLiveVideo(video)) return null;
        int duration = extractVideoDuration(video);
        // The music road skips long uploads; the podcast road keeps them.
        int maxSeconds = podcast ? MAX_PODCAST_SECONDS : MAX_TRACK_SECONDS;
        if (duration > 0 && duration > maxSeconds) return null;
        String artist = textOf(video.opt("ownerText"));
        if (artist.isEmpty()) artist = textOf(video.opt("longBylineText"));
        if (artist.isEmpty()) artist = textOf(video.opt("shortBylineText"));
        if (artist.isEmpty()) artist = "YouTube";
        JSONObject track = new JSONObject()
                .put("id", "youtube-" + videoId)
                .put("externalId", "youtube-" + videoId)
                .put("title", title)
                .put("artist", artist)
                .put("album", "YouTube")
                .put("duration", duration)
                .put("cover", lastThumbnail(video.opt("thumbnail")))
                .put("source", "youtube")
                .put("videoId", videoId)
                .put("externalUrl", "https://www.youtube.com/watch?v=" + videoId);
        if (podcast) track.put("podcast", true);
        return track;
    }

    private static YoutubePage innerTubeSearch(String query, String continuation, boolean podcast) throws Exception {
        JSONObject body = new JSONObject().put("context", innerTubeContext());
        if (continuation != null && !continuation.isBlank()) body.put("continuation", continuation);
        else body.put("query", query);
        JSONObject payload = innerTubePost("search", body);

        List<JSONObject> videos = new ArrayList<>();
        collectVideos(payload, videos);

        List<JSONObject> tracks = new ArrayList<>();
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        for (JSONObject video : videos) {
            JSONObject track = mapInnerTubeVideo(video, podcast);
            if (track == null) continue;
            if (!seen.add(track.optString("id", ""))) continue;
            tracks.add(track);
            if (tracks.size() >= MAX_PAGE_TRACKS) break;
        }
        // A page that yields no usable row also yields no cursor, so a shape
        // change cannot loop the client forever.
        String next = tracks.isEmpty() ? null : firstContinuation(payload);
        return new YoutubePage(tracks, next == null ? "" : next);
    }

    /** First InnerTube hit whose real duration fits the expected length. */
    static String pickInnerTubeMatch(List<JSONObject> tracks, int expectedDuration) {
        if (tracks == null || tracks.isEmpty()) return null;
        String first = null;
        String closest = null;
        int closestDelta = Integer.MAX_VALUE;
        for (JSONObject track : tracks) {
            String videoId = track.optString("videoId", "");
            if (videoId.isEmpty()) continue;
            if (first == null) first = videoId;
            int duration = track.optInt("duration", 0);
            if (expectedDuration <= 0 || duration <= 0) continue;
            int delta = Math.abs(duration - expectedDuration);
            if (delta <= 3) return videoId;
            if (delta < closestDelta) {
                closestDelta = delta;
                closest = videoId;
            }
        }
        return expectedDuration > 0 && closest != null ? closest : first;
    }

    /** Native, keyless matching before the Python yt-dlp search fallback. */
    static String matchVideoId(String title, String artist, int expectedDuration) {
        String query = ((title == null ? "" : title.trim()) + " " + (artist == null ? "" : artist.trim())).trim();
        if (query.length() < 2) return null;
        try {
            return pickInnerTubeMatch(innerTubeSearch(query, "", false).items, expectedDuration);
        } catch (Exception ignored) {
            return null;
        }
    }

    /** One video's metadata through the player endpoint; null when unusable. */
    private static JSONObject innerTubeVideo(String videoId) throws Exception {
        JSONObject body = new JSONObject()
                .put("context", innerTubeContext())
                .put("videoId", videoId)
                .put("contentCheckOk", true)
                .put("racyCheckOk", true);
        JSONObject payload = innerTubePost("player", body);
        // UNPLAYABLE still carries full metadata (the stream needs a signature
        // and a PO token, which yt-dlp supplies at playback time); only a
        // missing videoDetails means "no such video".
        JSONObject details = payload.optJSONObject("videoDetails");
        if (details == null) return null;
        String title = details.optString("title", "").trim();
        if (title.isEmpty()) return null;
        String author = details.optString("author", "").trim();
        if (author.isEmpty()) author = "YouTube";
        int seconds = 0;
        try {
            seconds = Integer.parseInt(details.optString("lengthSeconds", "0").trim());
        } catch (NumberFormatException ignored) {
            // Unreadable length stays 0.
        }
        return new JSONObject()
                .put("id", "youtube-" + videoId)
                .put("externalId", "youtube-" + videoId)
                .put("title", title)
                .put("artist", author)
                .put("album", "YouTube")
                .put("duration", Math.max(0, seconds))
                .put("cover", lastThumbnail(details.opt("thumbnail")))
                .put("source", "youtube")
                .put("videoId", videoId)
                .put("externalUrl", "https://www.youtube.com/watch?v=" + videoId);
    }

    /** YouTube's radio list id for one upload: RD<videoId>. */
    static String youtubeMixListId(String videoId) {
        String id = videoId == null ? "" : videoId.trim();
        return YOUTUBE_VIDEO_ID.matcher(id).matches() ? "RD" + id : null;
    }

    /** The watch page whose playlist panel holds the Mix for this video. */
    static String youtubeMixUrl(String videoId) {
        String listId = youtubeMixListId(videoId);
        if (listId == null) return null;
        return "https://www.youtube.com/watch?v=" + encode(videoId.trim()) + "&list=" + encode(listId);
    }

    /** Every `playlistPanelVideoRenderer` in the tree, in document order. */
    static void collectMixVideos(Object node, List<JSONObject> out) {
        if (node instanceof JSONArray) {
            JSONArray array = (JSONArray) node;
            for (int index = 0; index < array.length(); index++) collectMixVideos(array.opt(index), out);
            return;
        }
        if (!(node instanceof JSONObject)) return;
        JSONObject object = (JSONObject) node;
        JSONObject video = object.optJSONObject("playlistPanelVideoRenderer");
        if (video != null) out.add(video);
        for (Iterator<String> keys = object.keys(); keys.hasNext(); ) {
            collectMixVideos(object.opt(keys.next()), out);
        }
    }

    /**
     * The Mix rows from a watch page's embedded `ytInitialData`. The seed
     * video, repeats, live rows and full-length mixes are dropped, exactly as
     * the InnerTube search road drops them.
     */
    static List<JSONObject> parseYoutubeMixPage(String html, String seedVideoId, int limit) {
        List<JSONObject> tracks = new ArrayList<>();
        if (html == null) return tracks;
        int marker = html.indexOf(MIX_INITIAL_DATA);
        if (marker < 0) return tracks;
        JSONObject root;
        try {
            root = new JSONObject(new JSONTokener(html.substring(marker + MIX_INITIAL_DATA.length())));
        } catch (JSONException error) {
            return tracks;
        }
        List<JSONObject> videos = new ArrayList<>();
        collectMixVideos(root, videos);
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        int max = Math.max(1, Math.min(limit, MIX_TRACK_LIMIT));
        for (JSONObject video : videos) {
            JSONObject track;
            try {
                track = mapInnerTubeVideo(video, false);
            } catch (JSONException error) {
                continue;
            }
            if (track == null) continue;
            String videoId = track.optString("videoId", "");
            if (videoId.isEmpty() || videoId.equals(seedVideoId)) continue;
            if (!seen.add(track.optString("id", ""))) continue;
            tracks.add(track);
            if (tracks.size() >= max) break;
        }
        return tracks;
    }

    /** Spotify's rows first, then fresh Mix rows, each song once. */
    static List<JSONObject> mergeSimilarResults(
            List<JSONObject> spotify, List<JSONObject> mix, String seedVideoId, int limit) {
        List<JSONObject> merged = new ArrayList<>();
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        for (JSONObject track : spotify) {
            if (seen.add(track.optString("id", ""))) merged.add(track);
        }
        for (JSONObject track : mix) {
            String videoId = track.optString("videoId", "");
            if (!seedVideoId.isEmpty() && seedVideoId.equals(videoId)) continue;
            if (seen.add(track.optString("id", ""))) merged.add(track);
        }
        return merged.size() > limit ? new ArrayList<>(merged.subList(0, limit)) : merged;
    }

    /** The cached Mix for a video, or an empty list when the page cannot be read. */
    private static List<JSONObject> youtubeMix(String videoId, int limit) {
        long now = System.currentTimeMillis();
        synchronized (MIX_CACHE) {
            MixEntry cached = MIX_CACHE.get(videoId);
            if (cached != null) {
                if (cached.expires > now) return cached.tracks;
                MIX_CACHE.remove(videoId);
            }
        }
        List<JSONObject> tracks = new ArrayList<>();
        String url = youtubeMixUrl(videoId);
        if (url != null) {
            try {
                Map<String, String> headers = new HashMap<>();
                headers.put("User-Agent", DESKTOP_USER_AGENT);
                headers.put("Accept-Language", "tr-TR,tr;q=0.9,en;q=0.6");
                headers.put("Accept", "text/html,application/xhtml+xml");
                HttpResult response = request("GET", url, headers, null);
                if (response.status >= 200 && response.status < 300) {
                    tracks = parseYoutubeMixPage(response.body, videoId, limit);
                }
            } catch (Exception ignored) {
                // A Mix that cannot be read leaves the Spotify rows in place.
            }
        }
        synchronized (MIX_CACHE) {
            MIX_CACHE.remove(videoId);
            MIX_CACHE.put(videoId, new MixEntry(
                    now + (tracks.isEmpty() ? MIX_EMPTY_TTL_MS : MIX_TTL_MS), tracks));
            for (Iterator<Map.Entry<String, MixEntry>> entries = MIX_CACHE.entrySet().iterator(); entries.hasNext(); ) {
                if (entries.next().getValue().expires <= now) entries.remove();
            }
            while (MIX_CACHE.size() > MIX_CACHE_MAX_ENTRIES) {
                Iterator<String> oldest = MIX_CACHE.keySet().iterator();
                if (!oldest.hasNext()) break;
                oldest.next();
                oldest.remove();
            }
        }
        return tracks;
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
        long hours = Math.min(parseLong(matcher.group(1)), 100_000L);
        long minutes = Math.min(parseLong(matcher.group(2)), 100_000L);
        long seconds = Math.min(parseLong(matcher.group(3)), 100_000L);
        // Clamped fields keep the sum far inside long range, so the cast is safe.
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
        if (value == null) return "";
        try {
            return URLEncoder.encode(value, StandardCharsets.UTF_8.name());
        } catch (java.io.UnsupportedEncodingException error) {
            return value;
        }
    }

    private static String decode(String value) {
        if (value == null) return "";
        try {
            return URLDecoder.decode(value, StandardCharsets.UTF_8.name());
        } catch (java.io.UnsupportedEncodingException error) {
            return value;
        }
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

    private static final class MixEntry {
        final long expires;
        final List<JSONObject> tracks;

        MixEntry(long expires, List<JSONObject> tracks) {
            this.expires = expires;
            this.tracks = tracks;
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
