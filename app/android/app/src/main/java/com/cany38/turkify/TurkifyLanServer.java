package com.cany38.turkify;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Lets this phone be the source of a transfer instead of only the receiver.
 *
 * Until now only a computer could give: the desktop runs Next.js on a real
 * port, so {@link TurkifyTransfer} could dial it. The phone had no listening
 * socket at all - every {@code /api/*} call it answers goes through the
 * Capacitor bridge, which lives inside its own WebView and is invisible to
 * the network. Two phones therefore had nothing to talk to.
 *
 * This is that missing half: a small HTTP server over the phone's own
 * {@code Musics} folder, serving exactly the four endpoints the puller reads,
 * in exactly the shapes the desktop serves them. Nothing on the receiving
 * side changes - the other phone adds this one as a device and pulls with the
 * code it already has.
 *
 * What is deliberately NOT here:
 *
 *  - No write endpoint. A paired phone may read this library; it may never
 *    change it. Every route is GET, and an unknown path is 404 rather than
 *    falling through to the bridge's much larger handler set.
 *  - No host rights. The desktop separates "the person at the keyboard" from
 *    "a paired phone"; this server only ever has the paired-phone half, so
 *    there is nothing here to escalate into.
 *  - No connections from outside a trusted network. A peer is accepted only
 *    when its address is loopback, RFC1918 or Tailscale's 100.64.0.0/10 - the
 *    same rule {@link TurkifyTransfer} enforces outbound. On a cafe Wi-Fi the
 *    socket is open but every foreign peer is dropped before a header is read.
 *  - No pairing without the token. It is generated once per install, kept in
 *    private preferences and shown only on this phone's own settings screen.
 *    {@code /api/server} answers unauthenticated because the puller probes it
 *    for reachability and it discloses nothing.
 */
final class TurkifyLanServer {
    /** 3400 is the desktop's; the phone takes the next one so both can run on one LAN. */
    static final int PREFERRED_PORT = 3401;
    private static final int PORT_ATTEMPTS = 8;
    private static final int BACKLOG = 16;
    private static final int SOCKET_TIMEOUT_MS = 20_000;
    private static final int WORKER_THREADS = 4;
    private static final int WORKER_QUEUE = 16;
    /**
     * Ceiling for one whole request. setSoTimeout only covers reads; a peer
     * that stops reading mid-copy blocks the write, and nothing else would
     * ever free the worker. The socket is closed under it once this elapses.
     */
    private static final long REQUEST_BUDGET_MS = 10L * 60L * 1000L;
    /**
     * How long a file copy may sit without moving a byte once it is past the
     * request budget. A video at Wi-Fi speed outlasts ten minutes (671 MB at
     * ~1 MB/s), so a copy that keeps moving keeps its worker.
     */
    private static final long STALL_BUDGET_MS = 2L * 60L * 1000L;
    private static final int MAX_REQUEST_LINE = 8 * 1024;
    private static final int MAX_HEADERS = 48;
    /** Audio cap; a video gets the size its download got, as on the desktop gateway. */
    private static final long MAX_SERVED_BYTES = 200L * 1024 * 1024;
    private static final long MAX_SERVED_VIDEO_BYTES = 4096L * 1024 * 1024;

    private static final String PREFS = "turkify-lan-server";
    private static final String KEY_TOKEN = "token";

    private TurkifyLanServer() {}

    private static ServerSocket listener;
    private static ExecutorService workers;
    private static ScheduledExecutorService watchdog;
    private static Thread acceptor;
    private static TurkifyStorage served;
    private static volatile String token;
    private static volatile long startedAt;
    private static volatile int port;

    static synchronized boolean isRunning() {
        return listener != null && !listener.isClosed();
    }

    /**
     * Opens the socket. Throws when no port in the range is free, so the
     * settings screen can say why instead of showing a switch that silently
     * did nothing.
     */
    static synchronized void start(Context context, TurkifyStorage storage) throws IOException {
        if (isRunning()) return;
        token = ensureToken(context);
        served = storage;

        IOException last = null;
        for (int offset = 0; offset < PORT_ATTEMPTS; offset++) {
            int candidate = PREFERRED_PORT + offset;
            ServerSocket socket = null;
            try {
                socket = new ServerSocket();
                socket.setReuseAddress(true);
                socket.bind(new InetSocketAddress((InetAddress) null, candidate), BACKLOG);
                listener = socket;
                port = candidate;
                last = null;
                break;
            } catch (IOException error) {
                last = error;
                // A bind that failed still left a socket behind; without this
                // each attempt leaks a file descriptor.
                if (socket != null) {
                    try {
                        socket.close();
                    } catch (IOException ignored) {
                        // Discarding it anyway.
                    }
                }
            }
        }
        if (listener == null) {
            throw last == null ? new IOException("Port acilamadi.") : last;
        }

        startedAt = System.currentTimeMillis();
        // A bounded queue with an abort policy: an unbounded one would let a
        // peer pile up open sockets faster than the four workers drain them.
        workers = new ThreadPoolExecutor(WORKER_THREADS, WORKER_THREADS, 0L, TimeUnit.MILLISECONDS,
                new ArrayBlockingQueue<>(WORKER_QUEUE), runnable -> {
            Thread thread = new Thread(runnable, "turkify-lan-worker");
            thread.setDaemon(true);
            thread.setUncaughtExceptionHandler((t, e) ->
                    android.util.Log.w("TurkifyLanServer", "Uncaught exception in " + t.getName() + ": " + e.getMessage()));
            return thread;
        }, new ThreadPoolExecutor.AbortPolicy());
        watchdog = Executors.newSingleThreadScheduledExecutor(runnable -> {
            Thread thread = new Thread(runnable, "turkify-lan-watchdog");
            thread.setDaemon(true);
            return thread;
        });
        ServerSocket bound = listener;
        acceptor = new Thread(() -> {
            try {
                accept(bound);
            } catch (Throwable t) {
                android.util.Log.w("TurkifyLanServer", "Lan server accept loop stopped: " + t.getMessage());
            }
        }, "turkify-lan-server");
        acceptor.setDaemon(true);
        acceptor.setUncaughtExceptionHandler((t, e) ->
                android.util.Log.w("TurkifyLanServer", "Uncaught exception in " + t.getName() + ": " + e.getMessage()));
        acceptor.start();
    }

    static synchronized void stop() {
        ServerSocket socket = listener;
        listener = null;
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {
                // Closing is best effort; the acceptor loop ends either way.
            }
        }
        if (workers != null) {
            workers.shutdownNow();
            workers = null;
        }
        if (watchdog != null) {
            watchdog.shutdownNow();
            watchdog = null;
        }
        acceptor = null;
        served = null;
        startedAt = 0;
        port = 0;
    }

    /** What the settings screen renders: on/off, the address, the pairing URL. */
    static synchronized JSONObject status(Context context) throws JSONException {
        boolean running = isRunning();
        String address = lanAddress();
        JSONObject out = new JSONObject();
        out.put("enabled", running);
        out.put("port", running ? port : PREFERRED_PORT);
        out.put("address", address == null ? JSONObject.NULL : address);
        out.put("uptimeSeconds", running ? Math.max(0L, (System.currentTimeMillis() - startedAt) / 1000L) : 0);
        if (running && address != null) {
            String origin = "http://" + address + ":" + port;
            out.put("url", origin);
            out.put("pairingUrl", origin + "/?token=" + ensureToken(context));
        } else {
            out.put("url", JSONObject.NULL);
            out.put("pairingUrl", JSONObject.NULL);
        }
        return out;
    }

    /**
     * This phone's address on the local network.
     *
     * Only an address the puller would accept over cleartext counts, which
     * rules out a carrier's public IPv4: a phone on mobile data has no
     * business advertising itself as a transfer source.
     */
    static String lanAddress() {
        try {
            List<NetworkInterface> interfaces = Collections.list(NetworkInterface.getNetworkInterfaces());
            String fallback = null;
            for (NetworkInterface candidate : interfaces) {
                if (!candidate.isUp() || candidate.isLoopback()) continue;
                for (InetAddress address : Collections.list(candidate.getInetAddresses())) {
                    if (address.isLoopbackAddress()) continue;
                    String host = address.getHostAddress();
                    if (host == null || host.contains(":")) continue;
                    if (!TurkifyTransfer.isTrustworthyCleartextHost(host)) continue;
                    String name = candidate.getName() == null ? "" : candidate.getName().toLowerCase(Locale.ROOT);
                    // Wi-Fi first; a hotspot's "ap0"/"swlan0" is the fallback,
                    // which is what the other phone sees when this one shares.
                    if (name.startsWith("wlan")) return host;
                    if (fallback == null) fallback = host;
                }
            }
            return fallback;
        } catch (Exception error) {
            return null;
        }
    }

    /** Generated once per install and kept private; never leaves this screen. */
    private static synchronized String ensureToken(Context context) {
        if (token != null && !token.isEmpty()) return token;
        SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String stored = prefs.getString(KEY_TOKEN, "");
        if (stored.length() >= 16) {
            token = stored;
            return token;
        }
        byte[] bytes = new byte[24];
        new SecureRandom().nextBytes(bytes);
        String fresh = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        prefs.edit().putString(KEY_TOKEN, fresh).apply();
        token = fresh;
        return fresh;
    }

    private static void accept(ServerSocket socket) {
        try {
            while (!socket.isClosed()) {
                Socket client;
                try {
                    client = socket.accept();
                } catch (IOException error) {
                    return; // Closed by stop(), or the interface went away.
                }
                ExecutorService pool = workers;
                if (pool == null) {
                    closeQuietly(client);
                    return;
                }
                try {
                    pool.execute(() -> {
                        try {
                            handle(client);
                        } catch (Throwable t) {
                            android.util.Log.w("TurkifyLanServer", "Unhandled error in lan client worker: " + t.getMessage());
                        }
                    });
                } catch (Throwable rejected) {
                    closeQuietly(client);
                }
            }
        } catch (Throwable error) {
            android.util.Log.w("TurkifyLanServer", "Lan server accept loop died: " + error.getMessage());
        }
    }

    /**
     * Closes the socket under a worker whose peer stopped reading. Every
     * request gets REQUEST_BUDGET_MS; a file copy that is still moving
     * pushes the end out by STALL_BUDGET_MS with each chunk, so only a
     * stalled one is cut.
     */
    private static final class Deadline implements Runnable {
        private final ScheduledExecutorService timer;
        private final Socket client;
        private volatile long expiresAt;
        private volatile boolean finished;

        Deadline(ScheduledExecutorService timer, Socket client) {
            this.timer = timer;
            this.client = client;
            this.expiresAt = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(REQUEST_BUDGET_MS);
        }

        void progressed() {
            long next = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(STALL_BUDGET_MS);
            if (next - expiresAt > 0) expiresAt = next;
        }

        void finish() {
            finished = true;
        }

        @Override
        public void run() {
            if (finished) return;
            long left = expiresAt - System.nanoTime();
            if (left <= 0) {
                closeQuietly(client);
                return;
            }
            try {
                timer.schedule(this, left, TimeUnit.NANOSECONDS);
            } catch (RejectedExecutionException ignored) {
                // The server is stopping; stop() closes the socket anyway.
            }
        }
    }

    private static void handle(Socket client) {
        ScheduledExecutorService timer = watchdog;
        Deadline deadline = null;
        if (timer != null) {
            try {
                Deadline armed = new Deadline(timer, client);
                timer.schedule(armed, REQUEST_BUDGET_MS, TimeUnit.MILLISECONDS);
                deadline = armed;
            } catch (RejectedExecutionException ignored) {
                // The server is stopping; stop() closes the socket anyway.
            }
        }
        try {
            InetAddress peer = client.getInetAddress();
            String host = peer == null ? null : peer.getHostAddress();
            // Dropped before a byte is read: an address outside the trusted
            // ranges never gets to try tokens against us.
            if (host == null || !TurkifyTransfer.isTrustworthyCleartextHost(host)) return;

            client.setSoTimeout(SOCKET_TIMEOUT_MS);
            client.setTcpNoDelay(true);
            InputStream input = client.getInputStream();
            OutputStream output = new BufferedOutputStream(client.getOutputStream(), 32 * 1024);

            String requestLine;
            try {
                requestLine = readLine(input);
            } catch (LineTooLong tooLong) {
                writeError(output, 431, "Istek satiri cok uzun.");
                return;
            }
            if (requestLine == null) return;
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                writeError(output, 400, "Gecersiz istek.");
                return;
            }
            String method = parts[0].toUpperCase(Locale.ROOT);
            String target = parts[1];

            Map<String, String> headers = readHeaders(input);
            if (headers == null) {
                writeError(output, 431, "Basliklar cok buyuk.");
                return;
            }
            if (!method.equals("GET") && !method.equals("HEAD")) {
                writeError(output, 405, "Yalnizca okuma istekleri kabul edilir.");
                return;
            }

            route(output, method, target, headers, deadline);
        } catch (IOException ignored) {
            // A phone that walked out of Wi-Fi mid-copy is ordinary.
        } catch (Throwable error) {
            // One bad request must never take the worker thread with it.
            android.util.Log.w("TurkifyLanServer", "Error in lan client handler: " + error.getMessage());
        } finally {
            if (deadline != null) deadline.finish();
            closeQuietly(client);
        }
    }

    private static void route(OutputStream output, String method, String target, Map<String, String> headers,
            Deadline deadline) throws IOException, JSONException {
        int mark = target.indexOf('?');
        String path = mark < 0 ? target : target.substring(0, mark);
        String query = mark < 0 ? "" : target.substring(mark + 1);
        boolean bodyWanted = method.equals("GET");

        // Reachability probe: answered without a token on purpose. It says
        // only that a Turkify phone is here, which the prober already knows.
        if (path.equals("/api/server")) {
            JSONObject payload = new JSONObject()
                    .put("running", true)
                    .put("device", "android")
                    .put("uptimeSeconds", Math.max(0L, (System.currentTimeMillis() - startedAt) / 1000L));
            writeJson(output, 200, payload.toString(), bodyWanted);
            return;
        }

        if (!authorized(headers)) {
            writeError(output, 403, "Eslesme anahtari gerekli.");
            return;
        }

        TurkifyStorage storage = served;
        if (storage == null) {
            writeError(output, 503, "Sunucu kapaniyor.");
            return;
        }

        switch (path) {
            case "/api/media/list":
                writeJson(output, 200, listedTracks(storage).toString(), bodyWanted);
                return;
            case "/api/library": {
                TurkifyStorage.LibraryAnswer answer = storage.readLibraryResponse();
                writeJson(output, answer.status, answer.body.toString(), bodyWanted);
                return;
            }
            case "/api/device-keys": {
                // What this phone offers, falling back to what it received
                // so a bundle can be passed along a chain of devices.
                JSONObject staged = storage.readStagedSettings();
                JSONObject bundle = staged != null ? staged : storage.readSharedSettings();
                JSONObject payload = new JSONObject()
                        .put("bundle", bundle == null ? JSONObject.NULL : bundle);
                writeJson(output, 200, payload.toString(), bodyWanted);
                return;
            }
            case "/api/media":
                serveFile(output, storage, queryValue(query, "f"), headers.get("range"), bodyWanted, deadline);
                return;
            default:
                writeError(output, 404, "Bu adres yok.");
        }
    }

    /**
     * The track list minus this phone's own absolute paths.
     *
     * {@code nativePath} and {@code coverNativePath} are how this phone's own
     * WebView reaches its files; to another phone they are a filesystem
     * layout it cannot use and should not learn. The receiver keys on
     * {@code fileName} and builds its own paths.
     */
    private static JSONArray listedTracks(TurkifyStorage storage) throws JSONException {
        JSONArray tracks = storage.listTracks();
        for (int index = 0; index < tracks.length(); index++) {
            JSONObject track = tracks.optJSONObject(index);
            if (track == null) continue;
            track.remove("nativePath");
            track.remove("coverNativePath");
        }
        return tracks;
    }

    /** Audio and cover bytes, with Range so the endpoint behaves like the desktop's. */
    private static void serveFile(OutputStream output, TurkifyStorage storage, String requested,
            String range, boolean bodyWanted, Deadline deadline) throws IOException {
        if (requested == null || requested.trim().isEmpty()) {
            writeError(output, 400, "Dosya adi gerekli.");
            return;
        }
        String contentType = contentTypeFor(requested);
        if (contentType == null) {
            writeError(output, 400, "Desteklenmeyen dosya turu.");
            return;
        }
        File file = storage.safeChild(requested);
        if (file == null || !file.isFile()) {
            writeError(output, 404, "Dosya bulunamadi.");
            return;
        }
        long size = file.length();
        if (size <= 0) {
            writeError(output, 404, "Dosya okunamadi.");
            return;
        }
        if (size > maxServedBytes(requested)) {
            writeError(output, 413, "Dosya cok buyuk.");
            return;
        }

        long start = 0;
        long end = size - 1;
        boolean partial = false;
        if (range != null) {
            long[] parsed = parseRange(range, size);
            if (parsed == null) {
                Map<String, String> extra = new HashMap<>();
                extra.put("Content-Range", "bytes */" + size);
                writeHead(output, 416, "text/plain; charset=utf-8", 0, extra);
                output.flush();
                return;
            }
            start = parsed[0];
            end = parsed[1];
            partial = true;
        }

        long length = end - start + 1;
        Map<String, String> extra = new HashMap<>();
        extra.put("Accept-Ranges", "bytes");
        extra.put("Cache-Control",
                contentType.startsWith("image/") ? "public, max-age=31536000, immutable" : "no-store");
        if (partial) extra.put("Content-Range", "bytes " + start + "-" + end + "/" + size);
        writeHead(output, partial ? 206 : 200, contentType, length, extra);
        if (!bodyWanted) {
            output.flush();
            return;
        }

        byte[] buffer = new byte[64 * 1024];
        try (InputStream source = new FileInputStream(file)) {
            long skipped = 0;
            while (skipped < start) {
                long step = source.skip(start - skipped);
                if (step <= 0) break;
                skipped += step;
            }
            long remaining = length;
            while (remaining > 0) {
                int wanted = (int) Math.min(buffer.length, remaining);
                int count = source.read(buffer, 0, wanted);
                if (count < 0) break;
                output.write(buffer, 0, count);
                remaining -= count;
                if (deadline != null) deadline.progressed();
            }
        }
        output.flush();
    }

    /** {@code bytes=a-b}, {@code bytes=a-} and the suffix form; null when unsatisfiable. */
    static long[] parseRange(String header, long size) {
        String value = header.trim().toLowerCase(Locale.ROOT);
        if (!value.startsWith("bytes=")) return null;
        String spec = value.substring("bytes=".length()).trim();
        int dash = spec.indexOf('-');
        if (dash < 0 || spec.indexOf(',') >= 0) return null;
        String left = spec.substring(0, dash).trim();
        String right = spec.substring(dash + 1).trim();
        try {
            long start;
            long end;
            if (left.isEmpty()) {
                if (right.isEmpty()) return null;
                long suffix = Long.parseLong(right);
                if (suffix <= 0) return null;
                start = Math.max(0, size - suffix);
                end = size - 1;
            } else {
                start = Long.parseLong(left);
                end = right.isEmpty() ? size - 1 : Long.parseLong(right);
            }
            if (start < 0 || start >= size || end < start) return null;
            return new long[] { start, Math.min(end, size - 1) };
        } catch (NumberFormatException error) {
            return null;
        }
    }

    /** Video extensions the desktop gateway lets past the audio cap, plus .webm as it does. */
    static long maxServedBytes(String fileName) {
        String lowered = fileName.toLowerCase(Locale.ROOT);
        boolean video = BridgeRequestValidator.isVideoByExtension(lowered) || lowered.endsWith(".webm");
        return video ? MAX_SERVED_VIDEO_BYTES : MAX_SERVED_BYTES;
    }

    /** The same set the desktop's {@code /api/media} serves: tracks plus their covers. */
    static String contentTypeFor(String fileName) {
        String lowered = fileName.toLowerCase(Locale.ROOT);
        int dot = lowered.lastIndexOf('.');
        if (dot <= 0) return null;
        switch (lowered.substring(dot)) {
            case ".mp3": return "audio/mpeg";
            case ".mp2": return "audio/mpeg";
            case ".m4a": return "audio/mp4";
            case ".opus": return "audio/opus";
            case ".ogg":
            case ".oga":
            case ".spx": return "audio/ogg";
            case ".webm": return "audio/webm";
            case ".wav": return "audio/wav";
            case ".flac": return "audio/flac";
            case ".aac": return "audio/aac";
            case ".wma": return "audio/x-ms-wma";
            case ".aiff":
            case ".aif": return "audio/aiff";
            case ".alac": return "audio/mp4";
            case ".amr": return "audio/amr";
            case ".awb": return "audio/amr-wb";
            case ".mka": return "audio/x-matroska";
            case ".caf": return "audio/x-caf";
            case ".ac3": return "audio/ac3";
            case ".dts": return "audio/vnd.dts";
            case ".wv": return "audio/x-wavpack";
            case ".ape": return "audio/x-ape";
            case ".mpc": return "audio/x-musepack";
            case ".3ga": return "audio/3gpp";
            case ".mp4":
            case ".m4v": return "video/mp4";
            case ".mkv": return "video/x-matroska";
            case ".mov": return "video/quicktime";
            case ".3gp": return "video/3gpp";
            case ".3g2": return "video/3gpp2";
            case ".ogv": return "video/ogg";
            case ".avi": return "video/x-msvideo";
            case ".wmv": return "video/x-ms-wmv";
            case ".flv":
            case ".f4v": return "video/x-flv";
            case ".ts":
            case ".mts":
            case ".m2ts": return "video/mp2t";
            case ".mpg":
            case ".mpeg":
            case ".m2v": return "video/mpeg";
            case ".vob": return "video/dvd";
            case ".divx": return "video/divx";
            case ".jpg":
            case ".jpeg": return "image/jpeg";
            case ".png": return "image/png";
            case ".webp": return "image/webp";
            default: return null;
        }
    }

    private static boolean authorized(Map<String, String> headers) {
        String expected = token;
        if (expected == null || expected.isEmpty()) return false;
        String presented = cookieValue(headers.get("cookie"), "turkify_lan");
        return presented != null && constantTimeEquals(expected, presented);
    }

    static String cookieValue(String header, String name) {
        if (header == null) return null;
        for (String pair : header.split(";")) {
            String entry = pair.trim();
            int mark = entry.indexOf('=');
            if (mark <= 0) continue;
            if (entry.substring(0, mark).trim().equals(name)) {
                return entry.substring(mark + 1).trim();
            }
        }
        return null;
    }

    /**
     * Compare that does not return early, so a wrong token leaks nothing by
     * timing. The loop runs over the expected token's length whatever was
     * presented: a short value is padded rather than cut the work short, and
     * the length difference is folded in before any of it.
     */
    static boolean constantTimeEquals(String left, String right) {
        byte[] a = left.getBytes(StandardCharsets.UTF_8);
        byte[] b = right.getBytes(StandardCharsets.UTF_8);
        int diff = a.length ^ b.length;
        for (int index = 0; index < a.length; index++) {
            diff |= a[index] ^ (index < b.length ? b[index] : 0);
        }
        return diff == 0;
    }

    static String queryValue(String query, String name) {
        if (query == null || query.isEmpty()) return null;
        for (String pair : query.split("&")) {
            int mark = pair.indexOf('=');
            if (mark <= 0) continue;
            if (!pair.substring(0, mark).equals(name)) continue;
            try {
                return URLDecoder.decode(pair.substring(mark + 1), StandardCharsets.UTF_8.name());
            } catch (Exception error) {
                return null;
            }
        }
        return null;
    }

    private static Map<String, String> readHeaders(InputStream input) throws IOException {
        Map<String, String> headers = new HashMap<>();
        for (int count = 0; count <= MAX_HEADERS; count++) {
            String line;
            try {
                line = readLine(input);
            } catch (LineTooLong tooLong) {
                // A header line past the cap is not a clean end of the block;
                // the caller answers 431 rather than carrying on with a
                // half-read map.
                return null;
            }
            if (line == null) return headers;
            if (line.isEmpty()) return headers;
            if (count == MAX_HEADERS) return null;
            int mark = line.indexOf(':');
            if (mark <= 0) continue;
            headers.put(line.substring(0, mark).trim().toLowerCase(Locale.ROOT),
                    line.substring(mark + 1).trim());
        }
        return headers;
    }

    /** A line that ran past MAX_REQUEST_LINE; distinct from a clean EOF. */
    private static final class LineTooLong extends IOException {
        LineTooLong() {
            super("Satir cok uzun.");
        }
    }

    /** One CRLF-terminated line, capped so a hostile peer cannot grow it without bound. */
    private static String readLine(InputStream input) throws IOException {
        StringBuilder line = new StringBuilder();
        while (line.length() < MAX_REQUEST_LINE) {
            int next = input.read();
            if (next < 0) return line.length() == 0 ? null : line.toString();
            if (next == '\n') {
                int length = line.length();
                if (length > 0 && line.charAt(length - 1) == '\r') line.setLength(length - 1);
                return line.toString();
            }
            line.append((char) next);
        }
        throw new LineTooLong();
    }

    private static void writeJson(OutputStream output, int status, String body, boolean bodyWanted)
            throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        Map<String, String> extra = new HashMap<>();
        extra.put("Cache-Control", "no-store");
        writeHead(output, status, "application/json; charset=utf-8", bytes.length, extra);
        if (bodyWanted) output.write(bytes);
        output.flush();
    }

    private static void writeError(OutputStream output, int status, String message) throws IOException {
        String body;
        try {
            body = new JSONObject().put("error", message).toString();
        } catch (JSONException impossible) {
            body = "{}";
        }
        writeJson(output, status, body, true);
    }

    private static void writeHead(OutputStream output, int status, String contentType, long length,
            Map<String, String> extra) throws IOException {
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
        head.append("Content-Type: ").append(contentType).append("\r\n");
        head.append("Content-Length: ").append(length).append("\r\n");
        for (Map.Entry<String, String> entry : extra.entrySet()) {
            head.append(entry.getKey()).append(": ").append(entry.getValue()).append("\r\n");
        }
        // One request per connection: no keep-alive bookkeeping. A peer that
        // stops reading cannot hold a worker open forever either - the worker's
        // own deadline closes the socket under it.
        head.append("Connection: close\r\n\r\n");
        output.write(head.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static String reason(int status) {
        switch (status) {
            case 200: return "OK";
            case 206: return "Partial Content";
            case 400: return "Bad Request";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 405: return "Method Not Allowed";
            case 413: return "Payload Too Large";
            case 416: return "Range Not Satisfiable";
            case 431: return "Request Header Fields Too Large";
            case 503: return "Service Unavailable";
            default: return "Error";
        }
    }

    private static void closeQuietly(Socket socket) {
        try {
            socket.close();
        } catch (IOException ignored) {
            // Nothing left to do about it.
        }
    }
}
