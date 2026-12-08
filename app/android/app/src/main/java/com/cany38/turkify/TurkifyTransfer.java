package com.cany38.turkify;

import android.content.Context;
import android.net.wifi.WifiManager;
import android.os.PowerManager;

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
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;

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
    /** Videos run far larger than songs; the desktop puller allows the same. */
    static final long MAX_VIDEO_FILE_BYTES = 4096L * 1024 * 1024;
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
    /** Marks a file that is still being written; never an audio extension. */
    static final String PART_SUFFIX = ".part-";
    /** Exactly what the staging name writes, anchored to the end of the file name. */
    static final Pattern PARTIAL_NAME = Pattern.compile(
            "\\.part-\\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
            Pattern.CASE_INSENSITIVE);
    /**
     * How many copies in a row may fail before the whole transfer gives up.
     *
     * A single unreadable track must not end a thousand-song run, so one
     * failure is never fatal. Five in a row is well past any plausible run of
     * individually broken files.
     */
    private static final int MAX_CONSECUTIVE_FAILURES = 5;

    /** `youtube-`/`spotify-` only; anything else is not an id we know. Package-visible for tests. */
    static String normalizeExternalId(String input) {
        if (input == null) return null;
        String trimmed = input.trim();
        if (trimmed.isEmpty() || trimmed.length() > 200) return null;
        if (!trimmed.matches("^(youtube|spotify)-[A-Za-z0-9_.-]{1,160}$")) return null;
        return trimmed;
    }

    /** Local externalIds present in the metadata snapshot. Package-visible for tests. */
    static Set<String> localExternalIds(JSONObject metadata) {
        Set<String> ids = new HashSet<>();
        if (metadata == null) return ids;
        for (Iterator<String> keys = metadata.keys(); keys.hasNext(); ) {
            String file = keys.next();
            JSONObject entry = metadata.optJSONObject(file);
            if (entry == null) continue;
            String ext = normalizeExternalId(entry.optString("externalId", ""));
            if (ext != null) ids.add(ext);
        }
        return ids;
    }

    /** Local file holding this externalId, or null. Package-visible for tests. */
    static String findLocalFileByExternalId(JSONObject metadata, String externalId, Set<String> claimed) {
        if (metadata == null || externalId == null) return null;
        for (Iterator<String> keys = metadata.keys(); keys.hasNext(); ) {
            String file = keys.next();
            if (claimed != null && claimed.contains(file)) continue;
            JSONObject entry = metadata.optJSONObject(file);
            if (entry == null) continue;
            if (externalId.equals(normalizeExternalId(entry.optString("externalId", "")))) return file;
        }
        return null;
    }

    /** Claims a remote identity before filename fallback can skip its first occurrence. */
    static boolean shouldQueueRemoteTrack(String name, String externalId, boolean hidden,
            Set<String> localNames, Set<String> localExternalIds,
            Set<String> seenNames, Set<String> seenExternalIds) {
        if (hidden) return false;
        if (externalId != null) {
            if (localExternalIds.contains(externalId) || seenExternalIds.contains(externalId)) {
                return false;
            }
            seenExternalIds.add(externalId);
        }
        String key = name.toLowerCase(Locale.ROOT);
        if (localNames.contains(key) || seenNames.contains(key)) return false;
        seenNames.add(key);
        return true;
    }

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

    private static PowerManager.WakeLock wakeLock;
    private static WifiManager.WifiLock wifiLock;

    private static synchronized void acquireLocks(Context context) {
        if (context == null) return;
        try {
            PowerManager power = (PowerManager) context.getApplicationContext().getSystemService(Context.POWER_SERVICE);
            if (power != null && (wakeLock == null || !wakeLock.isHeld())) {
                wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Turkify:transfer");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(2 * 60 * 60 * 1000L); // 2 hours max
            }
        } catch (Exception ignored) {}

        try {
            WifiManager wifi = (WifiManager) context.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wifi != null && (wifiLock == null || !wifiLock.isHeld())) {
                wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "Turkify:transfer_wifi");
                wifiLock.setReferenceCounted(false);
                wifiLock.acquire();
            }
        } catch (Exception ignored) {}
    }

    private static synchronized void releaseLocks() {
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (RuntimeException ignored) {}
            wakeLock = null;
        }
        if (wifiLock != null && wifiLock.isHeld()) {
            try { wifiLock.release(); } catch (RuntimeException ignored) {}
            wifiLock = null;
        }
    }

    static void cancelCurrent() {
        cancelRequested = true;
        releaseLocks();
    }

    /** Starts the pull on a worker thread; progress is polled via {@link #currentJob()}. */
    static synchronized Job start(String id, String deviceUrl, String token, TurkifyStorage storage) {
        return start(id, deviceUrl, token, storage, null);
    }

    static synchronized Job start(String id, String deviceUrl, String token, TurkifyStorage storage, Context context) {
        Job existing = current;
        if (existing != null && "running".equals(existing.state)) return existing;
        cancelRequested = false;
        Job job = new Job(id, deviceUrl);
        current = job;
        acquireLocks(context);
        Thread worker = new Thread(() -> {
            try {
                run(job, deviceUrl, token, storage);
            } finally {
                releaseLocks();
            }
        }, "turkify-transfer");
        worker.setDaemon(true);
        worker.start();
        return job;
    }

    private static void run(Job job, String deviceUrl, String token, TurkifyStorage storage) {
        JSONArray remote = new JSONArray();
        // Whatever an interrupted run left half-written goes first, before a
        // byte of this one is fetched.
        sweepPartials(storage.musicDirectory());
        try {
            remote = fetchRemoteTracks(deviceUrl, token);
            // The main device's hidden ids, read before the copy pass: hidden
            // tracks are neither copied nor shown, so both libraries agree.
            // Best-effort - a failure here only skips the exclusion; the merge
            // below reports it on the job.
            String libraryBody = fetchLibraryBodyOrNull(deviceUrl, token);
            Set<String> pcRemoved = parseRemovedIds(libraryBody);
            Set<String> local = localTrackNames(storage);
            // Shared with the closing pass; read before the copy decision so the
            // externalId fallback (Windows title-artist vs APK random hex) works.
            JSONObject metadata = storage.metaSnapshot();
            Set<String> localExts = localExternalIds(metadata);
            JSONArray pending = new JSONArray();
            Set<String> seen = new HashSet<>();
            Set<String> seenExternal = new HashSet<>();
            for (int index = 0; index < remote.length(); index++) {
                JSONObject track = remote.optJSONObject(index);
                if (track == null) continue;
                String name = BridgeRequestValidator.safePulledAudioFileName(track.optString("fileName", ""));
                if (name == null) continue;
                String ext = normalizeExternalId(track.optString("externalId", ""));
                if (!shouldQueueRemoteTrack(name, ext, isPcHidden(track, pcRemoved),
                        local, localExts, seen, seenExternal)) continue;
                pending.put(track);
            }
            job.skipped = remote.length() - pending.length();
            job.total = pending.length();

            // Shared with the closing pass, which compares against these very
            // records; a separate snapshot would make it rewrite every file.
            JSONObject mapping = new JSONObject();
            // Reset by every success: what matters is failures in a row, not
            // the total, so a few bad files spread through a big run is fine.
            int consecutiveFailures = 0;

            for (int index = 0; index < pending.length(); index++) {
                if (cancelRequested) break;
                JSONObject track = pending.optJSONObject(index);
                if (track == null) continue;
                String fileName = BridgeRequestValidator.safePulledAudioFileName(track.optString("fileName", ""));
                if (fileName == null) continue;
                job.currentFile = track.optString("title", fileName);
                try {
                    File target = storage.safeChild(fileName);
                    if (target == null) throw new IOException("Gecersiz dosya adi.");
                    File staged = downloadToTemp(deviceUrl, token, fileName, storage);
                    try {
                        // Cover and record before the move: the move is what
                        // publishes the track, so by the time the library can
                        // see it, it is already titled and has its art.
                        // Not caught: a record or a cover that could not be
                        // written means this track is not ready, so it is not
                        // published at all. The staged audio is dropped below
                        // and the next run fetches the whole thing again -
                        // better than a song that is here but wrong for good.
                        relabelOne(job, deviceUrl, token, storage, metadata, mapping, track, fileName);
                        moveIntoPlace(staged, target);
                    } catch (Exception error) {
                        staged.delete();
                        throw error;
                    }
                    job.copied += 1;
                    consecutiveFailures = 0;
                } catch (Exception error) {
                    if (cancelRequested) break;
                    // One bad track must not end the whole transfer.
                    job.failed += 1;
                    consecutiveFailures += 1;

                    // But a source that has gone must end it now. Without
                    // this the run worked through every remaining song
                    // against a device that was no longer there - each
                    // attempt waiting out its own timeout - showing
                    // "copying" for hours and never saying what went wrong.
                    if (!probe(deviceUrl)) {
                        if (cancelRequested) break;
                        job.state = "error";
                        job.error = "Cihaz baglantisi koptu. " + job.copied
                                + " parca alindi, aktarim durduruldu.";
                        break;
                    }
                    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                        job.state = "error";
                        job.error = "Ust uste " + consecutiveFailures
                                + " parca alinamadi. " + job.copied
                                + " parca alindi, aktarim durduruldu.";
                        break;
                    }
                }
            }
            if (cancelRequested) {
                // The song being written when the user pressed stop is gone
                // already; this clears anything a torn read left over.
                sweepPartials(storage.musicDirectory());
                job.state = "cancelled";
            } else if ("error".equals(job.state)) {
                // The source went away mid-run. What arrived is sound and
                // stays; the closing pass needs a device to talk to, so it
                // is skipped rather than made to fail track by track.
                sweepPartials(storage.musicDirectory());
            } else {
                // The sync pass runs BEFORE "done" is published: the settings
                // UI announces the finished job to the library hooks, and that
                // announcement must observe the merged lists, not the
                // pre-merge file. Its failure still keeps finished audio.
                try {
                    pullExtras(job, deviceUrl, token, storage, remote, libraryBody, metadata, mapping);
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
     * Streams one file down to a staging name and returns it, still unnamed.
     *
     * The rename belongs to the caller, on purpose. A track becomes visible
     * to the library the instant a file in the Musics folder carries an audio
     * name, so the caller writes the cover and the record first and only then
     * moves the audio into place. Watching a long transfer therefore shows
     * finished tracks arriving one by one, each already titled - never a row
     * that is half a song, and never a row with no name waiting for a closing
     * pass to fix it.
     *
     * A run that dies mid-file leaves a `.part-` file behind. The library
     * skips it (the extension is not audio) and {@link #sweepPartials} clears
     * it before the next transfer starts.
     */
    private static File downloadToTemp(String deviceUrl, String token, String fileName, TurkifyStorage storage) throws Exception {
        HttpURLConnection connection = openConnection(
                deviceUrl + "/api/media?f=" + urlEncode(fileName),
                token);
        try {
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) throw httpError(connection, status);
            long limit = maxBytesFor(fileName);
            long declared = connection.getContentLengthLong();
            if (declared > limit) throw new IOException("Dosya cok buyuk.");

            File target = storage.safeChild(fileName);
            if (target == null) throw new IOException("Gecersiz dosya adi.");
            // Unique per attempt: a leftover from a killed run must never be
            // appended to or mistaken for this one's staging file.
            File temporary = new File(target.getParentFile(),
                    target.getName() + PART_SUFFIX + android.os.Process.myPid() + "-" + UUID.randomUUID());
            try {
                long written = 0;
                byte[] buffer = new byte[32 * 1024];
                try (InputStream input = connection.getInputStream();
                     java.io.FileOutputStream output = new java.io.FileOutputStream(temporary)) {
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        if (cancelRequested) throw new IOException("Iptal edildi.");
                        written += count;
                        if (written > limit) throw new IOException("Dosya cok buyuk.");
                        output.write(buffer, 0, count);
                    }
                    output.flush();
                } finally {
                    Arrays.fill(buffer, (byte) 0);
                }
                if (written == 0) throw new IOException("Bos dosya.");
                return temporary;
            } catch (Exception error) {
                // An interrupted copy never stays behind as a playable-looking file.
                temporary.delete();
                throw error;
            }
        } finally {
            connection.disconnect();
        }
    }

    /** Publishes a staged file under its real name; this is what makes it visible. */
    private static void moveIntoPlace(File staged, File target) throws IOException {
        try {
            Files.move(staged.toPath(), target.toPath(),
                    StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException atomicMoveError) {
            Files.move(staged.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    /**
     * Clears staging files an interrupted run left behind.
     *
     * A killed process cannot delete its own temporary, and a phone that was
     * rebooted mid-transfer keeps whatever bytes had landed. Nothing shows
     * them - the library only reads audio extensions - but they are dead
     * weight on a device where space is the reason the user is copying music
     * in the first place. Cleared at the start of every run rather than at
     * the end of the failed one, which by definition never got the chance.
     */
    static int sweepPartials(File musicDirectory) {
        File[] entries = musicDirectory.listFiles();
        if (entries == null) return 0;
        int removed = 0;
        for (File entry : entries) {
            if (!entry.isFile() || !PARTIAL_NAME.matcher(entry.getName()).find()) continue;
            if (entry.delete()) removed += 1;
        }
        return removed;
    }

    /** Keeps the first cause; later ones would only bury it. */
    private static void noteSyncError(Job job, String what, Exception error) {
        if (job.syncError != null) return;
        String detail = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
        job.syncError = what + " (" + detail + ").";
    }

    /**
     * Second pass once the audio is down: label every present track with the
     * main device's record and cover, then merge the main device's library
     * state (likes, playlists) into the phone's.
     */
    private static void pullExtras(Job job, String deviceUrl, String token, TurkifyStorage storage,
            JSONArray remote, String libraryBody, JSONObject metadata, JSONObject mapping) throws Exception {
        // Shared settings (keys, format, eq) ride along when the main device
        // staged them; absent staging is the normal case and stays silent.
        TurkifySettingsPullResult settings = pullSettings(deviceUrl, token, storage);
        job.settingsState = settings.state;
        job.settingsError = settings.error;
        job.historyEntries = settings.historyEntries;

        // `metadata` and `mapping` come from the copy pass, which already
        // labelled everything it pulled. What is left for this loop is the
        // tracks that were here before the transfer: their records still have
        // to follow the source, and `relabelOne` writes nothing when they
        // already match. `mapping` carries the id changes ("download-<old>"
        // -> "download-<new>") that keep this phone's likes pointing at the
        // same music.

        Set<String> claimed = new HashSet<>();
        for (int index = 0; index < remote.length(); index++) {
            if (cancelRequested) return;
            JSONObject track = remote.optJSONObject(index);
            if (track == null) continue;
            String fileName = BridgeRequestValidator.safePulledAudioFileName(track.optString("fileName", ""));
            if (fileName == null) continue;
            File audio = storage.safeChild(fileName);
            if (audio == null || !audio.isFile()) {
                // Cross-platform fallback: same song under another file name
                // (Windows title-artist vs APK random hex). Claim the local
                // file instead of leaving its id unmapped.
                String ext = normalizeExternalId(track.optString("externalId", ""));
                if (ext == null) continue;
                String localMatch = findLocalFileByExternalId(metadata, ext, claimed);
                if (localMatch == null) continue;
                File localAudio = storage.safeChild(localMatch);
                if (localAudio == null || !localAudio.isFile()) continue;
                fileName = localMatch;
                audio = localAudio;
            }
            if (claimed.contains(fileName)) continue;
            claimed.add(fileName);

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
                // A throw here is deliberate and travels up: the track is not
                // published, its staged audio is dropped and the next run
                // fetches song and cover together. Recording "no cover"
                // instead would look complete and never be retried.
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
        boolean idChanged = validId(oldLibraryId) && !oldLibraryId.equals(libraryId);

        JSONObject meta = new JSONObject();
        int dot = fileName.lastIndexOf('.');
        String stem = dot > 0 ? fileName.substring(0, dot) : fileName;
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
        // Earlier names and ids stay on the record: the page maps them to this
        // song, so remixes and play counts kept under an old id follow it.
        JSONArray previousNames = existing == null ? null : existing.optJSONArray("previousFileNames");
        if (previousNames != null && previousNames.length() > 0) meta.put("previousFileNames", previousNames);
        JSONArray previousIds = previousLibraryIds(existing, idChanged ? oldLibraryId : null, libraryId);
        if (previousIds.length() > 0) meta.put("previousLibraryIds", previousIds);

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
            // Recorded only once the new record is safely on disk. The other
            // order loses likes: the remap moves a like to the new id while
            // the record still carries the old one, so it points at a song
            // that does not exist under that name.
            if (idChanged) {
                mapping.put("download-" + oldLibraryId, "download-" + libraryId);
            }
        }
    }

    /** The record's former library ids plus the one it is giving up, oldest first, at most 50. */
    private static JSONArray previousLibraryIds(JSONObject existing, String dropped, String current) {
        java.util.LinkedHashSet<String> ids = new java.util.LinkedHashSet<>();
        JSONArray earlier = existing == null ? null : existing.optJSONArray("previousLibraryIds");
        if (earlier != null) {
            for (int index = 0; index < earlier.length(); index++) {
                String id = earlier.optString(index, "");
                if (validId(id)) ids.add(id);
            }
        }
        if (dropped != null && validId(dropped)) {
            ids.remove(dropped);
            ids.add(dropped);
        }
        ids.remove(current);
        List<String> ordered = new ArrayList<>(ids);
        JSONArray out = new JSONArray();
        for (String id : ordered.subList(Math.max(0, ordered.size() - 50), ordered.size())) out.put(id);
        return out;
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

    /** Package-visible: the phone's own settings staging validates through the same gate. */
    static JSONObject cleanSharedBundle(JSONObject bundle) throws JSONException {
        JSONObject out = new JSONObject();
        // Spotify keys from an older device are dropped: search needs none now.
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
        JSONObject yearly = cleanWrappedYearly(bundle.optJSONObject("wrappedYearly"));
        if (yearly != null) out.put("wrappedYearly", yearly);
        JSONObject ages = cleanWrappedAges(bundle.optJSONObject("wrappedAge"));
        if (ages != null) out.put("wrappedAge", ages);
        JSONObject meta = cleanWrappedMetaCache(bundle.optJSONObject("wrappedMetaCache"));
        if (meta != null) out.put("wrappedMetaCache", meta);
        return out;
    }

    private static boolean wrappedYear(String year) {
        if (year == null || year.length() != 4) return false;
        for (int index = 0; index < year.length(); index++) {
            if (!Character.isDigit(year.charAt(index))) return false;
        }
        return true;
    }

    private static double wrappedNumber(JSONObject record, String key) {
        double value = record.optDouble(key, Double.NaN);
        return Double.isNaN(value) || Double.isInfinite(value) || value < 0 ? 0 : value;
    }

    private static void putWrappedText(JSONObject source, JSONObject target, String key,
            int maxLength, boolean truncate) throws JSONException {
        String value = source.optString(key, "");
        if (truncate) value = value.trim();
        if (value.isEmpty() || (!truncate && value.length() > maxLength)) return;
        target.put(key, value.substring(0, Math.min(maxLength, value.length())));
    }

    private static JSONArray cleanWrappedBuckets(JSONArray source, int length) throws JSONException {
        JSONArray out = new JSONArray();
        for (int index = 0; index < length; index++) {
            double value = source == null ? 0 : source.optDouble(index, 0);
            if (Double.isNaN(value) || Double.isInfinite(value) || value < 0) value = 0;
            out.put(Math.round(value));
        }
        return out;
    }

    private static JSONObject cleanWrappedYearly(JSONObject yearly) throws JSONException {
        if (yearly == null) return null;
        List<String> years = new ArrayList<>();
        for (Iterator<String> keys = yearly.keys(); keys.hasNext(); ) {
            String year = keys.next();
            if (wrappedYear(year) && yearly.optJSONObject(year) != null) years.add(year);
        }
        years.sort(Collections.reverseOrder());
        JSONObject out = new JSONObject();
        for (String year : years.subList(0, Math.min(10, years.size()))) {
            JSONObject record = yearly.optJSONObject(year);
            List<JSONObject> tracks = new ArrayList<>();
            JSONObject sourceTracks = record.optJSONObject("tracks");
            if (sourceTracks != null) {
                for (Iterator<String> keys = sourceTracks.keys(); keys.hasNext(); ) {
                    String id = keys.next();
                    if (id == null || id.isEmpty() || id.length() > MAX_ID_LENGTH || id.startsWith("blob:")) continue;
                    JSONObject track = sourceTracks.optJSONObject(id);
                    if (track == null) continue;
                    double plays = wrappedNumber(track, "plays");
                    double seconds = wrappedNumber(track, "seconds");
                    double lastPlayed = wrappedNumber(track, "lastPlayed");
                    if (plays <= 0 && seconds <= 0) continue;
                    JSONObject clean = new JSONObject();
                    putWrappedText(track, clean, "title", 500, false);
                    putWrappedText(track, clean, "artist", 500, false);
                    putWrappedText(track, clean, "album", 500, false);
                    putWrappedText(track, clean, "cover", 2048, false);
                    double duration = wrappedNumber(track, "duration");
                    if (duration > 0) clean.put("duration", duration);
                    clean.put("plays", plays).put("seconds", seconds).put("lastPlayed", lastPlayed);
                    clean.put("_transferId", id);
                    tracks.add(clean);
                }
            }
            tracks.sort((a, b) -> {
                int byLast = Double.compare(b.optDouble("lastPlayed"), a.optDouble("lastPlayed"));
                if (byLast != 0) return byLast;
                int byPlays = Double.compare(b.optDouble("plays"), a.optDouble("plays"));
                return byPlays != 0 ? byPlays : Double.compare(b.optDouble("seconds"), a.optDouble("seconds"));
            });
            JSONObject cleanedTracks = new JSONObject();
            for (JSONObject track : tracks.subList(0, Math.min(5000, tracks.size()))) {
                String id = track.getString("_transferId");
                track.remove("_transferId");
                cleanedTracks.put(id, track);
            }
            out.put(year, new JSONObject()
                    .put("tracks", cleanedTracks)
                    .put("nonMusicSeconds", wrappedNumber(record, "nonMusicSeconds"))
                    .put("hours", cleanWrappedBuckets(record.optJSONArray("hours"), 24))
                    .put("months", cleanWrappedBuckets(record.optJSONArray("months"), 12)));
        }
        return out.length() > 0 ? out : null;
    }

    private static JSONObject cleanWrappedAges(JSONObject ages) throws JSONException {
        if (ages == null) return null;
        List<String> years = new ArrayList<>();
        for (Iterator<String> keys = ages.keys(); keys.hasNext(); ) {
            String year = keys.next();
            double age = ages.optDouble(year, Double.NaN);
            if (wrappedYear(year) && !Double.isNaN(age) && !Double.isInfinite(age)
                    && age >= 0 && age <= 150) years.add(year);
        }
        years.sort(Collections.reverseOrder());
        JSONObject out = new JSONObject();
        for (String year : years.subList(0, Math.min(100, years.size()))) {
            out.put(year, Math.round(ages.getDouble(year)));
        }
        return out.length() > 0 ? out : null;
    }

    private static JSONObject cleanWrappedMetaCache(JSONObject cache) throws JSONException {
        if (cache == null) return null;
        JSONObject entries = cache.optJSONObject("entries");
        if (entries == null) return null;
        final long ttl = 90L * 24L * 60L * 60L * 1000L;
        final long now = System.currentTimeMillis();
        List<JSONObject> cleaned = new ArrayList<>();
        for (Iterator<String> keys = entries.keys(); keys.hasNext(); ) {
            String key = keys.next();
            if (key == null || key.isEmpty() || key.length() > MAX_ID_LENGTH) continue;
            JSONObject entry = entries.optJSONObject(key);
            if (entry == null || !entry.has("meta")) continue;
            double fetchedAt = entry.optDouble("fetchedAt", Double.NaN);
            if (Double.isNaN(fetchedAt) || Double.isInfinite(fetchedAt) || fetchedAt < 0
                    || fetchedAt > now + 5 * 60 * 1000 || now - fetchedAt >= ttl) continue;
            Object rawMeta = entry.opt("meta");
            Object meta;
            if (rawMeta == JSONObject.NULL) {
                meta = JSONObject.NULL;
            } else if (rawMeta instanceof JSONObject) {
                JSONObject source = (JSONObject) rawMeta;
                JSONObject clean = new JSONObject();
                putWrappedText(source, clean, "genre", 80, true);
                putWrappedText(source, clean, "album", 240, true);
                putWrappedText(source, clean, "cover", 2048, true);
                double year = source.optDouble("releaseYear", Double.NaN);
                if (!Double.isNaN(year) && !Double.isInfinite(year) && year == Math.rint(year)
                        && year >= 1900 && year <= 2100) clean.put("releaseYear", (int) year);
                if (clean.length() == 0) continue;
                meta = clean;
            } else {
                continue;
            }
            cleaned.add(new JSONObject().put("_transferKey", key)
                    .put("fetchedAt", fetchedAt).put("meta", meta));
        }
        cleaned.sort((a, b) -> Double.compare(b.optDouble("fetchedAt"), a.optDouble("fetchedAt")));
        JSONObject out = new JSONObject();
        for (JSONObject entry : cleaned.subList(0, Math.min(500, cleaned.size()))) {
            String key = entry.getString("_transferKey");
            entry.remove("_transferKey");
            out.put(key, entry);
        }
        return out.length() > 0 ? new JSONObject().put("version", 1).put("entries", out) : null;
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

        JSONObject state = new JSONObject();
        // The whole read-merge-write belongs to one critical section: the two
        // storage calls are separately synchronized and the bridge's own
        // PUT /api/library - a like, a hide, a new list the page just saved -
        // could land between them, so the merge wrote back the state it had
        // computed from a snapshot the page had already moved past and that
        // save was gone, with the job still saying "done". The monitor is the
        // storage's own, the one writeLibrary() takes on the web side, exactly
        // as the desktop's withLibraryLock wraps its merge.
        synchronized (storage) {
            JSONObject local = storage.libraryStateOrNull();
            int baseRevision = storage.readLibraryResponse().body.optInt("revision", 0);
            JSONArray localLiked = local == null ? null : local.optJSONArray("likedIds");
            JSONArray remoteLiked = remoteState.optJSONArray("likedIds");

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

            storage.writeLibrary(new JSONObject()
                    .put("state", state)
                    .put("baseRevision", baseRevision)
                    .toString());
        }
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

    /**
     * Union of two id lists, newest last, capped.
     *
     * The phone's own ids keep their order and the main device's unseen ones
     * join at the end; which of the two survives the cap is decided by
     * {@link #appendIds}, not here.
     */
    private static JSONArray mergeIdLists(JSONArray local, JSONArray remote, JSONObject mapping, int cap) throws JSONException {
        JSONArray out = new JSONArray();
        Set<String> seen = new HashSet<>();
        appendIds(out, seen, local, mapping, cap);
        appendIds(out, seen, remote, null, cap);
        return out;
    }

    /**
     * Appends the ids the union does not have yet, under a cap.
     *
     * Both sides append their newest id at the end, so a cap that is filled
     * from the front drops exactly the newest ones: a phone already holding
     * 5000 likes took the other device's new ones at a glance - the loop
     * stopped at the first id that would not fit - and every like made over
     * there was dropped in the same order on every run, without a word in the
     * job report. Past the cap the oldest entry goes instead, which is the rule
     * the library store itself follows, so the merged list always ends on the
     * newest ids.
     */
    private static void appendIds(JSONArray out, Set<String> seen, JSONArray ids, JSONObject mapping, int cap) throws JSONException {
        if (ids == null) return;
        for (int index = 0; index < ids.length(); index++) {
            String id = ids.optString(index, "").trim();
            if (id.isEmpty() || id.length() > MAX_ID_LENGTH || id.startsWith("blob:")) continue;
            if (mapping != null && mapping.has(id)) id = mapping.optString(id);
            if (seen.contains(id)) continue;
            seen.add(id);
            out.put(id);
            while (out.length() > cap) out.remove(0);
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

    /**
     * Fetches one cover. True when it is here, false when the source has no
     * such image - and it throws when the image could not be fetched rather
     * than merely being absent.
     *
     * That difference matters more than it looks. Treating both as "no cover"
     * meant a connection that dropped while the cover was in flight wrote a
     * record saying the song has no art and then published the song. The
     * record looked complete, so the next run skipped the file and the art
     * never came back - which is what left the last song of an interrupted
     * transfer permanently without its picture.
     *
     * An HTTP answer, even a refusal, proves the source is still answering;
     * only a transport failure means it is gone.
     */
    private static boolean pullCover(String deviceUrl, String token, String coverFile, TurkifyStorage storage)
            throws IOException {
        File target = storage.safeChild(coverFile);
        if (target == null) return false;
        HttpURLConnection connection = openConnectionOrThrow(deviceUrl + "/api/media?f=" + urlEncode(coverFile), token);
        try {
            int status;
            try {
                status = connection.getResponseCode();
            } catch (IOException dropped) {
                throw dropped;
            }
            // The source answered that it has no such image. Nothing to wait for.
            if (status == 404 || status == 410) return false;
            if (status < 200 || status >= 300) {
                throw new IOException("Kapak alinamadi (HTTP " + status + ").");
            }
            long declared = connection.getContentLengthLong();
            // An absurd image is the source's problem, not the connection's.
            if (declared > MAX_COVER_BYTES) return false;
            File temporary = new File(target.getParentFile(),
                    target.getName() + PART_SUFFIX + android.os.Process.myPid() + "-" + UUID.randomUUID());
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
                    output.flush();
                } finally {
                    Arrays.fill(buffer, (byte) 0);
                }
                if (written == 0) throw new IOException("Bos kapak.");
                Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
                return true;
            } catch (IOException error) {
                temporary.delete();
                throw error;
            }
        } finally {
            connection.disconnect();
        }
    }

    /** {@link #openConnection} with its checked exception narrowed for callers. */
    private static HttpURLConnection openConnectionOrThrow(String spec, String token) throws IOException {
        try {
            return openConnection(spec, token);
        } catch (IOException error) {
            throw error;
        } catch (Exception error) {
            throw new IOException(error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage());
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

    /** The per-file cap for this name, matching the desktop: .webm counts as video too. */
    static long maxBytesFor(String fileName) {
        String lowered = fileName == null ? "" : fileName.toLowerCase(Locale.ROOT);
        boolean video = BridgeRequestValidator.isVideoByExtension(lowered) || lowered.endsWith(".webm");
        return video ? MAX_VIDEO_FILE_BYTES : MAX_FILE_BYTES;
    }

    /**
     * "HTTP 413: Dosya cok buyuk." rather than a bare status: the source says
     * why it refused, and "HTTP 404" alone sent the user guessing.
     */
    static IOException httpError(HttpURLConnection connection, int status) {
        String reason = "";
        try {
            reason = new JSONObject(readBody(connection)).optString("error", "").trim();
        } catch (Exception ignored) {
            // No JSON body; the status is all there is.
        }
        return new IOException(reason.isEmpty() ? "HTTP " + status : "HTTP " + status + ": " + reason);
    }

    private static final int MAX_BODY_BYTES = 10 * 1024 * 1024; // 10MB limit

    private static String readBody(HttpURLConnection connection) throws IOException {
        InputStream stream = connection.getResponseCode() >= 400
                ? connection.getErrorStream()
                : connection.getInputStream();
        if (stream == null) return "";
        java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8 * 1024];
        int count;
        int totalRead = 0;
        try (InputStream input = stream) {
            while ((count = input.read(buffer)) != -1) {
                totalRead += count;
                if (totalRead > MAX_BODY_BYTES) {
                    throw new IOException("Yanıt gövdesi izin verilen sınırı aştı (" + totalRead + " bytes).");
                }
                output.write(buffer, 0, count);
            }
        } finally {
            Arrays.fill(buffer, (byte) 0);
        }
        return output.toString("UTF-8");
    }

    private static String urlEncode(String value) {
        if (value == null) return "";
        try {
            return java.net.URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20");
        } catch (java.io.UnsupportedEncodingException error) {
            return value;
        }
    }

    static JSONObject jsonError(String message) {
        try {
            return new JSONObject().put("error", message);
        } catch (JSONException impossible) {
            return new JSONObject();
        }
    }
}
