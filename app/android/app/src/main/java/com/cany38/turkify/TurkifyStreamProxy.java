package com.cany38.turkify;

import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import com.chaquo.python.PyObject;
import com.chaquo.python.Python;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Plays an undownloaded search hit without saving it. yt-dlp resolves the
 * direct audio address once; the WebView's `/api/stream` request is then piped
 * through here so the audio stays same-origin (the Web Audio remix chain
 * outputs silence for cross-origin media). Nothing touches the Musics folder.
 */
final class TurkifyStreamProxy {
    // Signed googlevideo addresses live for hours; stay well inside that.
    private static final long TTL_MS = TimeUnit.MINUTES.toMillis(45);
    private static final long RESOLVE_TIMEOUT_S = 90;
    private static final ExecutorService RESOLVERS = Executors.newFixedThreadPool(2);
    private static final Map<String, CompletableFuture<Resolved>> RESOLVED = new ConcurrentHashMap<>();

    /**
     * Where the app keeps music, so the Python side can find `cookies.txt`
     * before any download has run. Set once from the plugin's `load()`.
     */
    private static volatile String musicDirectory = "";

    static void setMusicDirectory(String directory) {
        musicDirectory = directory == null ? "" : directory;
    }

    private TurkifyStreamProxy() {}

    static final class Target {
        final String source;
        final String value;
        final String format;
        /** Spotify length in seconds (0 unknown); picks the right-length YouTube upload. */
        final int expectedDuration;
        /** Height the picture is capped at; 0 asks for the sound. */
        final int videoHeight;
        /** Row metadata for the desktop-style title-only fallback. */
        final String title;
        final String artist;

        Target(String source, String value, String format, int expectedDuration, int videoHeight,
                String title, String artist) {
            this.source = source;
            this.value = value;
            this.format = format;
            this.expectedDuration = expectedDuration;
            this.videoHeight = videoHeight;
            this.title = title;
            this.artist = artist;
        }

        String key() {
            return format + "|" + videoHeight + "|" + source + "|" + value + "|" + expectedDuration
                    + "|" + title + "|" + artist;
        }
    }

    private static final class Resolved {
        final String url;
        final String mimeType;
        final Map<String, String> headers;
        final long createdAt;

        Resolved(String url, String mimeType, Map<String, String> headers, long createdAt) {
            this.url = url;
            this.mimeType = mimeType;
            this.headers = headers;
            this.createdAt = createdAt;
        }
    }

    /** Parameters shared by `/api/stream?...` and `/api/stream/resolve?...`; null when invalid. */
    static Target targetFor(Uri uri) {
        return targetForParams(
                uri.getQueryParameter("format"),
                uri.getQueryParameter("video"),
                uri.getQueryParameter("title"),
                uri.getQueryParameter("artist"),
                uri.getQueryParameter("v"),
                uri.getQueryParameter("q"),
                uri.getQueryParameter("duration"),
                uri.getQueryParameter("instagramUrl"));
    }

    /** Same parse without Android's Uri, so the native endpoint contract is unit-testable. */
    static Target targetForParams(String formatValue, String videoValue, String titleValue,
            String artistValue, String videoIdValue, String queryValue, String durationValue) {
        return targetForParams(formatValue, videoValue, titleValue, artistValue,
                videoIdValue, queryValue, durationValue, "");
    }

    static Target targetForParams(String formatValue, String videoValue, String titleValue,
            String artistValue, String videoIdValue, String queryValue, String durationValue,
            String instagramUrlValue) {
        String format = "opus".equals(formatValue) ? "opus" : "aac";
        int videoHeight = videoHeight(videoValue);
        String title = trim(titleValue);
        String artist = trim(artistValue);
        String instagramUrl = trim(instagramUrlValue);
        if (!instagramUrl.isEmpty()) {
            TurkifyInstagram.Link link = TurkifyInstagram.parse(instagramUrl);
            return link == null ? null : new Target(
                    "instagram", link.canonicalUrl, format,
                    durationSeconds(durationValue), videoHeight, title, artist);
        }
        String videoId = trim(videoIdValue);
        if (!videoId.isEmpty()) {
            return videoId.matches("[A-Za-z0-9_-]{6,20}")
                    ? new Target("youtube", videoId, format, 0, videoHeight, title, artist)
                    : null;
        }
        String query = trim(queryValue);
        if (query.length() < 2) return null;
        return new Target("search", query.length() > 200 ? query.substring(0, 200) : query, format,
                durationSeconds(durationValue), videoHeight, title, artist);
    }

    /** Picture height from the `video` parameter; 0 when absent or absurd. */
    static int videoHeight(String value) {
        try {
            int height = Integer.parseInt(value == null ? "" : value.trim());
            return height >= 144 && height <= 2160 ? height : 0;
        } catch (NumberFormatException error) {
            return 0;
        }
    }

    /** Whole seconds from the `duration` parameter; 0 when missing or absurd. */
    static int durationSeconds(String value) {
        try {
            double seconds = Double.parseDouble(value == null ? "" : value.trim());
            return seconds > 0 && seconds < 24 * 3600 ? (int) Math.round(seconds) : 0;
        } catch (NumberFormatException error) {
            return 0;
        }
    }

    /** Resolves (or reuses) the address; concurrent callers share one yt-dlp run. */
    static void warm(Target target) throws Exception {
        resolve(target);
    }

    /** Drops the cached address; the player's silent retry resolves anew. */
    static void forget(Target target) {
        RESOLVED.remove(target.key());
    }

    private static Resolved resolve(Target target) throws Exception {
        for (int attempt = 0; attempt < 2; attempt++) {
            CompletableFuture<Resolved> future = RESOLVED.computeIfAbsent(target.key(),
                    key -> CompletableFuture.supplyAsync(() -> resolveNow(target), RESOLVERS));
            Resolved resolved;
            try {
                resolved = future.get(RESOLVE_TIMEOUT_S, TimeUnit.SECONDS);
            } catch (ExecutionException error) {
                RESOLVED.remove(target.key(), future);
                Throwable cause = error.getCause();
                // A playback resolve that meets the bot check switches badges off.
                TurkifyYoutubeCooldown.noteFailure(cause);
                if (cause instanceof Exception) throw (Exception) cause;
                throw error;
            } catch (TimeoutException timeout) {
                // A resolve that ran out of time used to keep its future in the
                // map: every tap on the same track took the same future out of
                // it, waited the same 90 seconds again and failed the same way -
                // only `fresh=1`, which the page sends once and only on the
                // audio element's own error paths, ever cleared it. Dropped
                // here so the next request resolves anew. cancel() is best
                // effort (Chaquopy's yt-dlp call does not answer an interrupt),
                // but a resolve still queued for a free thread never runs.
                RESOLVED.remove(target.key(), future);
                future.cancel(true);
                throw new IOException("Ses adresi zaman aşımına uğradı.", timeout);
            } catch (InterruptedException interrupted) {
                // Same cleanup, and the flag goes back to the caller: this runs
                // on a WebView request thread that has to stay interruptible.
                RESOLVED.remove(target.key(), future);
                future.cancel(true);
                Thread.currentThread().interrupt();
                throw interrupted;
            }
            if (System.currentTimeMillis() - resolved.createdAt < TTL_MS) return resolved;
            RESOLVED.remove(target.key(), future);
        }
        throw new IOException("Ses adresi yenilenemedi.");
    }

    private static Resolved resolveNow(Target target) {
        try {
            if ("search".equals(target.source) && (!target.title.isEmpty() || !target.artist.isEmpty())) {
                String matched = TurkifySearchService.matchVideoId(target.title, target.artist, target.expectedDuration);
                if (matched == null) matched = TurkifySearchService.matchVideoId(target.value, "", target.expectedDuration);
                if (matched != null) {
                    target = new Target("youtube", matched, target.format, target.expectedDuration,
                            target.videoHeight, target.title, target.artist);
                }
            }
            PyObject result = Python.getInstance()
                    .getModule("turkify_downloader")
                    .callAttr("resolve_stream_json", target.source, target.value, target.format,
                            target.expectedDuration, musicDirectory, target.videoHeight,
                            target.title, target.artist);
            JSONObject json = new JSONObject(result == null ? "{}" : result.toString());
            String url = json.optString("url", "");
            if ("instagram".equals(target.source) && !TurkifyInstagram.isAllowedMediaUrl(url)) {
                throw new IOException("Güvenli olmayan medya adresi.");
            }
            if (!url.startsWith("https://")) throw new IOException("Çalınabilir ses bulunamadı.");
            Map<String, String> headers = new HashMap<>();
            JSONObject rawHeaders = json.optJSONObject("headers");
            if (rawHeaders != null) {
                Iterator<String> keys = rawHeaders.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    headers.put(key, rawHeaders.optString(key, ""));
                }
            }
            return new Resolved(url, json.optString("mimeType", "audio/mp4"), headers, System.currentTimeMillis());
        } catch (Exception error) {
            throw new CompletionException(error);
        }
    }

    /** Called from the WebView's request thread; blocking here is expected. */
    static WebResourceResponse serve(WebResourceRequest request) {
        Target target = targetFor(request.getUrl());
        if (target == null) return error(400, "Geçersiz akış isteği.");
        String range = header(request.getRequestHeaders(), "Range");
        try {
            for (int attempt = 0; attempt < 2; attempt++) {
                Resolved resolved = resolve(target);
                HttpURLConnection connection = open(resolved, range, "instagram".equals(target.source));
                int status = connection.getResponseCode();
                if ((status == 403 || status == 410) && attempt == 0) {
                    // The signed address expired early; resolve once more.
                    connection.disconnect();
                    RESOLVED.remove(target.key());
                    continue;
                }
                if (status != 200 && status != 206) {
                    connection.disconnect();
                    return error(502, "Ses kaynağı yanıt vermedi (" + status + ").");
                }
                Map<String, String> headers = new HashMap<>();
                headers.put("Accept-Ranges", "bytes");
                headers.put("Cache-Control", "no-store");
                copyHeader(connection, headers, "Content-Length");
                copyHeader(connection, headers, "Content-Range");
                String upstreamType = connection.getContentType();
                String mimeType = upstreamType != null
                        && (upstreamType.startsWith("audio/") || upstreamType.startsWith("video/"))
                        ? upstreamType.split(";")[0].trim()
                        : resolved.mimeType;
                return new WebResourceResponse(
                        mimeType,
                        null,
                        status,
                        status == 206 ? "Partial Content" : "OK",
                        headers,
                        new DisconnectingStream(connection));
            }
            return error(502, "Ses kaynağı erişimi reddetti.");
        } catch (Exception error) {
            return error(502, "Akış başlatılamadı: " + message(error));
        }
    }

    static String message(Throwable error) {
        if (error == null) return "bilinmeyen hata";
        String text = error.getMessage();
        return text == null || text.isBlank() ? error.getClass().getSimpleName() : text;
    }

    private static HttpURLConnection open(Resolved resolved, String range, boolean instagram) throws IOException {
        URL address = new URL(resolved.url);
        // Redirects are followed by hand: the cleartext/Instagram allowlist
        // rule has to be checked on every hop, which an automatic follow skips.
        for (int hop = 0; hop <= 4; hop++) {
            if (instagram) {
                if (!TurkifyInstagram.isAllowedMediaUrl(address.toString())) {
                    throw new IOException("Güvenli olmayan medya adresi.");
                }
            } else if (!"https".equals(address.getProtocol())
                    && !TurkifyTransfer.isTrustworthyCleartextHost(address.getHost())) {
                // Same cleartext rule as the transfer: plain http only inside
                // the home network or Tailscale, never to a public address.
                throw new IOException("Ses adresi şifreli değil.");
            }
            HttpURLConnection connection = (HttpURLConnection) address.openConnection();
            connection.setConnectTimeout(15_000);
            connection.setReadTimeout(30_000);
            connection.setInstanceFollowRedirects(false);
            for (Map.Entry<String, String> entry : resolved.headers.entrySet()) {
                if (entry.getKey().equalsIgnoreCase("Accept-Encoding")) continue;
                connection.setRequestProperty(entry.getKey(), entry.getValue());
            }
            // Compressed bodies would break Content-Length/Range for the media element.
            connection.setRequestProperty("Accept-Encoding", "identity");
            if (range != null && !range.isBlank()) connection.setRequestProperty("Range", range);
            int status = connection.getResponseCode();
            if (status >= 300 && status < 400) {
                String location = connection.getHeaderField("Location");
                connection.disconnect();
                if (location == null || location.isBlank()) {
                    throw new IOException("Ses adresi yönlendirmesi okunamadı.");
                }
                address = new URL(address, location);
                continue;
            }
            return connection;
        }
        throw new IOException("Ses adresi çok fazla yönlendirdi.");
    }

    private static void copyHeader(HttpURLConnection connection, Map<String, String> headers, String name) {
        String value = connection.getHeaderField(name);
        if (value != null && !value.isBlank()) headers.put(name, value);
    }

    private static String header(Map<String, String> headers, String name) {
        if (headers == null) return null;
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (entry.getKey() != null && entry.getKey().equalsIgnoreCase(name)) return entry.getValue();
        }
        return null;
    }

    private static WebResourceResponse error(int status, String message) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
                "text/plain",
                "utf-8",
                status,
                "Error",
                headers,
                new ByteArrayInputStream(message.getBytes(StandardCharsets.UTF_8)));
    }

    private static String trim(String value) {
        return value == null ? "" : value.trim();
    }

    private static final class DisconnectingStream extends FilterInputStream {
        private final HttpURLConnection connection;

        DisconnectingStream(HttpURLConnection connection) throws IOException {
            super(connection.getInputStream());
            this.connection = connection;
        }

        @Override
        public void close() throws IOException {
            try {
                super.close();
            } finally {
                connection.disconnect();
            }
        }
    }
}
