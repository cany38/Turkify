package com.cany38.turkify;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.MediaMetadataRetriever;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.core.content.ContextCompat;
import com.chaquo.python.PyObject;
import com.chaquo.python.Python;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

@CapacitorPlugin(name = "Turkify")
public class TurkifyPlugin extends Plugin {
    private static java.util.concurrent.ThreadFactory safeThreadFactory(String prefix, boolean daemon) {
        AtomicInteger counter = new AtomicInteger(1);
        return runnable -> {
            Thread thread = new Thread(() -> {
                try {
                    runnable.run();
                } catch (Throwable t) {
                    android.util.Log.w("TurkifyThread", "Uncaught throwable in thread "
                            + Thread.currentThread().getName() + ": " + t.getMessage());
                }
            }, prefix + "-" + counter.getAndIncrement());
            thread.setDaemon(daemon);
            thread.setUncaughtExceptionHandler((t, e) ->
                    android.util.Log.w("TurkifyThread", "Uncaught exception in " + t.getName() + ": " + e.getMessage()));
            return thread;
        };
    }

    private static final ExecutorService WORKERS = Executors.newFixedThreadPool(3, safeThreadFactory("turkify-worker", true));
    /**
     * The media card's state reports, one at a time in the order sent: on
     * the shared pool two reports could land swapped and leave the
     * notification showing the older song or the wrong play/pause button.
     */
    private static final ExecutorService PLAYBACK_STATE = Executors.newSingleThreadExecutor(safeThreadFactory("turkify-playback", true));
    /**
     * Downloads wait at the provider gate, often for minutes. On the shared
     * pool a few of them held every thread, and the notification, stream
     * resolves and library writes stalled until a download finished.
     */
    private static final ExecutorService DOWNLOADS = Executors.newCachedThreadPool(safeThreadFactory("turkify-download", true));
    /**
     * Codec badge probes, on their own two threads with a bounded queue.
     *
     * They used to run on {@link #WORKERS} - three threads, shared with
     * search, library, devices and suggestions - and one probe holds its
     * thread for as long as yt-dlp answers, so every visible row of a long
     * list stood in the queue behind it. A full probe queue answers with a
     * missing badge instead of taking memory for an unbounded backlog.
     */
    private static final ThreadPoolExecutor PROBES = new ThreadPoolExecutor(
            2, 2, 0L, TimeUnit.MILLISECONDS,
            new ArrayBlockingQueue<>(64),
            safeThreadFactory("turkify-probe", true),
            new ThreadPoolExecutor.AbortPolicy());
    /** Bumped by every cut; a probe older than the last one drops its answer. */
    private static final AtomicInteger PROBE_GENERATION = new AtomicInteger();
    /** Download ids this process is handling right now, cancelled or waiting. */
    private static final Set<String> IN_FLIGHT = ConcurrentHashMap.newKeySet();
    private static final Map<String, Integer> PROGRESS = new ConcurrentHashMap<>();
    /** Downloads the user cancelled; the downloader checks at every progress step. */
    private static final Set<String> CANCELLED = ConcurrentHashMap.newKeySet();

    private TurkifyStorage storage;
    private volatile String lastPlaybackBody;
    /** elapsedRealtime when lastPlaybackBody arrived. */
    private volatile long lastPlaybackAt;
    private TurkifySearchService searchService;
    private TurkifyDeviceStore deviceStore;

    private final java.util.concurrent.CountDownLatch initLatch = new java.util.concurrent.CountDownLatch(1);
    private final java.util.concurrent.atomic.AtomicBoolean isReady = new java.util.concurrent.atomic.AtomicBoolean(false);

    /**
     * "Transfer to iPhone" is gone; an archive it left in the cache (it held
     * the whole library) is deleted instead of waiting for Android to evict it.
     */
    private void deleteLeftoverIphoneArchives() {
        File[] files = getContext().getCacheDir().listFiles();
        if (files == null) return;
        for (File file : files) {
            if (file.getName().startsWith("Turkify-iPhone-") && file.getName().endsWith(".tar")) {
                file.delete();
            }
        }
    }

    @Override
    public void load() {
        storage = new TurkifyStorage(getContext());
        searchService = new TurkifySearchService();
        deviceStore = new TurkifyDeviceStore(getContext());
        // Playback and badge probes resolve before any download has run, so the
        // Python side is told where `cookies.txt` lives up front.
        TurkifyStreamProxy.setMusicDirectory(storage.musicDirectory().getAbsolutePath());
        WORKERS.execute(() -> {
            try {
                deleteLeftoverIphoneArchives();
            } catch (Throwable t) {
                android.util.Log.w("TurkifyPlugin", "deleteLeftoverIphoneArchives error: " + t.getMessage());
            }
        });
        isReady.set(true);
        initLatch.countDown();
        if (getActivity() != null) {
            getActivity().runOnUiThread(() -> {
                if (getBridge() != null && getBridge().getWebView() != null) {
                    getBridge().getWebView().evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('turkify-native-ready',{detail:{ready:true}}));", null);
                }
            });
        }
    }

    @PluginMethod
    public void ready(PluginCall call) {
        try {
            boolean ready = initLatch.await(5000, TimeUnit.MILLISECONDS);
            JSObject ret = new JSObject();
            ret.put("ready", ready && isReady.get());
            ret.put("platform", "android");
            call.resolve(ret);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            call.reject("Handshake interrupted");
        }
    }

    @PluginMethod
    public void ping(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("pong", true);
        ret.put("ready", isReady.get());
        call.resolve(ret);
    }

    /**
     * Saves a Wrapped story PNG straight into the phone gallery. Android 10+
     * writes through MediaStore, so no storage permission is needed.
     */
    @PluginMethod
    public void saveWrappedImage(PluginCall call) {
        String data = call.getString("data", "");
        String fileName = call.getString("fileName", "turkify-wrapped.png");
        if (data == null || data.isEmpty()) {
            call.reject("Görsel verisi yok.");
            return;
        }
        WORKERS.execute(() -> {
            try {
                byte[] bytes = Base64.decode(data, Base64.DEFAULT);
                String uri = writeImageToGallery(bytes, fileName);
                JSObject ret = new JSObject();
                ret.put("saved", true);
                ret.put("uri", uri);
                call.resolve(ret);
            } catch (Throwable error) {
                String message = error.getMessage() == null
                        ? error.getClass().getSimpleName()
                        : error.getMessage();
                call.reject("Galeriye kaydedilemedi: " + message);
            }
        });
    }

    private String writeImageToGallery(byte[] bytes, String fileName) throws IOException {
        String name = fileName == null ? "turkify-wrapped.png" : fileName;
        name = name.replaceAll("[^A-Za-z0-9._-]", "_");
        if (!name.toLowerCase(Locale.ROOT).endsWith(".png")) name += ".png";
        ContentResolver resolver = getContext().getContentResolver();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Images.Media.DISPLAY_NAME, name);
            values.put(MediaStore.Images.Media.MIME_TYPE, "image/png");
            values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Turkify");
            values.put(MediaStore.Images.Media.IS_PENDING, 1);
            Uri target = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
            if (target == null) throw new IOException("Medya kaydı açılamadı.");
            try (OutputStream out = resolver.openOutputStream(target)) {
                if (out == null) throw new IOException("Medya akışı açılamadı.");
                out.write(bytes);
            } catch (Throwable error) {
                resolver.delete(target, null, null);
                throw error;
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.Images.Media.IS_PENDING, 0);
            resolver.update(target, done, null, null);
            return target.toString();
        }
        File dir = new File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES),
                "Turkify");
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("Klasör açılamadı.");
        File target = new File(dir, name);
        try (FileOutputStream out = new FileOutputStream(target)) {
            out.write(bytes);
        }
        MediaScannerConnection.scanFile(
                getContext(),
                new String[] { target.getAbsolutePath() },
                new String[] { "image/png" },
                null);
        return Uri.fromFile(target).toString();
    }

    @PluginMethod
    public void request(PluginCall call) {
        try {
            if (!initLatch.await(5000, TimeUnit.MILLISECONDS)) {
                android.util.Log.w("TurkifyPlugin", "Bridge handshake wait timed out");
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        // Read once, here: a probe that queues behind the others must notice
        // a playback that started after the page asked for it.
        int probeGeneration = PROBE_GENERATION.get();
        try {
            laneFor(call).execute(() -> {
                try {
                    dispatch(call, probeGeneration);
                } catch (Throwable t) {
                    android.util.Log.w("TurkifyPlugin", "Dispatch error: " + t.getMessage());
                    try {
                        String msg = t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage();
                        resolveJson(call, 500, jsonError("İşlem hatası: " + truncate(msg, 320)));
                    } catch (Throwable ignored) {
                    }
                }
            });
        } catch (RejectedExecutionException full) {
            // Only the probe lane can fill up; a badge is never worth an error.
            resolveJson(call, 503, jsonError("Format bilgisi şu an alınamıyor."));
        } catch (Throwable error) {
            android.util.Log.w("TurkifyPlugin", "Execution rejected: " + error.getMessage());
            resolveJson(call, 500, jsonError("Sunucu hatası."));
        }
    }

    private static ExecutorService laneFor(PluginCall call) {
        String route = BridgeRequestValidator.routeFor(call.getString("url", ""));
        String method = call.getString("method", "GET").toUpperCase();
        if ("/api/playback/state".equals(route)) return PLAYBACK_STATE;
        if ("/api/download".equals(route) && method.equals("POST")) return DOWNLOADS;
        if ("/api/format".equals(route) && method.equals("GET")) return PROBES;
        return WORKERS;
    }

    private void dispatch(PluginCall call, int probeGeneration) {
        String requestUrl = call.getString("url", "");
        String route = BridgeRequestValidator.routeFor(requestUrl);
        if (route == null) {
            resolveJson(call, 400, jsonError("Geçersiz native istek."));
            return;
        }

        String method = call.getString("method", "GET").toUpperCase();
        String body = call.getString("body");
        JSObject headers = call.getObject("headers");
        if (headers == null) headers = new JSObject();

        try {
            if (route.equals("/api/ready") || route.equals("/api/ping") || route.equals("/api/health") || route.equals("/api/handshake")) {
                resolveJson(call, 200, new JSONObject().put("ok", true).put("ready", true).put("platform", "android"));
            } else if (route.equals("/api/server") && method.equals("GET")) {
                // Uptime of this app process; the settings page shows it in hours.
                long uptimeSeconds = Math.max(0L,
                        (android.os.SystemClock.uptimeMillis() - android.os.Process.getStartUptimeMillis()) / 1000L);
                resolveJson(call, 200, new JSONObject()
                        .put("running", true)
                        .put("uptimeSeconds", uptimeSeconds)
                        .put("version", "0.2.0-android")
                        .put("accessMode", "local")
                        .put("platform", "android"));
            } else if (route.equals("/api/system-insets") && method.equals("GET")) {
                systemInsets(call);
            } else if (route.equals("/api/pip") && method.equals("POST")) {
                // The web grows its video to fill the screen, then asks for the
                // system's floating window; the whole app shrinks into it.
                if (getActivity() instanceof MainActivity && ((MainActivity) getActivity()).enterPip()) {
                    resolveJson(call, 200, new JSONObject().put("ok", true));
                } else {
                    resolveJson(call, 501, jsonError("Küçük pencere bu cihazda yok."));
                }
            } else if (route.equals("/api/pip/arm") && method.equals("POST")) {
                // The page reports whether a video is on screen, so leaving the
                // app can float it into the system window by itself.
                boolean armed = false;
                try {
                    armed = new JSONObject(body == null ? "{}" : body).optBoolean("enabled", false);
                } catch (Exception ignored) {
                    // A malformed body simply leaves the picture unarmed.
                }
                if (getActivity() instanceof MainActivity) {
                    ((MainActivity) getActivity()).setPipArmed(armed);
                }
                resolveJson(call, 200, new JSONObject().put("ok", true));
            } else if (route.equals("/api/video-mode") && method.equals("POST")) {
                // Turning the screen, the system bars and the back key live here;
                // the page only reports how big its picture is.
                JSONObject request = new JSONObject();
                try {
                    request = new JSONObject(body == null ? "{}" : body);
                } catch (Exception ignored) {
                    // A malformed body leaves the picture at its corner size.
                }
                if (getActivity() instanceof MainActivity) {
                    ((MainActivity) getActivity()).setVideoMode(
                            request.optString("mode", "corner"), request.optBoolean("landscape", true));
                }
                resolveJson(call, 200, new JSONObject().put("ok", true));
            } else if (route.equals("/api/youtube/link") && method.equals("GET")) {
                TurkifySearchService.Result result = searchService.youtubeLink(requestUrl, headers);
                resolve(call, result.status, result.body, null);
            } else if (route.equals("/api/instagram/link") && method.equals("GET")) {
                TurkifySearchService.Result result = searchService.instagramLink(requestUrl);
                resolve(call, result.status, result.body, null);
            } else if (route.equals("/api/search") && method.equals("GET")) {
                TurkifySearchService.Result result = searchService.search(requestUrl, headers);
                String sources = queryValue(requestUrl, "sources");
                if (result.status == 503 && (sources.isBlank() || sources.contains("youtube") || sources.contains("podcast"))) {
                    String query = queryValue(requestUrl, "q");
                    TurkifySearchService.Result fallback = searchService.searchYoutubeFallback(query, 10, sources.contains("podcast"));
                    resolve(call, fallback.status, fallback.body, null);
                } else {
                    resolve(call, result.status, result.body, null);
                }
            } else if (route.equals("/api/wrapped/audio-twin") && method.equals("POST")) {
                PyObject result = Python.getInstance()
                        .getModule("turkify_wrapped_twin")
                        .callAttr("audio_twin_json", new JSONObject(body == null ? "{}" : body).toString());
                resolveJson(call, 200, new JSONObject(result == null ? "{\"available\":false}" : result.toString()));
            } else if (route.equals("/api/spotify/similar") && method.equals("GET")) {
                TurkifySearchService.Result result = searchService.similar(requestUrl);
                resolve(call, result.status, result.body, null);
            } else if (route.equals("/api/youtube/trending") && method.equals("GET")) {
                TurkifySearchService.Result result = searchService.trending(requestUrl);
                resolve(call, result.status, result.body, null);
            } else if (route.equals("/api/spotify/playlist") && method.equals("POST")) {
                PyObject result = Python.getInstance()
                        .getModule("turkify_playlists")
                        .callAttr("spotify_playlist_json", playlistUrl(body));
                resolvePythonRoute(call, result.toString());
            } else if (route.equals("/api/youtube/playlist") && method.equals("POST")) {
                PyObject result = Python.getInstance()
                        .getModule("turkify_playlists")
                        .callAttr("youtube_playlist_json", playlistUrl(body), playlistPodcast(body));
                resolvePythonRoute(call, result.toString());
            } else if (route.equals("/api/suggest") && method.equals("GET")) {
                TurkifySearchService.Result result = searchService.suggest(requestUrl);
                resolve(call, result.status, result.body, null);
            } else if (route.equals("/api/format") && method.equals("GET")) {
                formatProbe(call, requestUrl, probeGeneration);
            } else if (route.equals("/api/library") && method.equals("GET")) {
                TurkifyStorage.LibraryAnswer answer = storage.readLibraryResponse();
                resolveJson(call, answer.status, answer.body);
            } else if (route.equals("/api/library") && method.equals("PUT")) {
                TurkifyStorage.LibraryAnswer answer = storage.writeLibrary(body);
                resolveJson(call, answer.status, answer.body);
            } else if (route.equals("/api/media/list") && method.equals("GET")) {
                resolve(call, 200, storage.listTracks().toString(), null);
            } else if (route.equals("/api/media/save") && method.equals("POST")) {
                saveMedia(call, requestUrl, body, headers);
            } else if (route.equals("/api/media/delete") && method.equals("POST")) {
                deleteTrack(call, body);
            } else if (route.equals("/api/data/delete") && method.equals("POST")) {
                deleteAppData(call);
            } else if (route.equals("/api/download") && method.equals("GET")) {
                downloadProgress(call, requestUrl);
            } else if (route.equals("/api/download") && method.equals("POST")) {
                download(call, body);
            } else if (route.equals("/api/download/cancel") && method.equals("POST")) {
                resolveJson(call, 200, new JSONObject().put("cancelled", cancelDownloads(body)));
            } else if (route.equals("/api/devices") && method.equals("GET")) {
                devicesGet(call);
            } else if (route.equals("/api/devices") && method.equals("PUT")) {
                deviceStore.write(body);
                devicesGet(call);
            } else if (route.equals("/api/transfer") && method.equals("GET")) {
                resolveJson(call, 200, new JSONObject().put("job", jobJson(TurkifyTransfer.currentJob())));
            } else if (route.equals("/api/transfer") && method.equals("POST")) {
                transferPost(call, body);
            } else if (route.equals("/api/youtube/verify") && method.equals("POST")) {
                JSObject ndjson = new JSObject();
                ndjson.put("Content-Type", "application/x-ndjson; charset=utf-8");
                resolve(call, 200, TurkifyVerify.verifyYoutube(body), ndjson);
            } else if (route.equals("/api/codec-migration") && method.equals("GET")) {
                migrationGet(call);
            } else if (route.equals("/api/codec-migration") && method.equals("POST")) {
                migrationPost(call, body);
            } else if (route.equals("/api/update/status") && method.equals("GET")) {
                resolveJson(call, 200, TurkifyUpdater.check(getContext()));
            } else if (route.equals("/api/update/install") && method.equals("POST")) {
                resolveJson(call, 200, TurkifyUpdater.installLatest(getContext()));
            } else if (route.equals("/api/update/permission") && method.equals("POST")) {
                resolveJson(call, 200, new JSONObject().put("ok", false));
            } else if (route.equals("/api/ui/status") && method.equals("GET")) {
                resolveJson(call, 200, new JSONObject(TurkifyUiVault.status(getContext())));
            } else if (route.equals("/api/ui/unlock") && method.equals("POST")) {
                unlockUi(call, body);
            } else if (route.equals("/api/lan-server") && method.equals("GET")) {
                resolveJson(call, 200, TurkifyLanServer.status(getContext()));
            } else if (route.equals("/api/lan-server") && method.equals("POST")) {
                lanServer(call, body);
            } else if (route.equals("/api/device-keys") && method.equals("PUT")) {
                // The desktop stages keys in server memory; the phone has no
                // server to stage into, so its own bundle is written to disk
                // through the very gate a pulled bundle passes.
                stageSettings(call, body);
            } else if (route.equals("/api/device-keys") && method.equals("GET")) {
                // The bundle a transfer pulled from the main device. Served to
                // this phone's own web UI only (the bridge is WebView-bound),
                // which adopts its blanks from it.
                // "?pulled=1" asks what another device gave this phone, and
                // only the pulled slot may answer it - the phone's own staged
                // snapshot coming back is what stopped a transfer's keys,
                // remixes and play counts from ever being adopted. Anything
                // else is the phone's own offer, falling back to what it
                // received so a bundle can be passed along.
                boolean wantsPulled = BridgeRequestValidator.wantsPulledBundle(requestUrl);
                JSONObject pulled = storage.readSharedSettings();
                JSONObject bundle = wantsPulled
                        ? pulled
                        : (storage.readStagedSettings() != null ? storage.readStagedSettings() : pulled);
                resolveJson(call, 200, new JSONObject()
                        .put("bundle", bundle == null ? JSONObject.NULL : bundle));
            } else if (route.equals("/api/audio-output") && method.equals("GET")) {
                audioOutput(call);
            } else if (route.equals("/api/playback/state") && method.equals("POST")) {
                playbackState(call, body);
            } else if (route.equals("/api/stream/resolve") && method.equals("GET")) {
                // Warms the address; the element's `/api/stream` request then
                // streams at once through TurkifyWebViewClient.
                // A track was picked: badge probes lose their turn here, the
                // same signal the desktop kills its badge processes on.
                abortFormatProbes();
                android.net.Uri streamUri = android.net.Uri.parse(requestUrl);
                TurkifyStreamProxy.Target target = TurkifyStreamProxy.targetFor(streamUri);
                if (target == null) {
                    resolveJson(call, 400, jsonError("Geçersiz akış isteği."));
                } else {
                    try {
                        if ("1".equals(streamUri.getQueryParameter("fresh"))) TurkifyStreamProxy.forget(target);
                        TurkifyStreamProxy.warm(target);
                        resolveJson(call, 200, new JSONObject().put("ok", true));
                    } catch (Exception streamError) {
                        resolveJson(call, 502, jsonError("Parça çalınamadı: " + truncate(TurkifyStreamProxy.message(streamError), 240)));
                    }
                }
            } else {
                resolveJson(call, 501, jsonError("Bu özellik Android paketine henüz bağlanmadı."));
            }
        } catch (Throwable error) {
            String message = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
            android.util.Log.w("TurkifyPlugin", "Bridge call error on " + route + ": " + message);
            boolean enforcement = youtubeContext(route, body) && isYoutubeEnforcement(error);
            TurkifyYoutubeCooldown.noteFailure(error);
            JSONObject errorBody = jsonError("Android işlemi başarısız: " + truncate(message, 320));
            if (enforcement) {
                TurkifyDownloadGate.pauseForEnforcement();
                try { errorBody.put("code", "YOUTUBE_RATE_LIMITED"); } catch (JSONException ignored) { }
            }
            resolveJson(call, enforcement ? 429 : 500, errorBody);
        }
    }

    /**
     * Turns phone-to-phone sharing on or off.
     *
     * The listener is opened first and the foreground service second, so a
     * port that cannot be bound surfaces as an error on the switch instead of
     * a notification with nothing behind it. Stopping goes the other way: the
     * service is asked to end and its onDestroy closes the socket, which
     * keeps a single owner for the lifetime.
     */
    private void lanServer(PluginCall call, String body) throws Exception {
        JSONObject request = new JSONObject(body == null ? "{}" : body);
        boolean wanted = request.optBoolean("enabled", false);
        if (wanted == TurkifyLanServer.isRunning()) {
            resolveJson(call, 200, TurkifyLanServer.status(getContext()));
            return;
        }
        if (wanted) {
            try {
                TurkifyLanServer.start(getContext(), storage);
            } catch (IOException error) {
                resolveJson(call, 503, jsonError(
                        "Paylaşım açılamadı: " + truncate(error.getMessage(), 200)));
                return;
            }
            TurkifyLanServerService.start(getContext(), TurkifyLanServer.lanAddress());
        } else {
            TurkifyLanServerService.stop(getContext());
            TurkifyLanServer.stop();
        }
        resolveJson(call, 200, TurkifyLanServer.status(getContext()));
    }

    private void unlockUi(PluginCall call, String body) {
        try {
            String key = new JSONObject(body == null ? "{}" : body).getString("keyBase64");
            String path = TurkifyUiVault.unlock(getContext(), key);
            resolveJson(call, 200, new JSONObject().put("ok", true));
            if (bridge != null && bridge.getWebView() != null) {
                bridge.getWebView().postDelayed(() -> bridge.setServerBasePath(path), 350);
            }
        } catch (TurkifyUiVault.WrongPassword error) {
            resolveJson(call, 401, jsonError(error.getMessage()));
        } catch (Exception error) {
            resolveJson(call, 500, jsonError(error.getMessage() == null ? "Arayüz açılamadı." : error.getMessage()));
        }
    }

    /** This phone's keys, audio settings and history, ready for another device to pull. */
    private void stageSettings(PluginCall call, String body) throws Exception {
        JSONObject state = new JSONObject(body == null ? "{}" : body).optJSONObject("state");
        JSONObject cleaned = state == null ? new JSONObject() : TurkifyTransfer.cleanSharedBundle(state);
        if (cleaned.length() == 0) {
            resolveJson(call, 400, jsonError("Paylaşılacak geçerli anahtar ya da ayar yok."));
            return;
        }
        // The staged slot, never the pulled one: this phone's own snapshot
        // must not erase what a transfer brought it.
        storage.writeStagedSettings(cleaned);
        resolveJson(call, 200, new JSONObject().put("staged", true));
    }

    private void deleteTrack(PluginCall call, String body) throws Exception {
        JSONObject request = new JSONObject(body == null ? "{}" : body);
        String fileName = request.optString("fileName", "");
        String safeName = BridgeRequestValidator.safePulledAudioFileName(fileName);
        if (safeName == null || fileName.contains("..") || fileName.contains("/") || fileName.contains("\\")) {
            resolveJson(call, 400, jsonError("Geçersiz dosya adı."));
            return;
        }
        if (!storage.deleteTrack(safeName)) {
            resolveJson(call, 404, jsonError("Dosya bulunamadı."));
            return;
        }
        resolveJson(call, 200, new JSONObject().put("deleted", true));
    }

    /**
     * Mobile "Verileri sil": stops playback and the download queue, then wipes
     * app-private media/state and pairings. Public/shared storage is untouched.
     */
    private void deleteAppData(PluginCall call) {
        cancelAllDownloads();
        try {
            try {
                TurkifyPlaybackService.stop(getContext());
            } catch (Exception ignored) {
                // The WebView reload that follows stops playback anyway.
            }
            JSONObject result = storage.clearAppManagedData();
            deviceStore.clear();
            resolveJson(call, 200, result);
        } catch (Throwable error) {
            String message = error.getMessage() == null
                    ? error.getClass().getSimpleName()
                    : error.getMessage();
            resolveJson(call, 500, jsonError("Veriler silinemedi: " + truncate(message, 240)));
        }
    }

    private static final long MAX_MEDIA_UPLOAD_BYTES = 1024L * 1024L * 1024L;
    private static final int MAX_UPLOAD_CHUNKS = 2048;
    // A web page can invent upload ids in a loop; both the map and the staging
    // folder need a ceiling so it cannot fill memory or the disk.
    private static final int MAX_ACTIVE_UPLOADS = 64;
    private static final long MAX_STAGING_BYTES = 2L * MAX_MEDIA_UPLOAD_BYTES;
    private static final ConcurrentHashMap<String, Integer> UPLOAD_NEXT_CHUNK = new ConcurrentHashMap<>();

    private void saveMedia(PluginCall call, String requestUrl, String body, JSObject headers) throws Exception {
        String rawName = queryValue(requestUrl, "name");
        String safeName = BridgeRequestValidator.sanitizeUploadFileName(rawName);
        if (safeName == null) {
            resolveJson(call, 400, jsonError("Desteklenmeyen dosya türü veya dosya adı."));
            return;
        }

        // Refuse an oversized body before it is decoded. A base64 string at the
        // limit's size would need a second copy of the same order in memory,
        // which an Android heap does not have.
        if (declaredBodySize(body, headers) > MAX_MEDIA_UPLOAD_BYTES) {
            resolveJson(call, 413, jsonError("Dosya boyutu sınırı aşıldı."));
            return;
        }
        byte[] bytes = decodeRequestBytes(body, headers);
        if (bytes == null || bytes.length == 0) {
            resolveJson(call, 400, jsonError("Boş medya dosyası yüklenemez."));
            return;
        }
        if (bytes.length > MAX_MEDIA_UPLOAD_BYTES) {
            resolveJson(call, 413, jsonError("Dosya boyutu sınırı aşıldı."));
            return;
        }

        boolean videoHint = "1".equals(queryValue(requestUrl, "video"))
                || BridgeRequestValidator.isVideoByExtension(safeName);

        String uploadId = queryValue(requestUrl, "uploadId");
        File stagedFile = null;
        try {
            if (!uploadId.isBlank()) {
                if (!uploadId.matches("[a-zA-Z0-9_-]{4,64}")) {
                    resolveJson(call, 400, jsonError("Geçersiz yükleme kimliği."));
                    return;
                }
                int chunkIndex;
                int totalChunks;
                try {
                    chunkIndex = Integer.parseInt(queryValue(requestUrl, "chunkIndex"));
                    totalChunks = Integer.parseInt(queryValue(requestUrl, "totalChunks"));
                } catch (NumberFormatException error) {
                    resolveJson(call, 400, jsonError("Geçersiz parça bilgisi."));
                    return;
                }
                if (totalChunks < 1 || totalChunks > MAX_UPLOAD_CHUNKS || chunkIndex < 0 || chunkIndex >= totalChunks) {
                    resolveJson(call, 400, jsonError("Geçersiz parça sırası."));
                    return;
                }

                File stagingDir = new File(storage.musicDirectory(), ".upload-chunks");
                if (!stagingDir.exists() && !stagingDir.mkdirs()) {
                    resolveJson(call, 500, jsonError("Yükleme alanı oluşturulamadı."));
                    return;
                }
                cleanupStaleUploadChunks(stagingDir);
                if (chunkIndex == 0 && !UPLOAD_NEXT_CHUNK.containsKey(uploadId)
                        && UPLOAD_NEXT_CHUNK.size() >= MAX_ACTIVE_UPLOADS) {
                    resolveJson(call, 429, jsonError("Aynı anda çok fazla yükleme var."));
                    return;
                }
                File partFile = new File(stagingDir, uploadId + ".part");
                if (chunkIndex == 0) {
                    if (partFile.exists()) partFile.delete();
                    UPLOAD_NEXT_CHUNK.put(uploadId, 0);
                }
                Integer expected = UPLOAD_NEXT_CHUNK.get(uploadId);
                if (expected == null || expected != chunkIndex) {
                    resolveJson(call, 409, jsonError("Parça sırası uyuşmuyor."));
                    return;
                }
                long currentLength = partFile.exists() ? partFile.length() : 0L;
                if (currentLength + bytes.length > MAX_MEDIA_UPLOAD_BYTES) {
                    partFile.delete();
                    UPLOAD_NEXT_CHUNK.remove(uploadId);
                    resolveJson(call, 413, jsonError("Dosya boyutu sınırı aşıldı."));
                    return;
                }
                if (stagedBytes(stagingDir) + bytes.length > MAX_STAGING_BYTES) {
                    partFile.delete();
                    UPLOAD_NEXT_CHUNK.remove(uploadId);
                    resolveJson(call, 413, jsonError("Yükleme alanı doldu."));
                    return;
                }
                try (FileOutputStream out = new FileOutputStream(partFile, chunkIndex > 0)) {
                    out.write(bytes);
                }
                if (chunkIndex + 1 < totalChunks) {
                    UPLOAD_NEXT_CHUNK.put(uploadId, chunkIndex + 1);
                    resolveJson(call, 200, new JSONObject()
                            .put("saved", false)
                            .put("skipped", false)
                            .put("partial", true)
                            .put("chunkIndex", chunkIndex));
                    return;
                }
                UPLOAD_NEXT_CHUNK.remove(uploadId);
                stagedFile = partFile;
            } else {
                File tmp = new File(storage.musicDirectory(), ".upload-" + UUID.randomUUID() + ".tmp");
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    out.write(bytes);
                }
                stagedFile = tmp;
            }

            long size = stagedFile.length();
            boolean hasVideo = videoHint;
            double durationSeconds = 0;
            MediaMetadataRetriever retriever = null;
            try {
                retriever = new MediaMetadataRetriever();
                retriever.setDataSource(stagedFile.getAbsolutePath());
                String durationText = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
                if (durationText != null && !durationText.isBlank()) {
                    long ms = Long.parseLong(durationText.trim());
                    if (ms > 0) durationSeconds = ms / 1000.0;
                }
                String videoFlag = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_VIDEO);
                String heightFlag = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT);
                if ("yes".equalsIgnoreCase(videoFlag) || (heightFlag != null && Integer.parseInt(heightFlag.trim()) > 0)) {
                    hasVideo = true;
                }
            } catch (Throwable ignored) {
                // Best-effort probe only; unsupported containers still save and play.
            } finally {
                if (retriever != null) {
                    try {
                        retriever.release();
                    } catch (Throwable ignored) {}
                }
            }

            TurkifyStorage.UploadSaveResult savedResult =
                    storage.saveUploadedMedia(safeName, stagedFile, hasVideo, durationSeconds);
            stagedFile = null;
            JSONObject response = new JSONObject()
                    .put("saved", !savedResult.skipped)
                    .put("skipped", savedResult.skipped)
                    .put("name", savedResult.name)
                    .put("size", size);
            if (hasVideo) response.put("video", true);
            resolveJson(call, 200, response);
        } finally {
            if (stagedFile != null && stagedFile.exists()) {
                stagedFile.delete();
            }
        }
    }

    /** Rough decoded size, computed from the string length before any allocation. */
    static long declaredBodySize(String body, JSObject headers) {
        if (body == null) return 0L;
        if ("base64".equalsIgnoreCase(headerIgnoreCase(headers, "x-turkify-body-encoding"))) {
            // Four base64 characters carry three bytes.
            return (long) body.length() / 4 * 3;
        }
        return body.length();
    }

    private static byte[] decodeRequestBytes(String body, JSObject headers) {
        if (body == null) return new byte[0];
        String encoding = headerIgnoreCase(headers, "x-turkify-body-encoding");
        if ("base64".equalsIgnoreCase(encoding)) {
            try {
                return Base64.decode(body, Base64.DEFAULT);
            } catch (IllegalArgumentException error) {
                return null;
            }
        }
        return body.getBytes(StandardCharsets.ISO_8859_1);
    }

    private static String headerIgnoreCase(JSObject headers, String target) {
        if (headers == null || target == null) return "";
        java.util.Iterator<String> keys = headers.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            if (target.equalsIgnoreCase(key)) {
                return headers.getString(key, "");
            }
        }
        return "";
    }

    /** Bytes already staged across every in-flight upload, for the folder cap. */
    private static long stagedBytes(File stagingDir) {
        File[] files = stagingDir.listFiles();
        if (files == null) return 0L;
        long total = 0L;
        for (File file : files) {
            if (file.isFile()) total += file.length();
        }
        return total;
    }

    private static void cleanupStaleUploadChunks(File stagingDir) {
        File[] files = stagingDir.listFiles();
        if (files == null) return;
        long cutoff = System.currentTimeMillis() - 30L * 60L * 1000L;
        for (File file : files) {
            if (file.isFile() && file.lastModified() < cutoff) {
                String name = file.getName();
                if (name.endsWith(".part")) {
                    UPLOAD_NEXT_CHUNK.remove(name.substring(0, name.length() - ".part".length()));
                }
                file.delete();
            }
        }
    }

    /**
     * Known devices with fresh reachability. Nothing is marked "current": the
     * phone may now serve its own library over {@link TurkifyLanServer}, but
     * this list is of places to pull *from*, and a phone pulling from itself
     * is not one of them.
     */
    private void devicesGet(PluginCall call) throws Exception {
        List<TurkifyDeviceStore.Device> devices = deviceStore.read();
        String mainUrl = deviceStore.readMainUrl();
        ExecutorService prober = Executors.newFixedThreadPool(
                Math.max(1, Math.min(devices.size(), 8)),
                safeThreadFactory("turkify-device-probe", true));
        try {
            List<Future<Boolean>> probes = new ArrayList<>();
            for (TurkifyDeviceStore.Device device : devices) {
                probes.add(prober.submit(() -> TurkifyTransfer.probe(device.url)));
            }
            JSONArray array = new JSONArray();
            for (int index = 0; index < devices.size(); index++) {
                TurkifyDeviceStore.Device device = devices.get(index);
                boolean online;
                try {
                    online = probes.get(index).get(4, TimeUnit.SECONDS);
                } catch (Exception probeError) {
                    online = false;
                }
                array.put(new JSONObject()
                        .put("id", device.id)
                        .put("name", device.name)
                        .put("url", device.url)
                        .put("hasToken", device.hasToken())
                        .put("status", online ? "online" : "offline")
                        .put("current", false)
                        .put("main", device.url.equals(mainUrl)));
            }
            resolveJson(call, 200, new JSONObject().put("devices", array).put("origin", ""));
        } finally {
            prober.shutdownNow();
        }
    }

    /**
     * Starts pulling from a paired device, mirrors the running job back, or
     * cancels - the same contract as the desktop's /api/transfer.
     */
    private void transferPost(PluginCall call, String body) throws Exception {
        JSONObject payload;
        try {
            payload = new JSONObject(body == null ? "{}" : body);
        } catch (JSONException error) {
            payload = new JSONObject();
        }

        if (payload.optBoolean("cancel", false)) {
            TurkifyTransfer.cancelCurrent();
            resolveJson(call, 200, new JSONObject().put("job", jobJson(TurkifyTransfer.currentJob())));
            return;
        }

        TurkifyTransfer.Job existing = TurkifyTransfer.currentJob();
        if (existing != null && "running".equals(existing.state)) {
            resolveJson(call, 200, new JSONObject().put("job", existing.toJson()));
            return;
        }

        String url = payload.optString("url", "");
        TurkifyDeviceStore.Device device = null;
        for (TurkifyDeviceStore.Device candidate : deviceStore.read()) {
            if (candidate.url.equals(url)) {
                device = candidate;
                break;
            }
        }
        if (device == null) {
            resolveJson(call, 400, jsonError("Cihaz listede yok."));
            return;
        }
        if (!device.hasToken()) {
            resolveJson(call, 400, jsonError("Bu cihazin eslesme anahtari yok. Cihazi eslesme adresiyle yeniden ekle."));
            return;
        }
        TurkifyTransfer.Job job = TurkifyTransfer.start(UUID.randomUUID().toString(), device.url, device.token, storage, getContext());
        resolveJson(call, 200, new JSONObject().put("job", job.toJson()));
    }

    private static Object jobJson(TurkifyTransfer.Job job) {
        return job == null ? JSONObject.NULL : job.toJson();
    }

    /**
     * Format migration status and actions. Same contract as the desktop route
     * (GET {@code {job}}, POST {@code {action}}), so the settings hook works
     * unchanged; only opus is refused, with the message downloads use.
     */
    private void migrationGet(PluginCall call) throws Exception {
        JSONObject job = TurkifyMigration.status(storage);
        resolveJson(call, 200, new JSONObject()
                .put("job", job == null ? JSONObject.NULL : TurkifyMigration.statusView(job)));
    }

    private void migrationPost(PluginCall call, String body) throws Exception {
        JSONObject payload;
        try {
            payload = new JSONObject(body == null ? "{}" : body);
        } catch (JSONException error) {
            payload = new JSONObject();
        }
        String action = payload.optString("action", "");
        try {
            if ("start".equals(action)) {
                String format = payload.optString("format", "");
                if (!"aac".equals(format) && !"opus".equals(format)) {
                    resolveJson(call, 400, jsonError("Geçersiz ses formatı."));
                    return;
                }
                JSONObject job = TurkifyMigration.start(format, storage);
                resolveJson(call, 202, new JSONObject().put("job", TurkifyMigration.statusView(job)));
            } else if ("retry".equals(action)) {
                JSONObject job = TurkifyMigration.retry(payload.optString("id", ""), storage);
                resolveJson(call, 202, new JSONObject().put("job", TurkifyMigration.statusView(job)));
            } else if ("dismiss".equals(action)) {
                TurkifyMigration.dismiss(payload.optString("id", ""), storage);
                resolveJson(call, 200, new JSONObject().put("job", JSONObject.NULL));
            } else {
                resolveJson(call, 400, jsonError("Geçersiz dönüştürme işlemi."));
            }
        } catch (TurkifyMigration.Conflict error) {
            resolveJson(call, 409, jsonError(error.getMessage()));
        } catch (TurkifyMigration.BadState error) {
            resolveJson(call, 409, jsonError(error.getMessage()));
        } catch (IllegalArgumentException error) {
            resolveJson(call, 400, jsonError(error.getMessage()));
        }
    }

    /**
     * Play-state signal from the web player. While playing, a foreground
     * service raises the process above the background throttle and holds the
     * CPU through screen-off; a pause keeps a native MediaSession available
     * for headset resume while releasing the wake lock and audio focus.
     */
    private void playbackState(PluginCall call, String body) {
        lastPlaybackBody = body;
        lastPlaybackAt = android.os.SystemClock.elapsedRealtime();
        try {
            applyPlaybackState(body);
            resolveJson(call, 200, new JSONObject().put("ok", true));
        } catch (Exception error) {
            // The page keeps playing either way, but a silent failure here
            // used to hide a broken notification or service with no trace.
            android.util.Log.w("TurkifyPlugin", "Playback state apply failed: " + error.getMessage());
            resolveJson(call, 200, new JSONObject());
        }
    }

    private void applyPlaybackState(String body) throws Exception {
        boolean playing = false;
        String title = null;
        String artist = null;
        String cover = null;
        String coverUrl = null;
        long positionMs = 0L;
        long durationMs = 0L;
        float playbackRate = 1f;
        boolean liked = false;
        try {
            JSONObject payload = new JSONObject(body == null ? "{}" : body);
            playing = payload.optBoolean("playing", false);
            title = payload.isNull("title") ? null : payload.optString("title", null);
            artist = payload.isNull("artist") ? null : payload.optString("artist", null);
            cover = payload.isNull("cover") ? null : payload.optString("cover", null);
            coverUrl = payload.isNull("coverUrl") ? null : payload.optString("coverUrl", null);
            positionMs = secondsToMillis(payload.optDouble("position", 0d));
            durationMs = secondsToMillis(payload.optDouble("duration", 0d));
            double nextRate = payload.optDouble("playbackRate", 1d);
            if (Double.isFinite(nextRate) && nextRate > 0d && nextRate <= 8d) {
                playbackRate = (float) nextRate;
            }
            liked = payload.optBoolean("liked", false);
        } catch (JSONException ignored) {
            // Defaults above apply.
        }
        String coverPath = resolveCoverPath(cover);
        if (coverPath == null && coverUrl != null) {
            String wanted = coverUrl;
            coverPath = TurkifyRemoteArt.pathFor(new File(getContext().getCacheDir(), "notification-art"),
                    wanted, () -> PLAYBACK_STATE.execute(() -> replayPlaybackStateFor(wanted)));
        }
        if (playing) {
            if (getActivity() instanceof MainActivity) {
                MainActivity activity = (MainActivity) getActivity();
                activity.runOnUiThread(activity::ensurePlaybackNotificationPermission);
            }
            try {
                TurkifyPlaybackService.show(getContext(), title, artist, coverPath,
                        positionMs, durationMs, playbackRate, liked);
            } catch (Exception serviceError) {
                android.util.Log.w("TurkifyPlugin", "Failed to show playback service: " + serviceError.getMessage());
            }
        } else if (title != null) {
            try {
                TurkifyPlaybackService.pause(getContext(), title, artist, coverPath,
                        positionMs, durationMs, playbackRate, liked);
            } catch (Exception serviceError) {
                android.util.Log.w("TurkifyPlugin", "Failed to pause playback service: " + serviceError.getMessage());
            }
        } else {
            try {
                TurkifyPlaybackService.stop(getContext());
            } catch (Exception serviceError) {
                android.util.Log.w("TurkifyPlugin", "Failed to stop playback service: " + serviceError.getMessage());
            }
        }
    }

    /**
     * A stream's cover finished downloading. The page reports only changes,
     * so its last state is applied again, now with the cover; a playing
     * song's position is carried forward to now so the card's clock does not
     * jump back. A song that moved on is left alone.
     */
    private void replayPlaybackStateFor(String coverUrl) {
        String latest = lastPlaybackBody;
        if (latest == null) return;
        try {
            JSONObject payload = new JSONObject(latest);
            if (!coverUrl.equals(payload.optString("coverUrl", ""))) return;
            if (payload.optBoolean("playing", false)) {
                double rate = payload.optDouble("playbackRate", 1d);
                double elapsed = (android.os.SystemClock.elapsedRealtime() - lastPlaybackAt) / 1000d;
                payload.put("position", payload.optDouble("position", 0d)
                        + elapsed * (Double.isFinite(rate) && rate > 0d ? rate : 1d));
            }
            applyPlaybackState(payload.toString());
        } catch (Exception ignored) {
            // The next state report retries.
        }
    }

    private static long secondsToMillis(double seconds) {
        if (!Double.isFinite(seconds) || seconds <= 0d) return 0L;
        return Math.round(Math.min(seconds, 9_000_000_000_000d) * 1000d);
    }

    /**
     * Resolves a web-provided cover file name to an absolute image path the
     * service can decode. Anything but a plain image file inside the music
     * folder resolves to null (note icon stays).
     */
    private String resolveCoverPath(String coverFile) {
        if (coverFile == null || coverFile.contains("..") || coverFile.contains("/") || coverFile.contains("\\")) {
            return null;
        }
        String safe = TurkifyTransfer.safeImageName(coverFile);
        if (safe == null || storage == null) return null;
        File cover = storage.safeChild(safe);
        if (cover == null || !cover.isFile()) return null;
        try {
            long length = cover.length();
            if (length <= 0 || length > 5L * 1024 * 1024) return null;
            File parent = cover.getCanonicalFile().getParentFile();
            if (parent == null || (!parent.equals(storage.musicDirectory().getCanonicalFile())
                    && !parent.getAbsolutePath().startsWith(getContext().getFilesDir().getAbsolutePath())
                    && (getContext().getExternalFilesDir(null) == null || !parent.getAbsolutePath().startsWith(getContext().getExternalFilesDir(null).getAbsolutePath())))) {
                return null;
            }
        } catch (Exception ignored) {
            return null;
        }
        return cover.getAbsolutePath();
    }


    /**
     * Codec badge, same contract as the desktop route: probes what the chosen
     * format really arrives as through yt-dlp's playback match. Spotify rows
     * fall back to the bare title when the full query finds nothing.
     *
     * The probe is a yt-dlp run that can take seconds; playback makes its
     * answer worthless, the same signal the desktop kills its badge
     * processes on, so a probe that started before it reports a cancel.
     */
    private void formatProbe(PluginCall call, String requestUrl, int generation) throws Exception {
        String format = queryValue(requestUrl, "format");
        if (!"aac".equals(format) && !"opus".equals(format)) {
            resolveJson(call, 400, jsonError("Geçersiz ses formatı."));
            return;
        }
        String videoId = queryValue(requestUrl, "v").trim();
        String query = queryValue(requestUrl, "q").trim();
        if (videoId.isEmpty() && (query.length() < 2 || query.length() > 200)) {
            resolveJson(call, 400, jsonError("Kaynak belirtilmedi."));
            return;
        }
        if (!videoId.isEmpty() && !videoId.matches("[A-Za-z0-9_-]{6,20}")) {
            resolveJson(call, 400, jsonError("Geçersiz video kimliği."));
            return;
        }
        // Every yt-dlp run here takes a badge slot first: spaced out, capped,
        // and refused outright while a bot check is fresh (TurkifyYoutubeCooldown).
        if (!takeBadgeSlot(call, generation)) return;
        PyObject module = Python.getInstance().getModule("turkify_downloader");
        String musicDirectory = storage.musicDirectory().getAbsolutePath();
        String info = videoId.isEmpty()
                ? probeFormat(module, "spotify", query, format, musicDirectory)
                : probeFormat(module, "youtube", videoId, format, musicDirectory);
        if (info == null && videoId.isEmpty()) {
            String title = queryValue(requestUrl, "title").trim();
            if (title.length() >= 2 && !title.equals(query)) {
                if (!takeBadgeSlot(call, generation)) return;
                info = probeFormat(module, "spotify", title, format, musicDirectory);
            }
        }
        if (aborted(generation)) {
            probeCancelled(call);
            return;
        }
        if (info == null) {
            resolveJson(call, 502, jsonError("Format bilgisi alınamadı."));
        } else {
            resolve(call, 200, info, null);
        }
    }

    /**
     * Waits for a badge slot. False when the call is already answered: a 499
     * if playback cut it loose, a 429 while badges are off after a bot check.
     */
    private boolean takeBadgeSlot(PluginCall call, int generation) throws JSONException {
        TurkifyYoutubeCooldown.Slot slot = TurkifyYoutubeCooldown.takeBadgeSlot(() -> aborted(generation));
        if (slot == TurkifyYoutubeCooldown.Slot.OK) return true;
        if (slot == TurkifyYoutubeCooldown.Slot.ABORTED) {
            probeCancelled(call);
        } else {
            resolveJson(call, 429, jsonError("YouTube doğrulama istedi; rozetler bir süre duraklatıldı.")
                    .put("code", "YOUTUBE_COOLDOWN")
                    .put("retryAfterMs", TurkifyYoutubeCooldown.cooldownRemaining()));
        }
        return false;
    }

    /** True when playback cut this probe off after it started. */
    private static boolean aborted(int generation) {
        return PROBE_GENERATION.get() != generation;
    }

    /** A probe killed by playback: the page treats it like the desktop's 499. */
    private static void probeCancelled(PluginCall call) {
        resolveJson(call, 499, jsonError("İptal edildi."));
    }

    /**
     * Playback started, so the badge work is worth nothing any more. A python
     * call already inside yt-dlp cannot be cut from here, so its answer is
     * thrown away when it lands; queued probes give up before they start.
     */
    private static void abortFormatProbes() {
        PROBE_GENERATION.incrementAndGet();
    }

    /**
     * How much of the WebView the phone's own navigation bar covers, in CSS
     * pixels. A three-button bar (~48dp) hid the bottom menu on phones whose
     * WebView reports no safe-area inset; the page pads by this value. Zero
     * when the view is already laid out above the bar, so nothing is counted
     * twice.
     */
    private void systemInsets(PluginCall call) throws Exception {
        final double[] measured = new double[] {0, 0};
        final java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
        android.app.Activity activity = getActivity();
        if (activity == null) {
            resolveJson(call, 200, new JSONObject().put("navigationBottom", 0).put("navigationBarHeight", 0));
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                android.view.View decor = activity.getWindow().getDecorView();
                androidx.core.view.WindowInsetsCompat insets = androidx.core.view.ViewCompat.getRootWindowInsets(decor);
                android.webkit.WebView webView = getBridge() == null ? null : getBridge().getWebView();
                if (insets != null && webView != null) {
                    int navPx = insets.getInsets(androidx.core.view.WindowInsetsCompat.Type.navigationBars()).bottom;
                    int[] webLocation = new int[2];
                    webView.getLocationOnScreen(webLocation);
                    int webBottom = webLocation[1] + webView.getHeight();
                    int[] decorLocation = new int[2];
                    decor.getLocationOnScreen(decorLocation);
                    int navTop = decorLocation[1] + decor.getHeight() - navPx;
                    float density = activity.getResources().getDisplayMetrics().density;
                    measured[0] = Math.max(0, webBottom - navTop) / density;
                    measured[1] = navPx / density;
                }
            } catch (Exception ignored) {
                // No reading means no extra padding; env() still applies.
            } finally {
                done.countDown();
            }
        });
        done.await(1, TimeUnit.SECONDS);
        resolveJson(call, 200, new JSONObject()
                .put("navigationBottom", Math.round(measured[0] * 10) / 10.0)
                .put("navigationBarHeight", Math.round(measured[1] * 10) / 10.0));
    }

    /** JSON of the probe, or null when nothing in that format was found. */
    private static String probeFormat(PyObject module, String source, String value, String format, String musicDirectory) {
        try {
            PyObject result = module.callAttr("probe_format_json", source, value, format, musicDirectory);
            String text = result == null ? "null" : result.toString();
            return "null".equals(text) ? null : text;
        } catch (Exception error) {
            TurkifyYoutubeCooldown.noteFailure(error);
            return null;
        }
    }

    private void downloadProgress(PluginCall call, String requestUrl) throws Exception {
        String progressId = queryValue(requestUrl, "id");
        resolveJson(call, 200, new JSONObject()
                .put("percent", PROGRESS.getOrDefault(progressId, 0))
                .put("phase", "downloading"));
    }

    /**
     * The current audio output device, so the now-playing view can name it.
     * The built-in speaker resolves to name null; anything else (Bluetooth,
     * wired, USB) reports its product name — "JBL Xtreme 2" and friends.
     *
     * The output inventory lists every paired device, so its first entry is
     * a headset that was connected once, not where sound is going. The
     * routing query answers that instead; the inventory is only the fallback
     * for a platform too old to be asked.
     */
    private void audioOutput(PluginCall call) throws JSONException {
        AudioManager manager = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        String name = null;
        String type = "speaker";
        if (manager != null) {
            List<AudioDeviceInfo> routed = routedOutputs(manager);
            if (!routed.isEmpty()) {
                String[] mapped = outputTypeAndName(routed.get(0));
                if (mapped != null) {
                    type = mapped[0];
                    name = mapped[1];
                }
            } else {
                for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    String[] mapped = outputTypeAndName(device);
                    if (mapped == null) continue;
                    type = mapped[0];
                    name = mapped[1];
                    break;
                }
            }
        }
        resolveJson(call, 200, new JSONObject()
                .put("name", name == null ? JSONObject.NULL : name)
                .put("type", type));
    }

    /**
     * Where media audio is actually routed, empty when the platform cannot
     * answer it (below API 33) or has no route yet.
     */
    private static List<AudioDeviceInfo> routedOutputs(AudioManager manager) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return Collections.emptyList();
        try {
            List<AudioDeviceInfo> devices = manager.getAudioDevicesForAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build());
            return devices == null ? Collections.emptyList() : devices;
        } catch (Exception error) {
            return Collections.emptyList();
        }
    }

    /** Reported type and name for a device, or null for one we do not name. */
    private static String[] outputTypeAndName(AudioDeviceInfo device) {
        String candidate = device.getProductName() == null ? "" : device.getProductName().toString().trim();
        switch (device.getType()) {
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
                return new String[] {"bluetooth", candidate.isEmpty() ? "Bluetooth" : candidate};
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
                return new String[] {"wired", candidate.isEmpty() ? "Kulaklik" : candidate};
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_USB_ACCESSORY:
                return new String[] {"usb", candidate.isEmpty() ? "USB" : candidate};
            default:
                return null;
        }
    }

    private void download(PluginCall call, String body) throws Exception {
        JSONObject payload = new JSONObject(body == null ? "{}" : body);
        String progressId = payload.optString("progressId", UUID.randomUUID().toString());
        String source = payload.optString("source", "");
        String title = payload.optString("title", "Downloaded track");
        String format = payload.optString("format", "aac");
        if (!format.equals("aac") && !format.equals("opus")) {
            resolveJson(call, 422, new JSONObject()
                    .put("code", "FORMAT_UNAVAILABLE")
                    .put("error", "Android paketi yalnizca AAC/M4A veya Opus indirebilir."));
            return;
        }
        // A video podcast picks a quality: audio only, or a video capped at a
        // height, whose picture and sound TurkifyMediaMuxer joins into one file.
        boolean videoMode = "video".equals(payload.optString("mode", ""));
        int videoHeight = 0;
        if (videoMode) {
            try {
                videoHeight = Integer.parseInt(payload.optString("quality", "").trim());
            } catch (NumberFormatException ignored) {
                videoHeight = 0;
            }
            if (videoHeight != 144 && videoHeight != 360 && videoHeight != 480 && videoHeight != 720 && videoHeight != 1080) {
                resolveJson(call, 400, jsonError("Geçersiz video kalitesi."));
                return;
            }
        }

        PyObject result;
        TurkifyDownloadGate.ExternalIdLease externalIdLease = null;
        try {
        // Claimed before the gate and released in the finally below: a cancel
        // sweep must not read a download that is still starting as a zombie id
        // and drop the cancel the user just gave it.
        IN_FLIGHT.add(progressId);
        boolean fromCache = downloadFromCache(payload, source);
        try (TurkifyDownloadGate.Lease ignored = TurkifyDownloadGate.acquire(
                "codec".equals(payload.optString("priority", "")), fromCache)) {
            // Cancelled while it waited for its turn: nothing starts.
            if (CANCELLED.contains(progressId)) {
                resolveJson(call, 499, jsonError("İndirme iptal edildi."));
                return;
            }
            String externalId = downloadExternalId(payload, source);
            if ((source.equals("youtube") || source.equals("spotify") || source.equals("instagram"))
                    && externalId == null) {
                resolveJson(call, 400, jsonError("Geçersiz müzik kimliği."));
                return;
            }
            String existing = externalId == null ? null : storage.findExistingAudioFile(externalId);
            if (existing != null) {
                resolveJson(call, 409, new JSONObject()
                        .put("code", "ALREADY_DOWNLOADED")
                        .put("error", "Bu parça zaten kütüphanede (" + existing + ")."));
                return;
            }
            if (externalId != null) {
                externalIdLease = TurkifyDownloadGate.reserveExternalId(externalId);
                if (externalIdLease == null) {
                    resolveJson(call, 409, new JSONObject()
                            .put("code", "ALREADY_DOWNLOADED")
                            .put("error", "Bu parça zaten indiriliyor."));
                    return;
                }
            }
            PROGRESS.put(progressId, 1);
            try {
                PyObject module = Python.getInstance().getModule("turkify_downloader");
                ProgressReporter reporter = new ProgressReporter(progressId);
                if (source.equals("youtube")) {
                    String videoId = payload.optString("videoId", "");
                    if (!videoId.matches("[A-Za-z0-9_-]{6,20}")) throw new IllegalArgumentException("Geçersiz YouTube video kimliği.");
                    result = module.callAttr(
                            "download_audio_json",
                            "https://www.youtube.com/watch?v=" + videoId,
                            title,
                            storage.musicDirectory().getAbsolutePath(),
                            reporter,
                            null,
                            format,
                            videoHeight
                    );
                } else if (source.equals("spotify")) {
                    // Spotify's length picks the right-length YouTube upload, same as playback.
                    int expectedDuration = TurkifyStreamProxy.durationSeconds(payload.optString("duration", ""));
                    String matched = TurkifySearchService.matchVideoId(title, payload.optString("artist", ""), expectedDuration);
                    if (matched != null) {
                        result = module.callAttr(
                                "download_audio_json",
                                "https://www.youtube.com/watch?v=" + matched,
                                title,
                                storage.musicDirectory().getAbsolutePath(),
                                reporter,
                                null,
                                format,
                                videoHeight
                        );
                    } else {
                        String query = (title + " " + payload.optString("artist", "")).trim();
                        result = module.callAttr("download_search_json", query, title, storage.musicDirectory().getAbsolutePath(), reporter, null, format, expectedDuration, videoHeight);
                    }
                } else if (source.equals("instagram")) {
                    TurkifyInstagram.Link link = TurkifyInstagram.parse(payload.optString("instagramUrl", ""));
                    if (link == null) throw new IllegalArgumentException("Geçersiz Instagram bağlantısı.");
                    result = module.callAttr(
                            "download_instagram_json",
                            link.canonicalUrl,
                            title,
                            storage.musicDirectory().getAbsolutePath(),
                            reporter,
                            null,
                            format,
                            videoHeight
                    );
                } else {
                    throw new IllegalArgumentException("Desteklenmeyen müzik kaynağı.");
                }
            } catch (Exception error) {
                // The cancel button stopped it; the downloader already removed
                // what it had written.
                if (CANCELLED.contains(progressId)) {
                    resolveJson(call, 499, jsonError("İndirme iptal edildi."));
                    return;
                }
                android.util.Log.w("TurkifyDownload", "Download execution failed for '" + title + "' (source=" + source + ", videoHeight=" + videoHeight + "): " + error.getMessage());
                if (isYoutubeEnforcement(error)) TurkifyDownloadGate.pauseForEnforcement();
                TurkifyYoutubeCooldown.noteFailure(error);
                throw error;
            }
        }

        JSONObject downloadResult = new JSONObject(result == null ? "{}" : result.toString());
        String safeName = BridgeRequestValidator.safeAudioFileName(downloadResult.optString("fileName", ""));
        if (safeName == null) throw new IOException("Downloader returned an unsafe file name");
        File audio = storage.safeChild(safeName);
        if (audio == null || !audio.isFile()) throw new IOException("Downloaded file is missing");

        String coverFile = null;
        String libraryId = UUID.randomUUID().toString();
        try {
            String coverUrl = payload.optString("cover", "");
            if (source.equals("instagram") && !coverUrl.isEmpty()
                    && !coverUrl.startsWith("data:image/")
                    && !TurkifyInstagram.isAllowedMediaUrl(coverUrl)) {
                coverUrl = "";
            }
            coverFile = saveCover(coverUrl, safeName.substring(0, safeName.lastIndexOf('.')), source.equals("instagram"));
            storage.saveTrackMetadata(safeName, payload, coverFile, libraryId);
        } catch (Exception error) {
            // Audio without its record would list as a nameless track; drop
            // the file (and cover) and report the failure instead.
            audio.delete();
            File cover = coverFile == null ? null : storage.safeChild(coverFile);
            if (cover != null) cover.delete();
            throw error;
        }
        PROGRESS.put(progressId, 100);

        JSObject responseHeaders = new JSObject();
        responseHeaders.put("Content-Type", contentTypeFor(safeName, videoMode));
        responseHeaders.put("Content-Length", String.valueOf(audio.length()));
        responseHeaders.put("X-Saved-File", urlEncode(safeName));
        responseHeaders.put("X-Library-Id", libraryId);
        responseHeaders.put("X-Native-Path", urlEncode(audio.getAbsolutePath()));
        responseHeaders.put("X-Track-Title", urlEncode(title));
        responseHeaders.put("X-Track-Artist", urlEncode(payload.optString("artist", "")));
        responseHeaders.put("X-Track-Album", urlEncode(payload.optString("album", "")));
        if (!payload.optString("cover", "").isBlank()) responseHeaders.put("X-Track-Cover", urlEncode(payload.optString("cover", "")));
        if (coverFile != null) {
            File cover = storage.safeChild(coverFile);
            if (cover != null) responseHeaders.put("X-Cover-Native-Path", urlEncode(cover.getAbsolutePath()));
        }
        resolve(call, 200, "", responseHeaders);
        PROGRESS.remove(progressId);
        } finally {
            if (externalIdLease != null) externalIdLease.close();
            CANCELLED.remove(progressId);
            PROGRESS.remove(progressId);
            IN_FLIGHT.remove(progressId);
        }
    }

    /**
     * The real content type of a downloaded file, read from its extension. A
     * video podcast lands as muxed mp4/webm; a song stays audio.
     */
    private static String contentTypeFor(String fileName, boolean videoMode) {
        String lower = fileName.toLowerCase(java.util.Locale.ROOT);
        if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
        if (lower.endsWith(".webm")) return videoMode ? "video/webm" : "audio/webm";
        if (lower.endsWith(".mkv")) return "video/x-matroska";
        if (lower.endsWith(".mov")) return "video/quicktime";
        if (lower.endsWith(".3gp")) return "video/3gpp";
        return "audio/mp4";
    }

    /**
     * Marks downloads as cancelled. The downloader asks at every progress step
     * and stops there; one still waiting for its turn stops before it starts.
     * This used to answer "cancelled" and do nothing, so a cancelled song kept
     * downloading and turned up in the library anyway.
     */
    private static int cancelDownloads(String body) throws JSONException {
        JSONObject request = new JSONObject(body == null ? "{}" : body);
        List<String> ids = new ArrayList<>();
        JSONArray many = request.optJSONArray("progressIds");
        if (many != null) {
            for (int index = 0; index < many.length(); index++) ids.add(many.optString(index, ""));
        }
        String one = request.optString("progressId", "");
        if (!one.isEmpty()) ids.add(one);
        // A cancel for a download that never came is never cleaned up by one.
        // Only ids this process is not handling any more are swept: a
        // cancelled download that is still running keeps its id here, or
        // clearing the whole set would hand the song back to the downloader.
        if (CANCELLED.size() > 500) sweepCancelled();
        int cancelled = 0;
        for (String id : ids) {
            if (!id.matches("[A-Za-z0-9-]{1,80}")) continue;
            CANCELLED.add(id);
            if (PROGRESS.containsKey(id)) cancelled += 1;
        }
        return cancelled;
    }

    /** Marks every in-flight download as cancelled before a data wipe. */
    private static int cancelAllDownloads() {
        int cancelled = 0;
        for (String id : IN_FLIGHT) {
            if (id == null || !id.matches("[A-Za-z0-9-]{1,80}")) continue;
            CANCELLED.add(id);
            if (PROGRESS.containsKey(id)) cancelled += 1;
        }
        return cancelled;
    }

    /** Drops the cancels no download is answering to any more. */
    private static void sweepCancelled() {
        for (String id : CANCELLED) {
            if (!IN_FLIGHT.contains(id)) CANCELLED.remove(id);
        }
    }

    /** A cached extraction lets the downloader skip the fresh-extraction gap. */
    private boolean downloadFromCache(JSONObject payload, String source) {
        try {
            String target = "";
            if ("youtube".equals(source)) {
                String videoId = payload.optString("videoId", "");
                if (!videoId.matches("[A-Za-z0-9_-]{6,20}")) return false;
                target = "https://www.youtube.com/watch?v=" + videoId;
            } else if ("instagram".equals(source)) {
                TurkifyInstagram.Link link = TurkifyInstagram.parse(payload.optString("instagramUrl", ""));
                if (link == null) return false;
                target = link.canonicalUrl;
            } else {
                return false;
            }
            PyObject module = Python.getInstance().getModule("turkify_downloader");
            PyObject result = module.callAttr(
                    "download_from_cache_json", target,
                    payload.optString("format", "aac"),
                    storage.musicDirectory().getAbsolutePath());
            return result != null && "true".equals(result.toString());
        } catch (Exception ignored) {
            return false;
        }
    }

    private static String downloadExternalId(JSONObject payload, String source) {
        return TurkifyStorage.externalIdFor(payload, source);
    }

    private String saveCover(String coverUrl, String stem) {
        return saveCover(coverUrl, stem, false);
    }

    private String saveCover(String coverUrl, String stem, boolean instagram) {
        if (coverUrl.startsWith("data:image/")) return saveDataCover(coverUrl, stem);
        if (!coverUrl.startsWith("https://")) return null;
        File target = storage.safeChild(stem + ".jpg");
        if (target == null) return null;
        HttpURLConnection connection = null;
        try {
            // Redirects are followed by hand: every hop is re-checked against
            // the cleartext rule or the Instagram media allowlist, which an
            // automatic follow would skip.
            URL address = new URL(coverUrl);
            for (int hop = 0; hop <= 4; hop++) {
                if (instagram) {
                    if (!TurkifyInstagram.isAllowedMediaUrl(address.toString())) return null;
                } else if (!"https".equals(address.getProtocol())
                        && !TurkifyTransfer.isTrustworthyCleartextHost(address.getHost())) {
                    return null;
                }
                connection = (HttpURLConnection) address.openConnection();
                connection.setConnectTimeout(8_000);
                connection.setReadTimeout(12_000);
                connection.setInstanceFollowRedirects(false);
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
                int total = 0;
                byte[] buffer = new byte[16 * 1024];
                try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(target)) {
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        total += count;
                        if (total > 5 * 1024 * 1024) throw new IOException("Cover is too large");
                        output.write(buffer, 0, count);
                    }
                }
                return target.getName();
            }
            return null;
        } catch (Exception error) {
            target.delete();
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private String saveDataCover(String dataUri, String stem) {
        int comma = dataUri.indexOf(',');
        if (comma < 0 || !dataUri.substring(0, comma).toLowerCase(Locale.ROOT).contains(";base64")) {
            return null;
        }
        try {
            byte[] bytes = java.util.Base64.getDecoder().decode(dataUri.substring(comma + 1));
            if (bytes.length == 0 || bytes.length > 5 * 1024 * 1024) return null;
            File target = storage.safeChild(stem + ".jpg");
            if (target == null) return null;
            try (FileOutputStream output = new FileOutputStream(target)) {
                output.write(bytes);
            }
            return target.getName();
        } catch (Exception error) {
            return null;
        }
    }

    private static String queryValue(String requestUrl, String key) throws Exception {
        String query = new URI(requestUrl).getRawQuery();
        if (query == null) return "";
        for (String pair : query.split("&")) {
            String[] parts = pair.split("=", 2);
            if (URLDecoder.decode(parts[0], StandardCharsets.UTF_8.name()).equals(key)) {
                return parts.length > 1 ? URLDecoder.decode(parts[1], StandardCharsets.UTF_8.name()) : "";
            }
        }
        return "";
    }

    private static String urlEncode(String value) {
        if (value == null) return "";
        try {
            return java.net.URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20");
        } catch (java.io.UnsupportedEncodingException error) {
            return value;
        }
    }

    private static String playlistUrl(String body) throws JSONException {
        return new JSONObject(body == null || body.isBlank() ? "{}" : body).optString("url", "");
    }

    private static boolean playlistPodcast(String body) throws JSONException {
        return new JSONObject(body == null || body.isBlank() ? "{}" : body).optBoolean("podcast", false);
    }

    /** turkify_playlists answers {"status", "body"} with the desktop route's contract. */
    private static void resolvePythonRoute(PluginCall call, String envelope) throws JSONException {
        JSONObject parsed = new JSONObject(envelope);
        JSONObject body = parsed.optJSONObject("body");
        resolveJson(call, parsed.optInt("status", 502), body == null ? jsonError("Liste okunamadı.") : body);
    }

    private static JSONObject jsonError(String message) {
        try {
            return new JSONObject().put("error", message);
        } catch (JSONException impossible) {
            return new JSONObject();
        }
    }

    /**
     * Whether this route could plausibly be talking to YouTube.
     *
     * The bot-check and rate-limit patterns are generic enough to match an
     * unrelated 403 or 429 (a Spotify or cover fetch, say). Pausing every
     * download on one of those would be wrong, so the enforcement call is
     * only made from the routes that actually reach YouTube.
     */
    static boolean youtubeContext(String route, String body) {
        if (route == null) return false;
        if (route.startsWith("/api/youtube")) return true;
        if (route.equals("/api/stream/resolve") || route.equals("/api/format")
                || route.equals("/api/search") || route.equals("/api/suggest")) {
            return true;
        }
        if (route.equals("/api/download")) {
            try {
                return "youtube".equals(new JSONObject(body == null ? "{}" : body).optString("source", ""));
            } catch (JSONException ignored) {
                return false;
            }
        }
        return false;
    }

    static boolean isYoutubeEnforcement(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            String message = current.getMessage();
            if (message == null) continue;
            String lower = message.toLowerCase(Locale.ROOT);
            if (lower.contains("sign in to confirm")
                    || lower.contains("not a bot")
                    // turkify_downloader.py rewrites the bot check to this text.
                    || lower.contains("geçici blokladı")
                    || lower.contains("http error 403")
                    || lower.contains("http error 429")
                    || lower.contains("too many requests")
                    || lower.contains("hız limiti")
                    || lower.contains("erişimi reddetti")
                    || lower.contains("doğrulama istiyor")) {
                return true;
            }
        }
        return false;
    }

    private static String truncate(String value, int limit) {
        return value.length() <= limit ? value : value.substring(0, limit);
    }

    private static void resolveJson(PluginCall call, int status, JSONObject body) {
        resolve(call, status, body.toString(), null);
    }

    private static void resolve(PluginCall call, int status, String body, JSObject headers) {
        JSObject response = new JSObject();
        response.put("status", status);
        response.put("body", body);
        JSObject outputHeaders = headers == null ? new JSObject() : headers;
        if (!outputHeaders.has("Content-Type")) outputHeaders.put("Content-Type", "application/json; charset=utf-8");
        response.put("headers", outputHeaders);
        call.resolve(response);
    }

    /**
     * Drops a progress entry by id. Downloads clear their own id, but the
     * migration drives a reporter of its own and never asked for progress
     * reads; without this its entries stayed in the map for the life of the
     * process, one per migrated track.
     */
    static void clearProgress(String progressId) {
        PROGRESS.remove(progressId);
    }

    public static final class ProgressReporter {
        private final String progressId;

        ProgressReporter(String progressId) {
            this.progressId = progressId;
        }

        public void onProgress(int percent) {
            PROGRESS.put(progressId, Math.max(0, Math.min(100, percent)));
        }

        public boolean isCancelled() {
            return CANCELLED.contains(progressId);
        }
    }
}
