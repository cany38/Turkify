package com.cany38.turkify;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Checks Android release metadata and opens the verified GitHub release URL in the browser. */
final class TurkifyUpdater {
    static final String MANIFEST_URL = "https://github.com/cany38/Turkify/releases/latest/download/android.json";
    static final String ALLOWED_URL_PREFIX = "https://github.com/cany38/Turkify/";
    private static final long MAX_APK_BYTES = 512L * 1024L * 1024L;

    private TurkifyUpdater() {}

    static final class Manifest {
        final long versionCode;
        final String versionName;
        final String url;
        final String sha256;
        final long size;
        final String notes;

        Manifest(long versionCode, String versionName, String url, String sha256, long size, String notes) {
            this.versionCode = versionCode;
            this.versionName = versionName;
            this.url = url;
            this.sha256 = sha256;
            this.size = size;
            this.notes = notes;
        }

        JSONObject toJson() throws Exception {
            return new JSONObject()
                    .put("versionCode", versionCode).put("versionName", versionName)
                    .put("url", url).put("sha256", sha256).put("size", size).put("notes", notes);
        }
    }

    static Manifest parseManifest(String body) throws Exception {
        JSONObject json = new JSONObject(body);
        long versionCode = json.getLong("versionCode");
        String versionName = json.getString("versionName").trim();
        String url = json.getString("url").trim();
        String sha256 = json.getString("sha256").trim().toLowerCase(java.util.Locale.ROOT);
        long size = json.getLong("size");
        String notes = json.optString("notes", "");
        if (versionCode <= 0 || versionName.isEmpty()) throw new IOException("Geçersiz sürüm bilgisi.");
        if (!url.startsWith("https://")) throw new IOException("Güncelleme adresi HTTPS olmalı.");
        if (!sha256.matches("[0-9a-f]{64}")) throw new IOException("Geçersiz SHA-256.");
        if (size <= 0 || size > MAX_APK_BYTES) throw new IOException("Geçersiz APK boyutu.");
        return new Manifest(versionCode, versionName, url, sha256, size, notes);
    }

    static boolean isNewer(Manifest manifest, long currentVersionCode) {
        return manifest.versionCode > currentVersionCode;
    }

    static void validateReleaseOpen(Manifest manifest, long currentCode) throws IOException {
        if (!isNewer(manifest, currentCode)) {
            throw new IOException("APK daha yeni bir sürüm değil.");
        }
        if (manifest.url == null || !manifest.url.startsWith(ALLOWED_URL_PREFIX)) {
            throw new IOException("Güncelleme adresi doğrulanamadı.");
        }
    }

    static JSONObject check(Context context) throws Exception {
        Manifest manifest = parseManifest(new String(readSmall(MANIFEST_URL), StandardCharsets.UTF_8));
        PackageInfo current = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
        long currentCode = Build.VERSION.SDK_INT >= 28 ? current.getLongVersionCode() : current.versionCode;
        JSONObject result = new JSONObject()
                .put("current", current.versionName)
                .put("currentVersionCode", currentCode)
                .put("available", isNewer(manifest, currentCode))
                .put("supported", true);
        if (isNewer(manifest, currentCode)) {
            result.put("version", manifest.versionName);
            result.put("versionCode", manifest.versionCode);
            result.put("notes", manifest.notes);
            result.put("url", manifest.url);
            result.put("sha256", manifest.sha256);
            result.put("size", manifest.size);
        }
        return result;
    }

    /** Fetches current metadata and opens the verified GitHub download URL in the system browser. */
    static JSONObject installLatest(Context context) throws Exception {
        Manifest manifest = parseManifest(new String(readSmall(MANIFEST_URL), StandardCharsets.UTF_8));
        return openReleaseInBrowser(context, manifest);
    }

    static JSONObject openReleaseInBrowser(Context context, Manifest manifest) throws Exception {
        PackageInfo current = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
        long currentCode = Build.VERSION.SDK_INT >= 28 ? current.getLongVersionCode() : current.versionCode;
        validateReleaseOpen(manifest, currentCode);
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(manifest.url))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(intent);
        return new JSONObject()
                .put("ok", true)
                .put("needsPermission", false)
                .put("openedBrowser", true);
    }

    private static byte[] readSmall(String url) throws Exception {
        HttpURLConnection connection = null;
        try {
            connection = openHttps(url);
            try (InputStream input = connection.getInputStream(); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[4096];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (output.size() + count > 64 * 1024) throw new IOException("Manifest çok büyük.");
                    output.write(buffer, 0, count);
                }
                return output.toByteArray();
            }
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static HttpURLConnection openHttps(String address) throws Exception {
        URL current = new URL(address);
        for (int hop = 0; hop <= 5; hop++) {
            if (!"https".equals(current.getProtocol())) throw new IOException("Yalnız HTTPS indirmeye izin verilir.");
            HttpURLConnection connection = (HttpURLConnection) current.openConnection();
            connection.setConnectTimeout(10_000);
            connection.setReadTimeout(30_000);
            connection.setInstanceFollowRedirects(false);
            int status = connection.getResponseCode();
            if (status >= 300 && status < 400) {
                String location = connection.getHeaderField("Location");
                connection.disconnect();
                if (location == null || location.isBlank()) throw new IOException("Geçersiz yönlendirme.");
                current = new URL(current, location);
                continue;
            }
            if (status < 200 || status >= 300) {
                connection.disconnect();
                throw new IOException("İndirme HTTP " + status + " ile başarısız.");
            }
            return connection;
        }
        throw new IOException("Çok fazla yönlendirme.");
    }
}
