package com.cany38.turkify;

import android.graphics.BitmapFactory;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Cover art for songs that are not downloaded. They only have an https cover
 * address, and the media notification needs a file, so the image is fetched
 * once into the app cache and served from there afterwards.
 */
final class TurkifyRemoteArt {
    private static final long MAX_BYTES = 5L * 1024 * 1024;
    private static final int KEEP_FILES = 40;
    private static final long RETRY_AFTER_MS = 5L * 60 * 1000;
    private static final ExecutorService LOADER = Executors.newSingleThreadExecutor();
    private static final Set<String> LOADING = ConcurrentHashMap.newKeySet();
    private static final Map<String, Long> FAILED = new ConcurrentHashMap<>();

    private TurkifyRemoteArt() {}

    static boolean isRemoteCover(String url) {
        return url != null && url.length() <= 2048 && url.startsWith("https://");
    }

    /**
     * The cached file for this cover, or null while it is still on its way
     * (onReady runs once it lands) or when it cannot be had.
     */
    static String pathFor(File dir, String url, Runnable onReady) {
        if (!isRemoteCover(url)) return null;
        File file = new File(dir, name(url));
        if (file.isFile() && file.length() > 0) {
            file.setLastModified(System.currentTimeMillis());
            return file.getAbsolutePath();
        }
        Long failedAt = FAILED.get(url);
        if (failedAt != null && System.currentTimeMillis() - failedAt < RETRY_AFTER_MS) return null;
        if (LOADING.add(url)) {
            LOADER.execute(() -> {
                boolean ok = false;
                try {
                    ok = download(dir, url, file);
                } finally {
                    LOADING.remove(url);
                }
                if (ok) {
                    FAILED.remove(url);
                    prune(dir);
                    onReady.run();
                } else {
                    FAILED.put(url, System.currentTimeMillis());
                }
            });
        }
        return null;
    }

    private static boolean download(File dir, String url, File target) {
        if (!dir.isDirectory() && !dir.mkdirs()) return false;
        File partial = new File(dir, target.getName() + ".part");
        HttpURLConnection connection = null;
        try {
            URL address = new URL(url);
            // Same cleartext rule as the transfer: plain http only inside the
            // home network or Tailscale, never to a public address.
            if (!"https".equals(address.getProtocol())
                    && !TurkifyTransfer.isTrustworthyCleartextHost(address.getHost())) {
                return false;
            }
            connection = (HttpURLConnection) address.openConnection();
            connection.setConnectTimeout(8_000);
            connection.setReadTimeout(10_000);
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300 || connection.getContentLengthLong() > MAX_BYTES) return false;
            long total = 0;
            try (InputStream in = connection.getInputStream(); FileOutputStream out = new FileOutputStream(partial)) {
                byte[] buffer = new byte[16 * 1024];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    total += read;
                    if (total > MAX_BYTES) return false;
                    out.write(buffer, 0, read);
                }
            }
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(partial.getAbsolutePath(), bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return false;
            return partial.renameTo(target);
        } catch (Exception ignored) {
            return false;
        } finally {
            if (connection != null) connection.disconnect();
            if (partial.exists()) partial.delete();
        }
    }

    private static void prune(File dir) {
        File[] files = dir.listFiles((parent, name) -> name.endsWith(".img"));
        if (files == null || files.length <= KEEP_FILES) return;
        Arrays.sort(files, Comparator.comparingLong(File::lastModified).reversed());
        for (int index = KEEP_FILES; index < files.length; index++) files[index].delete();
    }

    static String name(String url) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(url.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (int index = 0; index < 16; index++) hex.append(String.format("%02x", digest[index]));
            return hex + ".img";
        } catch (Exception error) {
            return Integer.toHexString(url.hashCode()) + ".img";
        }
    }
}
