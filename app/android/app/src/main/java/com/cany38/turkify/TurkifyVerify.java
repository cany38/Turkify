package com.cany38.turkify;

import android.util.Base64;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

/**
 * API key verification for the phone's own settings panels.
 *
 * The desktop verifies keys server side and streams the steps as NDJSON; the
 * panels were built around that contract, so this class answers the very same
 * shape natively: one POST in, newline-delimited {@code {"step","status"}}
 * events out. Same URLs, same probe calls, same Turkish messages - only the
 * runtime differs.
 *
 * No pairing token is attached anywhere here: these calls go straight to
 * Spotify/Google over https, never to a paired device.
 */
final class TurkifyVerify {
    private static final String SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token";
    private static final String SPOTIFY_SEARCH_URL = "https://api.spotify.com/v1/search";
    private static final String YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";
    /** Fixed, ever-present video id to keep the quota cheap (same probe as desktop). */
    private static final String PROBE_VIDEO_ID = "dQw4w9WgXcQ";

    private static final int CONNECT_TIMEOUT_MS = 12_000;
    private static final int READ_TIMEOUT_MS = 20_000;

    private TurkifyVerify() {}

    /** Spotify client id + secret check: token, then a 1-result search. */
    static String verifySpotify(String requestBody) {
        String clientId = "";
        String clientSecret = "";
        try {
            JSONObject body = new JSONObject(requestBody == null ? "{}" : requestBody);
            clientId = body.optString("clientId", "").trim();
            clientSecret = body.optString("clientSecret", "").trim();
        } catch (JSONException ignored) {
            // Empty check below trips on a broken body.
        }

        StringBuilder out = new StringBuilder();
        if (clientId.isEmpty() || clientSecret.isEmpty()) {
            return event(out, "token", "fail", "Client ID ve Client Secret bo\u015f olamaz.");
        }

        event(out, "token", "running", null);
        String token = "";
        String tokenError = "";
        try {
            String basic = Base64.encodeToString(
                    (clientId + ":" + clientSecret).getBytes(StandardCharsets.UTF_8),
                    Base64.NO_WRAP);
            HttpResult res = request(
                    "POST",
                    SPOTIFY_TOKEN_URL,
                    new String[][]{
                            {"Authorization", "Basic " + basic},
                            {"Content-Type", "application/x-www-form-urlencoded"},
                    },
                    "grant_type=client_credentials");
            if (res.status >= 200 && res.status < 300) {
                token = new JSONObject(res.body).optString("access_token", "");
                if (token.isEmpty()) tokenError = "Spotify yan\u0131t\u0131nda access_token yok.";
            } else {
                tokenError = describeTokenError(res.status, res.body);
            }
        } catch (Exception error) {
            tokenError = error.getMessage() == null ? "Spotify'a ba\u011flan\u0131lamad\u0131." : error.getMessage();
        }
        if (token.isEmpty()) {
            return event(out, "token", "fail", tokenError);
        }
        event(out, "token", "ok", null);

        event(out, "search", "running", null);
        try {
            String url = SPOTIFY_SEARCH_URL + "?q=test&type=track&limit=1";
            HttpResult res = request(
                    "GET",
                    url,
                    new String[][]{{"Authorization", "Bearer " + token}},
                    null);
            if (res.status >= 200 && res.status < 300) {
                event(out, "search", "ok", null);
            } else {
                event(out, "search", "fail",
                        ("Arama iste\u011fi reddedildi (" + res.status + "). " + res.body).trim());
            }
        } catch (Exception error) {
            event(out, "search", "fail",
                    error.getMessage() == null ? "Arama denemesi ba\u015far\u0131s\u0131z." : error.getMessage());
        }
        return out.toString();
    }

    /** YouTube API key check: a single 1-unit videos.list call. */
    static String verifyYoutube(String requestBody) {
        String apiKey = "";
        try {
            apiKey = new JSONObject(requestBody == null ? "{}" : requestBody)
                    .optString("apiKey", "").trim();
        } catch (JSONException ignored) {
            // Empty check below trips on a broken body.
        }

        StringBuilder out = new StringBuilder();
        if (apiKey.isEmpty()) {
            return event(out, "key", "fail", "API anahtar\u0131 bo\u015f olamaz.");
        }

        event(out, "key", "running", null);
        try {
            String url = YOUTUBE_VIDEOS_URL + "?part=id&id=" + PROBE_VIDEO_ID
                    + "&key=" + URLEncoder.encode(apiKey, StandardCharsets.UTF_8);
            HttpResult res = request("GET", url, new String[0][0], null);
            if (res.status >= 200 && res.status < 300) {
                event(out, "key", "ok", null);
            } else {
                event(out, "key", "fail", describeKeyError(res.status, res.body));
            }
        } catch (Exception error) {
            event(out, "key", "fail",
                    error.getMessage() == null ? "YouTube'a ba\u011flan\u0131lamad\u0131." : error.getMessage());
        }
        return out.toString();
    }

    private static String describeTokenError(int status, String body) {
        if (status == 400 || status == 401) {
            return "Spotify bu Client ID / Secret ikilisini kabul etmedi. De\u011ferleri Settings sayfas\u0131ndan yeniden kopyalay\u0131n.";
        }
        if (status == 429) {
            return "Spotify \u00e7ok fazla istek ald\u0131 (429). Biraz bekleyip tekrar deneyin.";
        }
        String clipped = body == null ? "" : body.substring(0, Math.min(body.length(), 200));
        return ("Spotify token hatas\u0131 (" + status + "). " + clipped).trim();
    }

    private static String describeKeyError(int status, String body) {
        String reason = "";
        String apiMessage = "";
        try {
            JSONObject error = new JSONObject(body == null ? "{}" : body).optJSONObject("error");
            if (error != null) {
                apiMessage = error.optString("message", "");
                if (error.optJSONArray("errors") != null && error.optJSONArray("errors").length() > 0) {
                    reason = error.optJSONArray("errors").optJSONObject(0).optString("reason", "");
                }
            }
        } catch (JSONException ignored) {
            // Non-JSON body falls to the generic message below.
        }
        if ("accessNotConfigured".equals(reason) || apiMessage.contains("has not been used in project")) {
            return "Anahtar ge\u00e7erli ama bu projede YouTube Data API v3 a\u00e7\u0131k de\u011fil. Google Cloud \u2192 APIs & Services \u2192 Library \u2192 YouTube Data API v3 \u2192 Enable ad\u0131m\u0131n\u0131 yap\u0131n.";
        }
        if ("quotaExceeded".equals(reason) || "dailyLimitExceeded".equals(reason)) {
            return "Bu anahtar\u0131n g\u00fcnl\u00fck kotas\u0131 dolmu\u015f. Kota Pasifik saatiyle gece yar\u0131s\u0131 s\u0131f\u0131rlan\u0131r.";
        }
        if ("ipRefererBlocked".equals(reason) || "forbidden".equals(reason)) {
            return "Anahtara k\u0131s\u0131tlama konmu\u015f ve bu sunucudan \u00e7a\u011fr\u0131y\u0131 kabul etmiyor. Google Cloud'da anahtar\u0131n Application restrictions ayar\u0131n\u0131 None yap\u0131n.";
        }
        if ("keyInvalid".equals(reason) || status == 400) {
            return "Anahtar ge\u00e7ersiz. Google Cloud \u2192 Credentials sayfas\u0131ndan yeniden kopyalay\u0131n.";
        }
        String clipped = apiMessage.substring(0, Math.min(apiMessage.length(), 200));
        return ("YouTube anahtar\u0131 reddedildi (" + status + "). " + clipped).trim();
    }

    private static String event(StringBuilder out, String step, String status, String message) {
        try {
            JSONObject event = new JSONObject().put("step", step).put("status", status);
            if (message != null) event.put("message", message);
            out.append(event).append('\n');
        } catch (JSONException impossible) {
            // String keys never fail.
        }
        return out.toString();
    }

    private static final class HttpResult {
        final int status;
        final String body;

        HttpResult(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private static HttpResult request(String method, String url, String[][] headers, String body) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
        connection.setReadTimeout(READ_TIMEOUT_MS);
        connection.setInstanceFollowRedirects(true);
        connection.setRequestProperty("Accept", "application/json");
        for (String[] header : headers) {
            connection.setRequestProperty(header[0], header[1]);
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
}
