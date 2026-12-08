package com.cany38.turkify;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/** Closed Instagram URL parser and media-host allowlist (SSRF boundary). */
final class TurkifyInstagram {
    static final class Link {
        final String kind;
        final String shortcode;
        final String canonicalUrl;

        Link(String kind, String shortcode) {
            this.kind = kind;
            this.shortcode = shortcode;
            this.canonicalUrl = "https://www.instagram.com/" + kind + "/" + shortcode + "/";
        }
    }

    private static final int MAX_INPUT_LENGTH = 2_048;
    private static final int MAX_COVER_BYTES = 5 * 1024 * 1024;
    private static final Pattern SHORTCODE = Pattern.compile("[A-Za-z0-9_-]{5,64}");
    private static final Pattern IPV4 = Pattern.compile("(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})");
    private static final Set<String> PAGE_HOSTS = Set.of(
            "instagram.com", "www.instagram.com", "m.instagram.com", "instagr.am", "www.instagr.am");
    private static final String[] MEDIA_HOST_SUFFIXES = {
            "cdninstagram.com", "fbcdn.net", "instagram.com", "facebook.com", "fb.com"
    };

    private TurkifyInstagram() {}

    /** Accepts the public page forms the web parser accepts, or returns null. */
    static Link parse(String value) {
        if (value == null) return null;
        String raw = value.trim();
        if (raw.isEmpty() || raw.length() > MAX_INPUT_LENGTH) return null;
        String candidate = raw.matches("(?i)^https?://.*") ? raw : "https://" + raw;
        URI uri;
        try {
            uri = new URI(candidate);
        } catch (URISyntaxException error) {
            return null;
        }
        String scheme = uri.getScheme();
        if (scheme == null || (!scheme.equalsIgnoreCase("https") && !scheme.equalsIgnoreCase("http"))) {
            return null;
        }
        if (uri.getUserInfo() != null) return null;
        int port = uri.getPort();
        if (port != -1 && port != 80 && port != 443) return null;
        String host = uri.getHost();
        if (host == null || !PAGE_HOSTS.contains(host.toLowerCase(Locale.ROOT))) return null;

        String[] parts = pathParts(uri.getRawPath());
        if (parts.length == 0) return null;
        if (host.equalsIgnoreCase("instagr.am") || host.equalsIgnoreCase("www.instagr.am")) {
            if (parts.length < 2 || !parts[0].equals("p")) return null;
            return link("p", parts[1]);
        }
        String first = parts[0];
        if ((first.equals("reel") || first.equals("reels")) && parts.length >= 2) {
            return link("reel", parts[1]);
        }
        if (first.equals("p") && parts.length >= 2) return link("p", parts[1]);
        if (first.equals("tv") && parts.length >= 2) return link("tv", parts[1]);
        if (first.equals("share") && parts.length >= 2) {
            String shortcode = parts[1].equals("reel") && parts.length >= 3 ? parts[2] : parts[1];
            return link("p", shortcode);
        }
        return null;
    }

    private static Link link(String kind, String shortcode) {
        return SHORTCODE.matcher(shortcode).matches() ? new Link(kind, shortcode) : null;
    }

    private static String[] pathParts(String rawPath) {
        if (rawPath == null || rawPath.isEmpty()) return new String[0];
        List<String> parts = new ArrayList<>();
        for (String part : rawPath.split("/")) {
            if (!part.isEmpty()) parts.add(part);
        }
        return parts.toArray(new String[0]);
    }

    /** HTTPS Instagram/Facebook CDN media only; private/literal hosts are refused. */
    static boolean isAllowedMediaUrl(String value) {
        if (value == null || value.isBlank()) return false;
        URI uri;
        try {
            uri = new URI(value.trim());
        } catch (URISyntaxException error) {
            return false;
        }
        if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
        if (uri.getUserInfo() != null) return false;
        int port = uri.getPort();
        if (port != -1 && port != 443) return false;
        String host = uri.getHost();
        return host != null && isAllowedMediaHost(host);
    }

    static boolean isAllowedMediaHost(String hostname) {
        if (hostname == null) return false;
        String host = hostname.trim().toLowerCase(Locale.ROOT);
        if (host.startsWith("[") && host.endsWith("]")) host = host.substring(1, host.length() - 1);
        if (isPrivateOrLocalHost(host)) return false;
        for (String suffix : MEDIA_HOST_SUFFIXES) {
            if (host.equals(suffix) || host.endsWith("." + suffix)) return true;
        }
        return false;
    }

    static boolean isPrivateOrLocalHost(String hostname) {
        if (hostname == null) return true;
        String host = hostname.trim().toLowerCase(Locale.ROOT);
        if (host.startsWith("[") && host.endsWith("]")) host = host.substring(1, host.length() - 1);
        if (host.endsWith(".")) host = host.substring(0, host.length() - 1);
        if (host.isEmpty() || host.equals("localhost") || host.endsWith(".localhost")) return true;
        if (host.indexOf(':') >= 0) {
            if (host.equals("::1") || host.equals("0:0:0:0:0:0:0:1") || host.equals("::")) return true;
            if (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")
                    || host.startsWith("ff")) return true;
            String mapped = "::ffff:";
            if (host.startsWith(mapped)) return isPrivateIpv4(host.substring(mapped.length()));
            return false;
        }
        return isPrivateIpv4(host);
    }

    private static boolean isPrivateIpv4(String host) {
        java.util.regex.Matcher matcher = IPV4.matcher(host);
        if (!matcher.matches()) return false;
        int a = Integer.parseInt(matcher.group(1));
        int b = Integer.parseInt(matcher.group(2));
        int c = Integer.parseInt(matcher.group(3));
        int d = Integer.parseInt(matcher.group(4));
        if (a > 255 || b > 255 || c > 255 || d > 255) return true;
        return a == 0 || a == 10 || a == 127
                || (a == 169 && b == 254)
                || (a == 172 && b >= 16 && b <= 31)
                || (a == 192 && b == 168)
                || (a == 100 && b >= 64 && b <= 127)
                || a >= 224;
    }

    /**
     * Fetches an allowlisted cover with manual redirects, or null. The link
     * route embeds the result as a data URI so the WebView never needs a
     * separate cross-origin image request.
     */
    static String coverDataUrl(String raw) {
        if (!isAllowedMediaUrl(raw)) return null;
        HttpURLConnection connection = null;
        try {
            URL address = new URL(raw);
            long deadline = System.currentTimeMillis() + 15_000;
            for (int hop = 0; hop <= 3; hop++) {
                if (!isAllowedMediaUrl(address.toString())) return null;
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) return null;
                int remaining = (int) Math.min(left, Integer.MAX_VALUE);
                connection = (HttpURLConnection) address.openConnection();
                connection.setConnectTimeout(Math.min(8_000, remaining));
                connection.setReadTimeout(Math.min(12_000, remaining));
                connection.setInstanceFollowRedirects(false);
                connection.setRequestProperty("Accept", "image/*");
                int status = connection.getResponseCode();
                if (status >= 300 && status < 400) {
                    String location = connection.getHeaderField("Location");
                    connection.disconnect();
                    connection = null;
                    if (location == null || location.isBlank()) return null;
                    address = new URL(address, location);
                    continue;
                }
                if (status < 200 || status >= 300) return null;
                String type = connection.getContentType();
                if (type == null || !type.toLowerCase(Locale.ROOT).startsWith("image/")) return null;
                long declared = connection.getContentLengthLong();
                if (declared > MAX_COVER_BYTES) return null;
                byte[] bytes = readAtMost(connection.getInputStream(), MAX_COVER_BYTES);
                if (bytes == null || bytes.length == 0) return null;
                String mime = type.split(";", 2)[0].trim();
                return "data:" + mime + ";base64," + Base64.getEncoder().encodeToString(bytes);
            }
        } catch (Exception ignored) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
        return null;
    }

    private static byte[] readAtMost(InputStream input, int limit) throws IOException {
        try (InputStream stream = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16 * 1024];
            int total = 0;
            int read;
            while ((read = stream.read(buffer)) != -1) {
                total += read;
                if (total > limit) return null;
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        }
    }
}