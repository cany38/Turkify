package com.cany38.turkify;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

public final class BridgeRequestValidator {
    // The phone's own downloader writes tidy lowercase names; this gate
    // stays for that path. Video podcasts land here too (muxed mp4/webm).
    private static final Pattern AUDIO_FILE_NAME = Pattern.compile(
            "[a-z0-9][a-z0-9._-]{0,126}\\.(m4a|opus|mp3|ogg|oga|webm|wav|flac|aac|mp4|m4v|mkv|mov|3gp)");

    private static final Set<String> AUDIO_EXTENSIONS = new HashSet<>(Arrays.asList(
            ".m4a", ".opus", ".mp3", ".ogg", ".oga", ".webm", ".wav", ".flac", ".aac",
            ".mp4", ".m4v", ".mkv", ".mov", ".3gp"));

    private BridgeRequestValidator() {}

    /** Lowercased extension (with dot) the transfer treats as audio. */
    public static boolean isAudioExtension(String ext) {
        return ext != null && AUDIO_EXTENSIONS.contains(ext.toLowerCase(Locale.ROOT));
    }

    public static String routeFor(String value) {
        if (value == null || value.isBlank() || !value.startsWith("/api/")) {
            return null;
        }

        try {
            URI uri = new URI(value);
            if (uri.isAbsolute() || uri.getHost() != null || uri.getFragment() != null) {
                return null;
            }

            String path = uri.getPath();
            if (path == null || !path.startsWith("/api/") || containsTraversal(path)) {
                return null;
            }
            return path;
        } catch (URISyntaxException error) {
            return null;
        }
    }

    public static String safeAudioFileName(String value) {
        if (value == null || value.contains("..") || value.contains("/") || value.contains("\\")) {
            return null;
        }

        String normalized = value.toLowerCase(Locale.ROOT);
        return AUDIO_FILE_NAME.matcher(normalized).matches() ? normalized : null;
    }

    /**
     * Names that arrive from a paired device keep whatever the desktop's
     * downloader wrote: "ACIDO 2 - Super Slowed - UdieNnx, Scythermane.webm"
     * is a perfectly good track name. The gate here is traversal and dotfiles,
     * exactly the rules the desktop's transfer applies - not prettiness.
     */
    public static String safePulledAudioFileName(String value) {
        if (value == null) return null;
        String trimmed = value.trim();
        if (trimmed.isEmpty() || trimmed.length() > 255) return null;
        if (trimmed.startsWith(".") || trimmed.contains("/")
                || trimmed.contains("\\") || trimmed.contains("\0")) {
            return null;
        }
        int dot = trimmed.lastIndexOf('.');
        if (dot <= 0) return null;
        String ext = trimmed.substring(dot).toLowerCase(Locale.ROOT);
        return AUDIO_EXTENSIONS.contains(ext) ? trimmed : null;
    }

    /**
     * Whether a bridge request asks for the bundle another device gave this
     * one, rather than the one this device offers.
     *
     * Parsed rather than matched as a substring: "?notpulled=1" contains
     * "pulled=1", and handing this phone's own staged snapshot back to its own
     * page is precisely the bug this flag exists to avoid.
     */
    public static boolean wantsPulledBundle(String value) {
        if (value == null) return false;
        int mark = value.indexOf('?');
        if (mark < 0) return false;
        String query = value.substring(mark + 1);
        int hash = query.indexOf('#');
        if (hash >= 0) query = query.substring(0, hash);
        for (String pair : query.split("&")) {
            int equals = pair.indexOf('=');
            if (equals <= 0) continue;
            if (pair.substring(0, equals).equals("pulled") && pair.substring(equals + 1).equals("1")) {
                return true;
            }
        }
        return false;
    }

    private static boolean containsTraversal(String path) {
        for (String segment : path.split("/")) {
            if (segment.equals(".") || segment.equals("..")) {
                return true;
            }
        }
        return false;
    }
}
