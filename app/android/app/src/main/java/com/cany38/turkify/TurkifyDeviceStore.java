package com.cany38.turkify;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * The known Turkify devices, persisted app-privately as the same
 * {@code .turkify-devices.json} the desktop keeps.
 *
 * Mirrors {@code src/lib/devices.ts} so the settings UI works unchanged:
 * one entry per origin, at most twelve, tokens validated and never sent back
 * to the page (the API reports {@code hasToken} instead). When a save arrives
 * without a token for a URL the store already knows, the stored token is
 * kept - a remove or re-order must not silently forget how to reach a device.
 */
final class TurkifyDeviceStore {
    static final int MAX_DEVICES = 12;
    private static final int MAX_NAME_LENGTH = 40;
    private static final int MAX_URL_LENGTH = 255;
    private static final Pattern TOKEN_PATTERN = Pattern.compile("[A-Za-z0-9_-]{16,256}");
    private static final Pattern ID_PATTERN = Pattern.compile("[A-Za-z0-9_-]{1,64}");
    private static final String STORE_FILE = ".turkify-devices.json";

    /** A known device. Immutable once sanitized; {@code token} may be null. */
    static final class Device {
        final String id;
        final String name;
        final String url;
        final String token;

        Device(String id, String name, String url, String token) {
            this.id = id;
            this.name = name;
            this.url = url;
            this.token = token;
        }

        boolean hasToken() {
            return token != null;
        }
    }

    private final File storeFile;

    TurkifyDeviceStore(Context context) {
        storeFile = new File(context.getFilesDir(), STORE_FILE);
    }

    /** Removes the pairing/token file; the app starts as an unpaired device. */
    synchronized void clear() throws IOException {
        if (storeFile.exists() && !storeFile.delete()) {
            throw new IOException("Cihaz kayit dosyasi silinemedi.");
        }
    }

    synchronized List<Device> read() {
        JSONObject parsed = readFile();
        return sanitizeList(parsed.optJSONArray("devices"));
    }

    synchronized List<Device> readForWrite() throws IOException {
        return sanitizeList(readForWriteFile().optJSONArray("devices"));
    }

    synchronized String readMainUrl() {
        String mainUrl = normalizeDeviceUrl(readFile().optString("mainUrl", ""));
        for (Device device : read()) {
            if (device.url.equals(mainUrl)) return mainUrl;
        }
        return "";
    }

    /**
     * Replaces the list from a PUT body. Input is untrusted and sanitized the
     * same way the desktop does it; tokens survive for URLs that keep their
     * entry, so a browser that never saw them cannot strip them.
     */
    synchronized List<Device> write(String requestBody) throws JSONException, IOException {
        JSONObject body;
        try {
            body = new JSONObject(requestBody == null || requestBody.isBlank() ? "{}" : requestBody);
        } catch (JSONException error) {
            body = new JSONObject();
        }

        List<Device> incoming = sanitizeList(body.optJSONArray("devices"));
        java.util.Map<String, String> existingTokens = new java.util.HashMap<>();
        for (Device device : readForWrite()) {
            if (device.hasToken()) existingTokens.put(device.url, device.token);
        }

        JSONArray array = new JSONArray();
        for (Device device : incoming) {
            JSONObject entry = new JSONObject();
            entry.put("id", device.id);
            entry.put("name", device.name);
            entry.put("url", device.url);
            // A fresh token wins; otherwise hold on to the one already here.
            String token = device.hasToken() ? device.token : existingTokens.get(device.url);
            if (token != null) entry.put("token", token);
            array.put(entry);
        }

        String mainUrl = normalizeDeviceUrl(body.optString("mainUrl", ""));
        boolean mainInList = false;
        for (Device device : incoming) {
            if (device.url.equals(mainUrl)) mainInList = true;
        }
        if (!mainInList) mainUrl = "";

        JSONObject payload = new JSONObject();
        payload.put("devices", array);
        payload.put("mainUrl", mainUrl);
        writeAtomically(payload);
        return incoming;
    }

    /** Rejects the whole record rather than silently dropping a device. */
    private static List<Device> sanitizeList(JSONArray input) {
        List<Device> out = new ArrayList<>();
        if (input == null) return out;
        Set<String> seen = new HashSet<>();
        for (int index = 0; index < input.length() && out.size() < MAX_DEVICES; index++) {
            JSONObject item = input.optJSONObject(index);
            if (item == null) continue;
            String url = normalizeDeviceUrl(item.optString("url", ""));
            if (url == null || seen.contains(url)) continue;
            seen.add(url);

            String providedId = item.optString("id", "");
            String id = ID_PATTERN.matcher(providedId).matches()
                    ? providedId
                    : url.replaceAll("[^A-Za-z0-9]", "-");
            if (id.length() > 64) id = id.substring(0, 64);

            String token = item.optString("token", "").trim();
            if (!TOKEN_PATTERN.matcher(token).matches()) token = null;

            String name = sanitizeName(item.optString("name", ""), url);
            out.add(new Device(id, name, url, token));
        }
        return out;
    }

    private static String sanitizeName(String input, String url) {
        String trimmed = input.replaceAll("\\s+", " ").trim();
        if (trimmed.isEmpty()) trimmed = url.replaceFirst("^https?://", "");
        return trimmed.length() > MAX_NAME_LENGTH ? trimmed.substring(0, MAX_NAME_LENGTH) : trimmed;
    }

    /**
     * Accepts an origin (the UI normalizes before sending, but never trusts
     * the client). Anything that is not a plain http/https origin is refused,
     * so a {@code file:} or {@code javascript:} entry can never be stored.
     */
    static String normalizeDeviceUrl(String input) {
        if (input == null) return null;
        String trimmed = input.trim();
        if (trimmed.isEmpty() || trimmed.length() > MAX_URL_LENGTH) return null;
        String withScheme = trimmed.matches("(?i)^https?://.*") ? trimmed : "http://" + trimmed;
        try {
            URI uri = new URI(withScheme);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (!"http".equals(scheme) && !"https".equals(scheme)) return null;
            if (host == null || host.isBlank()) return null;
            int port = uri.getPort();
            return scheme + "://" + host.toLowerCase() + (port == -1 ? "" : ":" + port);
        } catch (Exception error) {
            return null;
        }
    }

    private JSONObject readFile() {
        if (!storeFile.isFile()) return new JSONObject();
        try {
            return new JSONObject(withoutBom(new String(Files.readAllBytes(storeFile.toPath()), StandardCharsets.UTF_8)));
        } catch (Exception error) {
            return new JSONObject();
        }
    }

    /**
     * The store for a read-modify-write pass. A file that is there but cannot
     * be read is refused rather than read as empty: the tokens are the only
     * proof of a pairing and the page never holds one, so reading the store as
     * empty and writing it back dropped the pairing of every device the user
     * had not just touched.
     */
    private JSONObject readForWriteFile() throws IOException {
        if (!storeFile.isFile()) return new JSONObject();
        String text = withoutBom(new String(Files.readAllBytes(storeFile.toPath()), StandardCharsets.UTF_8));
        if (text.trim().isEmpty()) return new JSONObject();
        try {
            return new JSONObject(text);
        } catch (JSONException error) {
            throw new IOException("Cihaz kayit dosyasi okunamadi; uzerine yazilmadi.", error);
        }
    }

    /** A file saved by an editor may start with a byte-order mark; org.json rejects it. */
    private static String withoutBom(String text) {
        return text.startsWith("\uFEFF") ? text.substring(1) : text;
    }

    private void writeAtomically(JSONObject payload) throws IOException {
        // Unique per write: two saves must not share a temporary name, or one's
        // cleanup deletes the file the other is about to move into place.
        File temporary = new File(storeFile.getParentFile(), storeFile.getName() + "." + UUID.randomUUID() + ".tmp");
        try {
            Files.write(temporary.toPath(), payload.toString().getBytes(StandardCharsets.UTF_8));
            try {
                Files.move(temporary.toPath(), storeFile.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException atomicMoveError) {
                Files.move(temporary.toPath(), storeFile.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
        } finally {
            Files.deleteIfExists(temporary.toPath());
        }
    }
}
