package com.cany38.turkify;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

/**
 * Pulling music from the main device onto the phone.
 *
 * Java twin of {@code src/lib/transfer.ts}: this device asks the main device
 * for its track list and writes the missing files straight into the phone's
 * {@code Musics} folder. Whatever audio the main device keeps comes across -
 * no format picking.
 *
 * Then the sync pass runs, which is the point of the exercise:
 *
 *  - every present track is labeled with the main device's record, including
 *    its {@code libraryId} and {@code externalId}. The web app derives the
 *    track id from {@code libraryId} ("download-..."), so the phone's copies
 *    answer to the very same ids the main device's likes and playlists use.
 *  - cover images come across through the same media endpoint and are wired
 *    into the record, so the library looks like the source, not a file dump.
 *  - the main device's library state (likes, playlists, removals, saved
 *    external tracks) is merged into the phone's file as a union: the
 *    phone's own entries stay, remote entries join, and ids that changed
 *    because of relabeling are remapped first.
 *
 * Security model (the reason this class owns every outbound connection):
 *
 *  - The pairing token authenticates us to the main device and travels only
 *    as the {@code turkify_lan} cookie, only to the device it belongs to.
 *  - Cleartext http is allowed solely to addresses that cannot leave a
 *    trusted network: loopback, RFC1918 ranges and Tailscale's 100.64.0.0/10
 *    (whose traffic WireGuard encrypts regardless). A public address over
 *    http is refused outright, so a café Wi-Fi can never see the key.
 *  - Redirects are never followed, so a hostile main device cannot bounce the
 *    cookie somewhere else.
 */
final class TurkifyTransfer {
    static final long MAX_FILE_BYTES = 200L * 1024 * 1024;
    private static final long MAX_COVER_BYTES = 5L * 1024 * 1024;
    private static final int MAX_LIKED_IDS = 5_000;
    private static final int MAX_REMOVED_IDS = 5_000;
    private static final int MAX_PLAYLISTS = 200;
    private static final int MAX_TRACK_IDS_PER_PLAYLIST = 2_000;
    private static final int MAX_EXTERNAL_TRACKS = 2_000;
    private static final int MAX_HISTORY_ENTRIES = 500;
    private static final int MAX_ID_LENGTH = 200;
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final int PROBE_TIMEOUT_MS = 2_500;

    private TurkifyTransfer() {}

    /** In-flight or last finished transfer; null until the first one starts. */
    private static volatile Job current;
    private static volatile boolean cancelRequested;

    /** The shape the settings UI already knows how to render. */
    static final class Job {
        final String id;
        final String deviceUrl;
        volatile String state = "running";
        volatile int total;
        volatile int copied;
        volatile int skipped;
        volatile int failed;
        volatile int coversPulled;
        volatile boolean libraryMerged;
        volatile String syncError;
        volatile String settingsState;
        volatile String settingsError;
        volatile int historyEntries;
        volatile String currentFile;
        volatile String error;
        final long startedAt = System.currentTimeMillis();
        volatile long finishedAt;

        Job(String id, String deviceUrl) {
            this.id = id;
            this.deviceUrl = deviceUrl;
        }

        JSONObject toJson() {
            try {
                return new JSONObject()
                        .put("id", id)
                        .put("deviceUrl", deviceUrl)
                        .put("state", state)
                        .put("total", total)
                        .put("copied", copied)
                        .put("skipped", skipped)
                        .put("failed", failed)
                        .put("coversPulled", coversPulled)
                        .put("libraryMerged", libraryMerged)
                        .put("syncError", syncError == null ? JSONObject.NULL : syncError)
                        .put("settingsState", settingsState == null ? JSONObject.NULL : settingsState)
                        .put("settingsError", settingsError == null ? JSONObject.NULL : settingsError)
                        .put("historyEntries", historyEntries)
                        .put("currentFile", currentFile == null ? JSONObject.NULL : currentFile)
                        .put("error", error == null ? JSONObject.NULL : error)
                        .put("startedAt", startedAt)
                        .put("finishedAt", finishedAt == 0 ? JSONObject.NULL : finishedAt);
            } catch (JSONException impossible) {
                return new JSONObject();
            }
        }
    }

    static Job currentJob() {
        return current;
    }

    static void cancelCurrent() {
        cancelRequested = true;
    }

    /** Starts the pull on a worker thread; progress is polled via {@link #currentJob()}. */
    static synchronized Job start(String id, String deviceUrl, String token, TurkifyStorage storage) {
        Job existing = current;
        if (existing != null && "running".equals(existing.state)) return existing;
        cancelRequested = false;
        Job job = new Job(id, deviceUrl);
        current = job;
        Thread worker = new Thread(() -> run(job, deviceUrl, token, storage), "turkify-transfer");
        worker.setDaemon(true);
        worker.start();
        return job;
    }

    private static void run(Job job, String deviceUrl, String token, TurkifyStorage storage) {
        JSONArray remote = new JSONArray();
        try {
            remote = fetchRemoteTracks(deviceUrl, token);
            // The main device's hidden ids, read before the copy pass: hidden
            // tracks are neither copied nor shown, so both libraries agree.
            // Best-effort - a failure here only skips the exclusion; the merge
            // below reports it on the job.
            String libraryBody = fetchLibraryBodyOrNull(deviceUrl, token);
            Set<String> pcRemoved = parseRemovedIds(libraryBody);
            Set<String> local = localTrackNames(storage);
            JSONArray pending = new JSONArray();
            Set<String> seen = new HashSet<>();
            for (int index = 0; index < remote.length(); index++) {
                JSONObject track = remote.optJSONObject(index);
                if (track == null) continue;
                String name = BridgeRequestValidator.safePulledAudioFileName(track.optString("fileName", ""));
                if (name == null) continue;
                String key = name.toLowerCase(Locale.ROOT);
                if (local.contains(key) || seen.contains(key)) continue;
                if (isPcHidden(track, pcRemoved)) continue;
                seen.add(key);
                pending.put(track);
            }
            job.skipped = remote.length() - pending.length();
            job.total = pending.length();

            for (int index = 0; index < pending.length(); index++) {
                if (cancelRequested) break;
                JSONObject track = pending.optJSONObject(index);
                if (track == null) continue;
                String fileName = BridgeRequestValidator.safePulledAudioFileName(track.optString("fileName", ""));
                if (fileName == null) continue;
                job.currentFile = track.optString("title", fileName);
                try {
                    copyOne(deviceUrl, token, fileName, storage);
                    job.copied += 1;
                } catch (Exception error) {
                    if (cancelRequested) break;
                    // One bad track must not end the whole transfer.
                    job.failed += 1;
                }
            }
            if (cancelRequested) {
                job.state = "cancelled";
            } else {
                // The sync pass runs BEFORE "done" is published: the settings
                // UI announces the finished job to the library hooks, and that
                // announcement must observe the merged lists, not the
                // pre-merge file. Its failure still keeps finished audio.
                try {
                    pullExtras(job, deviceUrl, token, storage, remote, libraryBody);
                } catch (Exception error) {
                    if (job.syncError == null) {
                        job.syncError = error.getMessage() == null
                                ? error.getClass().getSimpleName()
                                : error.getMessage();
                    }
                }
                job.state = "done";
            }
        } catch (Exception error) {
            job.state = cancelRequested ? "cancelled" : "error";
            job.error = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
        }

        job.currentFile = null;
        job.finishedAt = System.currentTimeMillis();
    }

    /** Reads the main device's track list; anything unusable is dropped. */
    private static JSONArray fetchRemoteTracks(String deviceUrl, String token) throws Exception {
        HttpURLConnection connection = openConnection(deviceUrl + "/api/media/list", token);
        int status = connection.getResponseCode();
        if (status == 403) {
            connection.disconnect();
            throw new IOException("Ana cihaz reddetti. Cihazi eslesme adresiyle yeniden ekle.");
        }
        String body = readBody(connection);
        connection.disconnect();
        if (status < 200 || status >= 300) {
            throw new IOException("Ana cihaz listeyi vermedi (HTTP " + status + ").");
        }
        try {
            return new JSONArray(body);
        } catch (JSONException error) {
            throw new IOException("Ana cihaz beklenmeyen bir liste dondu.");
        }
    }

    /**
     * Copies one file down. Streams to a temporary name and renames on
     * success, so an interrupted transfer never leaves a half track that
     * looks playable.
     */
    private static void copyOne(String deviceUrl, String token, String fileName, TurkifyStorage storage) throws Exception {
        HttpURLConnection connection = openConnection(
                deviceUrl + "/api/media?f=" + urlEncode(fileName),
                token);
        try {
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) throw new IOException("HTTP " + status);
            long declared = connection.getContentLengthLong();
            if (declared > MAX_FILE_BYTES) throw new IOException("Dosya cok buyuk.");

            File target = storage.safeChild(fileName);
            if (target == null) throw new IOException("Gecersiz dosya adi.");
            File temporary = new File(target.getParentFile(), target.getName() + ".part-" + android.os.Process.myPid());
            try {
                long written = 0;
                byte[] buffer = new byte[32 * 1024];
                try (InputStream input = connection.getInputStream();
                     java.io.FileOutputStream output = new java.io.FileOutputStream(temporary)) {
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        if (cancelRequested) throw new IOException("Iptal edildi.");
                        written += count;
                        if (written > MAX_FILE_BYTES) throw new IOException("Dosya cok buyuk.");
                        output.write(buffer, 0, count);
                    }
                }
                if (written == 0) throw new IOException("Bos dosya.");
                try {
                    Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                } catch (IOException atomicMoveError) {
                    Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
                }
            } catch (Exception error) {
                // An interrupted copy never stays behind as a playable-looking file.
                temporary.delete();
                throw error;
            }
        } finally {
            connection.disconnect();
        }
    }

    /**
     * Second pass once the audio is down: label every present track with the
     * main device's record and cover, then merge the main device's library
     * state (likes, playlists) into the phone's.
     */
    private static void pullExtras(Job job, String deviceUrl, String token, TurkifyStorage storage,
            JSONArray remote, String libraryBody) throws Exception {
        // Shared settings (keys, format, eq) ride along when the main device
        // staged them; absent staging is the normal case and stays silent.
        TurkifySettingsPullResult settings = pullSettings(deviceUrl, token, storage);
        job.settingsState = settings.state;
        job.settingsError = settings.error;
        job.historyEntries = settings.historyEntries;

        // Track ids that relabeling changes, "download-<old>" -> "download-<new>",
        // so the phone's existing likes keep pointing at the same music.
        JSONObject mapping = new JSONObject();
        JSONObject metadata = storage.metaSnapshot();

        for (int index = 0; index < remote.length(); index++) {
            if (cancelRequested) return;
            JSONObject track = remote.optJSONObject(index);
            if (track == null) continue;
            String fileName = BridgeRequestValidator.safePulledAudioFileName(track.optString("fileName", ""));
            if (fileName == null) continue;
            File audio = storage.safeChild(fileName);
            if (audio == null || !audio.isFile()) continue;

            try {
                relabelOne(job, deviceUrl, token, storage, metadata, mapping, track, fileName);
            } catch (Exception error) {
                // One broken record must not kill the merge of everything
                // else; the first cause is kept for the job report.
                if (job.syncError == null) {
                    String detail = error.getMessage() == null
                            ? error.getClass().getSimpleName()
                            : error.getMessage();
                    job.syncError = "Bazi parca kayitlari yazilamadi (" + detail + ").";
                }
            }
        }

        if (!cancelRequested) {
            try {
                mergeLibrary(job, deviceUrl, token, storage, mapping, remote, libraryBody);
            } catch (Exception error) {
                if (job.syncError == null) {
                    String detail = error.getMessage() == null
                            ? error.getClass().getSimpleName()
                            : error.getMessage();
                    job.syncError = "Listeler birlestirilemedi (" + detail + ").";
                }
            }
        }
    }

    /** Labels one present track with the main device's record and cover. */
    private static void relabelOne(Job job, String deviceUrl, String token, TurkifyStorage storage,
            JSONObject metadata, JSONObject mapping, JSONObject track, String fileName) throws Exception {
        // Cover: keep an already-present image, fetch a missing one, and
        // only then let the record reference it.
        String coverFile = safeImageName(track.optString("coverFile", ""));
        if (coverFile != null) {
            File cover = storage.safeChild(coverFile);
            if (cover == null || !cover.isFile()) {
                if (pullCover(deviceUrl, token, coverFile, storage)) {
                    job.coversPulled += 1;
                } else {
                    coverFile = null;
                }
            }
        }

        JSONObject existing = metadata.optJSONObject(fileName);
        String oldLibraryId = existing == null ? null : existing.optString("libraryId", "");
        String libraryId = validId(track.optString("libraryId", ""))
                ? track.optString("libraryId")
                : validId(oldLibraryId) ? oldLibraryId : null;
        if (libraryId == null) libraryId = UUID.randomUUID().toString();
        if (validId(oldLibraryId) && !oldLibraryId.equals(libraryId)) {
            mapping.put("download-" + oldLibraryId, "download-" + libraryId);
        }

        JSONObject meta = new JSONObject();
        String stem = fileName.substring(0, fileName.lastIndexOf('.'));
        meta.put("title", orStem(track.optString("title", ""), stem));
        meta.put("artist", track.optString("artist", ""));
        meta.put("album", track.optString("album", ""));
        meta.put("duration", track.optDouble("duration", 0));
        String externalId = track.optString("externalId", "");
        if (externalId.startsWith("youtube-") || externalId.startsWith("spotify-")) {
            meta.put("origin", externalId.startsWith("youtube-") ? "youtube" : "spotify");
            meta.put("externalId", externalId);
        }
        meta.put("libraryId", libraryId);
        if (coverFile != null) meta.put("coverFile", coverFile);

        boolean unchanged = false;
        if (existing != null) {
            // Android's org.json has no similar(); both objects are built
            // with the same key order, so a string compare is enough.
            JSONObject compare = new JSONObject(existing.toString());
            compare.remove("updatedAt");
            unchanged = compare.toString().equals(meta.toString());
        }
        if (!unchanged) {
            storage.writeMetaEntry(fileName, meta);
            metadata.put(fileName, meta);
        }
    }

    /**
     * Pulls the settings bundle the main device staged for transfer (API
     * keys, audio format, eq, remix defaults). Validated field by field;
     * anything malformed is dropped, an empty bundle is not stored, and a
     * missing staging is simply skipped. The web layer adopts only its own
     * blanks, so nothing set on the phone is ever overwritten here.
     */
    private static TurkifySettingsPullResult pullSettings(
            String deviceUrl,
            String token,
            TurkifyStorage storage) {
        HttpURLConnection connection = null;
        try {
            connection = openConnection(deviceUrl + "/api/device-keys", token);
            int status = connection.getResponseCode();
            String body = readBody(connection);
            if (status < 200 || status >= 300) {
                return TurkifySettingsPullResult.error(
                        "API ve gecmis paketi alinamadi (HTTP " + status + ").");
            }
            JSONObject bundle = new JSONObject(body).optJSONObject("bundle");
            if (bundle == null) {
                return TurkifySettingsPullResult.notStaged();
            }
            JSONObject cleaned = cleanSharedBundle(bundle);
            JSONObject history = cleaned.optJSONObject("history");
            if (cleaned.length() == 0) {
                return TurkifySettingsPullResult.error("Paylasilan API ve gecmis paketi gecersiz veya bos.");
            }
            storage.writeSharedSettings(cleaned);
            return TurkifySettingsPullResult.pulled(history == null ? 0 : history.length());
        } catch (Exception error) {
            String detail = error.getMessage() == null
                    ? error.getClass().getSimpleName()
                    : error.getMessage();
            return TurkifySettingsPullResult.error("API ve gecmis paketi islenemedi: " + detail);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static JSONObject cleanSharedBundle(JSONObject bundle) throws JSONException {
        JSONObject out = new JSONObject();
        JSONObject spotify = bundle.optJSONObject("spotify");
        if (spotify != null) {
            String id = spotify.optString("clientId", "").trim();
            String secret = spotify.optString("clientSecret", "").trim();
            if (id.matches("(?i)[0-9a-f]{32}") && secret.length() >= 16) {
                out.put("spotify", new JSONObject().put("clientId", id).put("clientSecret", secret));
            }
        }
        JSONObject youtube = bundle.optJSONObject("youtube");
        if (youtube != null) {
            String key = youtube.optString("apiKey", "").trim();
            if (key.matches("AIza[0-9A-Za-z_-]{35}")) {
                out.put("youtube", new JSONObject().put("apiKey", key));
            }
        }
        String format = bundle.optString("audioFormat", "");
        if ("aac".equals(format) || "opus".equals(format)) out.put("audioFormat", format);
        JSONArray eq = bundle.optJSONArray("eq");
        if (eq != null && eq.length() == 8) {
            JSONArray clean = new JSONArray();
            boolean ok = true;
            for (int index = 0; index < 8; index++) {
                double value = eq.optDouble(index, Double.NaN);
                if (Double.isNaN(value) || value < -20 || value > 20) {
                    ok = false;
                    break;
                }
                clean.put(value);
            }
            if (ok) out.put("eq", clean);
        }
        JSONObject remix = bundle.optJSONObject("remix");
        if (remix != null) {
            double speed = remix.optDouble("speed", Double.NaN);
            double reverb = remix.optDouble("reverb", Double.NaN);
            double bass = remix.optDouble("bass", Double.NaN);
            if (!Double.isNaN(speed) && !Double.isNaN(reverb) && !Double.isNaN(bass)
                    && speed >= 0.5 && speed <= 1.5
                    && reverb >= 0 && reverb <= 1 && bass >= 0 && bass <= 1) {
                out.put("remix", new JSONObject()
                        .put("speed", speed).put("reverb", reverb).put("bass", bass));
            }
        }
        JSONObject history = bundle.optJSONObject("history");
        if (history != null) {
            JSONObject clean = cleanHistory(history);
            if (clean.length() > 0) out.put("history", clean);
        }
        JSONObject trackRemix = bundle.optJSONObject("trackRemix");
        if (trackRemix != null) {
            JSONObject clean = cleanTrackRemix(trackRemix);
            if (clean.length() > 0) out.put("trackRemix", clean);
        }
        return out;
    }

    /**
     * Per-track remix entries validated and capped; defaults drop out. The
     * web layer adopts only its own blanks, so nothing set on the phone is
     * ever overwritten here.
     */
    static JSONObject cleanTrackRemix(JSONObject trackRemix) throws JSONException {
        JSONObject out = new JSONObject();
        Iterator<String> keys = trackRemix.keys();
        while (keys.hasNext()) {
            String id = keys.next();
            if (id == null || id.isEmpty() || id.length() > MAX_ID_LENGTH || id.startsWith("blob:")) continue;
            JSONObject record = trackRemix.optJSONObject(id);
            if (record == null) continue;
            double speed = record.optDouble("speed", Double.NaN);
            double reverb = record.optDouble("reverb", Double.NaN);
            double bass = record.optDouble("bass", Double.NaN);
            if (Double.isNaN(speed) || Double.isNaN(reverb) || Double.isNaN(bass)
                    || Double.isInfinite(speed) || Double.isInfinite(reverb) || Double.isInfinite(bass)) continue;
            boolean isDefault = speed == 1.0 && reverb == 0.0 && bass == 0.0;
            if (isDefault) continue;
            out.put(id, new JSONObject()
                    .put("speed", speed).put("reverb", reverb).put("bass", bass));
            if (out.length() >= MAX_HISTORY_ENTRIES) break;
        }
        return out;
    }

    /** History entries validated and capped; the web layer merges them idempotently. */
    private static JSONObject cleanHistory(JSONObject history) throws JSONException {
        List<JSONObject> entries = new ArrayList<>();
        for (Iterator<String> keys = history.keys(); keys.hasNext(); ) {
            String id = keys.next();
            if (id == null || id.isEmpty() || id.length() > MAX_ID_LENGTH || id.startsWith("blob:")) continue;
            JSONObject record = history.optJSONObject(id);
            if (record == null) continue;
            int count = record.optInt("count", -1);
            double lastPlayed = record.optDouble("lastPlayed", Double.NaN);
            if (count < 0 || Double.isNaN(lastPlayed) || Double.isInfinite(lastPlayed)) continue;
            entries.add(new JSONObject().put("id", id).put("count", count).put("lastPlayed", lastPlayed));
        }
        entries.sort((a, b) -> {
            int byCount = Integer.compare(b.optInt("count"), a.optInt("count"));
            if (byCount != 0) return byCount;
            return Double.compare(b.optDouble("lastPlayed"), a.optDouble("lastPlayed"));
        });
        JSONObject out = new JSONObject();
        for (int index = 0; index < entries.size() && index < MAX_HISTORY_ENTRIES; index++) {
            JSONObject entry = entries.get(index);
            out.put(entry.optString("id"), new JSONObject()
                    .put("count", entry.optInt("count"))
                    .put("lastPlayed", entry.optDouble("lastPlayed")));
        }
        return out;
    }

    /**
     * Union-merges the main device's library state into the phone's file.
     * Likes and saved external tracks are plain id unions; local entries come
     * first so the user's own ordering wins. Playlists merge by id or name: an
     * existing playlist gains the remote tracks it is missing, a remote-only
     * playlist is adopted whole.
     *
     * Removals are owned by the main device for its own tracks: the phone
     * keeps its own non-PC removals (catalog hides, external ids) and adopts
     * the main device's current list for everything the main device tracks.
     * A stale pre-v6 entry - a removal for a file the main device no longer
     * hides - drops out here instead of hiding music forever.
     */
    private static void mergeLibrary(Job job, String deviceUrl, String token, TurkifyStorage storage,
            JSONObject mapping, JSONArray remote, String libraryBody) throws Exception {
        if (libraryBody == null) libraryBody = fetchLibraryBodyOrNull(deviceUrl, token);
        if (libraryBody == null) {
            job.syncError = "Listeler alinamadi. Sarkilar duruyor.";
            return;
        }
        JSONObject remoteState;
        try {
            remoteState = new JSONObject(libraryBody).optJSONObject("state");
        } catch (JSONException error) {
            remoteState = null;
        }
        if (remoteState == null) {
            job.syncError = "Ana cihaz liste vermedi. Sarkilar duruyor.";
            return;
        }

        JSONObject local = storage.libraryStateOrNull();
        JSONArray localLiked = local == null ? null : local.optJSONArray("likedIds");
        JSONArray remoteLiked = remoteState.optJSONArray("likedIds");

        JSONObject state = new JSONObject();
        state.put("likedIds", mergeIdLists(localLiked, remoteLiked, mapping, MAX_LIKED_IDS));
        state.put("removedTrackIds", mergeRemovals(
                local == null ? null : local.optJSONArray("removedTrackIds"),
                remoteState.optJSONArray("removedTrackIds"),
                mapping,
                pcLibraryIds(remote)));
        state.put("externalTracks", mergeExternalTracks(
                local == null ? null : local.optJSONArray("externalTracks"),
                remoteState.optJSONArray("externalTracks")));

        JSONArray merged = mergePlaylists(
                local == null ? null : local.optJSONArray("playlists"),
                remoteState.optJSONArray("playlists"),
                mapping);
        state.put("playlists", merged);

        storage.writeLibrary(new JSONObject().put("state", state).toString());
        job.libraryMerged = true;
    }

    /**
     * Removal merge with a clear owner: the main device owns removals for the
     * tracks it tracks. The phone keeps its own removals for everything else
     * (catalog hides, external ids) and adopts the main device's current list
     * for the rest. A stale pre-v6 entry - main-device-tracked but no longer
     * hidden there - drops out instead of hiding music forever.
     */
    private static JSONArray mergeRemovals(JSONArray local, JSONArray remote, JSONObject mapping,
            Set<String> pcLibraryIds) throws JSONException {
        JSONArray keptLocal = new JSONArray();
        if (local != null) {
            for (int index = 0; index < local.length(); index++) {
                String id = local.optString(index, "").trim();
                if (id.isEmpty() || id.length() > MAX_ID_LENGTH) continue;
                if (id.startsWith("download-") && pcLibraryIds.contains(id.substring("download-".length()))) {
                    continue;
                }
                keptLocal.put(id);
            }
        }
        return mergeIdLists(keptLocal, remote, mapping, MAX_REMOVED_IDS);
    }

    /** Best-effort read of the main device's library body; null when unreachable. */
    private static String fetchLibraryBodyOrNull(String deviceUrl, String token) {
        try {
            HttpURLConnection connection = openConnection(deviceUrl + "/api/library", token);
            int status = connection.getResponseCode();
            String body = readBody(connection);
            connection.disconnect();
            if (status < 200 || status >= 300) return null;
            return body;
        } catch (Exception error) {
            return null;
        }
    }

    /** The main device's current removal ids (download-... and otherwise). */
    private static Set<String> parseRemovedIds(String libraryBody) {
        Set<String> ids = new HashSet<>();
        if (libraryBody == null) return ids;
        try {
            JSONObject state = new JSONObject(libraryBody).optJSONObject("state");
            if (state == null) return ids;
            JSONArray removed = state.optJSONArray("removedTrackIds");
            if (removed == null) return ids;
            for (int index = 0; index < removed.length(); index++) {
                String id = removed.optString(index, "").trim();
                if (!id.isEmpty() && id.length() <= MAX_ID_LENGTH) ids.add(id);
            }
        } catch (JSONException ignored) {
            // Unparseable body means no exclusion; the merge reports it.
        }
        return ids;
    }

    /** Whether this remote track is hidden on the main device. */
    private static boolean isPcHidden(JSONObject track, Set<String> pcRemoved) {
        String libraryId = track.optString("libraryId", "");
        return validId(libraryId) && pcRemoved.contains("download-" + libraryId);
    }

    /** The libraryIds the main device currently tracks (its physical files). */
    private static Set<String> pcLibraryIds(JSONArray remote) {
        Set<String> ids = new HashSet<>();
        if (remote == null) return ids;
        for (int index = 0; index < remote.length(); index++) {
            JSONObject track = remote.optJSONObject(index);
            if (track == null) continue;
            String libraryId = track.optString("libraryId", "");
            if (validId(libraryId)) ids.add(libraryId);
        }
        return ids;
    }

    private static JSONArray mergeIdLists(JSONArray local, JSONArray remote, JSONObject mapping, int cap) throws JSONException {        JSONArray out = new JSONArray();
        Set<String> seen = new HashSet<>();
        appendIds(out, seen, local, mapping, cap);
        appendIds(out, seen, remote, null, cap);
        return out;
    }

    private static void appendIds(JSONArray out, Set<String> seen, JSONArray ids, JSONObject mapping, int cap) throws JSONException {
        if (ids == null) return;
        for (int index = 0; index < ids.length() && out.length() < cap; index++) {
            String id = ids.optString(index, "").trim();
            if (id.isEmpty() || id.length() > MAX_ID_LENGTH || id.startsWith("blob:")) continue;
            if (mapping != null && mapping.has(id)) id = mapping.optString(id);
            if (seen.contains(id)) continue;
            seen.add(id);
            out.put(id);
        }
    }

    /** External tracks are cached search cards: local ones stay, unseen remote ones join. */
    private static JSONArray mergeExternalTracks(JSONArray local, JSONArray remote) throws JSONException {
        JSONArray out = new JSONArray();
        Set<String> seen = new HashSet<>();
        appendExternal(out, seen, local);
        appendExternal(out, seen, remote);
        return out;
    }

    private static void appendExternal(JSONArray out, Set<String> seen, JSONArray tracks) throws JSONException {
        if (tracks == null) return;
        for (int index = 0; index < tracks.length() && out.length() < MAX_EXTERNAL_TRACKS; index++) {
            JSONObject track = tracks.optJSONObject(index);
            if (track == null) continue;
            String key = track.optString("source", "") + "|" + track.optString("id", "");
            if (key.equals("|") || seen.contains(key)) continue;
            seen.add(key);
            out.put(track);
        }
    }

    private static JSONArray mergePlaylists(JSONArray local, JSONArray remote, JSONObject mapping) throws JSONException {
        ArrayList<JSONObject> merged = new ArrayList<>();
        if (local != null) {
            for (int index = 0; index < local.length() && merged.size() < MAX_PLAYLISTS; index++) {
                JSONObject playlist = local.optJSONObject(index);
                if (playlist == null || !isShapedPlaylist(playlist)) continue;
                merged.add(playlist);
            }
        }
        if (remote != null) {
            for (int index = 0; index < remote.length() && merged.size() < MAX_PLAYLISTS; index++) {
                JSONObject playlist = remote.optJSONObject(index);
                if (playlist == null || !isShapedPlaylist(playlist)) continue;

                JSONObject target = null;
                for (JSONObject candidate : merged) {
                    if (candidate.optString("id").equals(playlist.optString("id"))
                            || candidate.optString("name").equals(playlist.optString("name"))) {
                        target = candidate;
                        break;
                    }
                }
                if (target == null) {
                    merged.add(playlist);
                    continue;
                }
                // Same list on both sides: the phone's tracks stay, the main
                // device's unseen ones join at the end.
                JSONArray trackIds = target.optJSONArray("trackIds");
                if (trackIds == null) {
                    trackIds = new JSONArray();
                    target.put("trackIds", trackIds);
                }
                appendIds(trackIds, toSeenSet(trackIds), playlist.optJSONArray("trackIds"), null, MAX_TRACK_IDS_PER_PLAYLIST);
            }
        }
        JSONArray out = new JSONArray();
        for (JSONObject playlist : merged) out.put(playlist);
        return out;
    }

    /** Sanity shape for a playlist; deeper cleaning already happened on the main device. */
    private static boolean isShapedPlaylist(JSONObject playlist) {
        String id = playlist.optString("id", "");
        String name = playlist.optString("name", "").trim();
        return !id.isEmpty() && id.length() <= MAX_ID_LENGTH
                && !name.isEmpty() && name.length() <= 60
                && playlist.optJSONArray("trackIds") != null
                && playlist.has("createdAt");
    }

    private static Set<String> toSeenSet(JSONArray ids) throws JSONException {
        Set<String> seen = new HashSet<>();
        for (int index = 0; index < ids.length(); index++) {
            String id = ids.optString(index, "");
            if (!id.isEmpty()) seen.add(id);
        }
        return seen;
    }

    private static String orStem(String title, String stem) {
        String trimmed = title.trim();
        return trimmed.isEmpty() ? stem : trimmed;
    }

    /** Plain image file name only: covers land in Musics next to the audio. */
    static String safeImageName(String input) {
        if (input == null) return null;
        String trimmed = input.trim();
        if (trimmed.isEmpty() || trimmed.length() > 255) return null;
        if (trimmed.startsWith(".") || trimmed.contains("/") || trimmed.contains("\\")) return null;
        int dot = trimmed.lastIndexOf('.');
        if (dot <= 0) return null;
        String ext = trimmed.substring(dot).toLowerCase(Locale.ROOT);
        if (!Arrays.asList(".jpg", ".jpeg", ".png", ".webp").contains(ext)) return null;
        return trimmed;
    }

    static boolean validId(String input) {
        return input != null && !input.isEmpty() && input.length() <= 64 && input.matches("[A-Za-z0-9_-]+");
    }

    private static boolean pullCover(String deviceUrl, String token, String coverFile, TurkifyStorage storage) {
        try {
            File target = storage.safeChild(coverFile);
            if (target == null) return false;
            HttpURLConnection connection = openConnection(deviceUrl + "/api/media?f=" + urlEncode(coverFile), token);
            try {
                int status = connection.getResponseCode();
                if (status < 200 || status >= 300) return false;
                long declared = connection.getContentLengthLong();
                if (declared > MAX_COVER_BYTES) return false;
                File temporary = new File(target.getParentFile(), target.getName() + ".part-" + android.os.Process.myPid());
                try {
                    long written = 0;
                    byte[] buffer = new byte[16 * 1024];
                    try (InputStream input = connection.getInputStream();
                         java.io.FileOutputStream output = new java.io.FileOutputStream(temporary)) {
                        int count;
                        while ((count = input.read(buffer)) != -1) {
                            written += count;
                            if (written > MAX_COVER_BYTES) throw new IOException("Kapak cok buyuk.");
                            output.write(buffer, 0, count);
                        }
                    }
                    if (written == 0) throw new IOException("Bos kapak.");
                    Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
                    return true;
                } catch (Exception error) {
                    temporary.delete();
                    return false;
                }
            } finally {
                connection.disconnect();
            }
        } catch (Exception error) {
            return false;
        }
    }

    /**
     * Lowercased audio names already on this device, so the same track is
     * not fetched twice. Covers, bookkeeping files and interrupted copies
     * are excluded: comparing them against audio names only adds noise, and
     * the pending check lowercases its side too.
     */
    private static Set<String> localTrackNames(TurkifyStorage storage) {
        Set<String> names = new HashSet<>();
        File[] entries = storage.musicDirectory().listFiles();
        if (entries == null) return names;
        for (File entry : entries) {
            if (!entry.isFile() || entry.getName().startsWith(".")) continue;
            String lowered = entry.getName().toLowerCase(Locale.ROOT);
            int dot = lowered.lastIndexOf('.');
            if (dot <= 0) continue;
            if (!BridgeRequestValidator.isAudioExtension(lowered.substring(dot))) continue;
            names.add(lowered);
        }
        return names;
    }

    /** Quick reachability probe; any HTTP reply counts as online. No token attached. */
    static boolean probe(String deviceUrl) {
        try {
            HttpURLConnection connection = openConnection(deviceUrl + "/api/server", null);
            connection.setConnectTimeout(PROBE_TIMEOUT_MS);
            connection.setReadTimeout(PROBE_TIMEOUT_MS);
            int status = connection.getResponseCode();
            connection.disconnect();
            return status >= 0;
        } catch (Exception error) {
            return false;
        }
    }

    /**
     * The single place outbound traffic to a registered device is opened.
     * Enforces the cleartext policy before anything (including the token)
     * touches the wire, and never follows redirects.
     */
    private static HttpURLConnection openConnection(String spec, String token) throws Exception {
        URL url = new URL(spec);
        boolean secure = "https".equals(url.getProtocol());
        if (!secure && !isTrustworthyCleartextHost(url.getHost())) {
            throw new IOException("Genel adrese şifreli olmayan bağlantı kullanılmaz. "
                    + "Cihazı Tailscale adresiyle (100.x.x.x) veya https ile ekleyin.");
        }
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
        connection.setReadTimeout(READ_TIMEOUT_MS);
        if (token != null) connection.setRequestProperty("Cookie", "turkify_lan=" + token);
        return connection;
    }

    private static String safeHost(String spec) {
        try {
            URL url = new URL(spec);
            return url.getHost() + (url.getPort() > 0 ? ":" + url.getPort() : "");
        } catch (Exception ignored) {
            return "invalid";
        }
    }

    /**
     * Cleartext is only ever allowed to addresses that stay inside a trusted
     * network: loopback, the RFC1918 private ranges and Tailscale's CGNAT
     * block (100.64.0.0/10, whose traffic WireGuard encrypts anyway). Public
     * hosts must use https. Hostnames are refused over http on purpose - a
     * name could resolve to anything, on any network.
     */
    static boolean isTrustworthyCleartextHost(String host) {
        if (host == null) return false;
        String literal = host.startsWith("[") && host.endsWith("]")
                ? host.substring(1, host.length() - 1)
                : host;
        if ("::1".equals(literal) || "localhost".equalsIgnoreCase(literal)) return true;
        String[] parts = literal.split("\\.");
        if (parts.length != 4) return false;
        int[] octets = new int[4];
        for (int index = 0; index < 4; index++) {
            try {
                octets[index] = Integer.parseInt(parts[index]);
            } catch (NumberFormatException error) {
                return false;
            }
            if (octets[index] < 0 || octets[index] > 255) return false;
        }
        if (octets[0] == 127) return true;
        if (octets[0] == 10) return true;
        if (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31) return true;
        if (octets[0] == 192 && octets[1] == 168) return true;
        // Tailscale: 100.64.0.0 - 100.127.255.255.
        if (octets[0] == 100 && octets[1] >= 64 && octets[1] <= 127) return true;
        return false;
    }

    private static String readBody(HttpURLConnection connection) throws IOException {
        InputStream stream = connection.getResponseCode() >= 400
                ? connection.getErrorStream()
                : connection.getInputStream();
        if (stream == null) return "";
        java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[16 * 1024];
        int count;
        try (InputStream input = stream) {
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
        }
        return output.toString("UTF-8");
    }

    private static String urlEncode(String value) {
        return java.net.URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    static JSONObject jsonError(String message) {
        try {
            return new JSONObject().put("error", message);
        } catch (JSONException impossible) {
            return new JSONObject();
        }
    }
}
