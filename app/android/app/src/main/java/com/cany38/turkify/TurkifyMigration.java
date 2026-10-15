package com.cany38.turkify;

import com.chaquo.python.PyObject;
import com.chaquo.python.Python;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

/**
 * Format migration for the tracks already on the phone.
 *
 * Same contract as the desktop's {@code /api/codec-migration}: a persisted
 * job file, {@code start}/{@code retry}/{@code dismiss} actions and a status
 * shape the existing hook already renders - so no web change was needed.
 *
 * Two deliberate Android simplifications, both reported honestly instead of
 * answering 501:
 *
 *  - Only {@code aac} migrates. The phone's own downloader writes AAC/M4A and
 *    nothing else, so an opus migration has no engine here; asking for it is
 *    refused with the same message downloads already use.
 *  - Format match is decided by file extension (.m4a counts as migrated).
 *    The desktop inspects codecs with ffprobe, which the phone does not ship.
 */
final class TurkifyMigration {
    private static final String JOB_FILE = ".turkify-codec-migration.json";
    private static final String STAGING_DIR = ".turkify-codec-staging";
    private static final long MIN_REPLACEMENT_BYTES = 1_024;
    private static final long MAX_REPLACEMENT_BYTES = 80L * 1024 * 1024;

    private static final Object LOCK = new Object();
    private static volatile boolean running;

    private TurkifyMigration() {}

    static final class Conflict extends Exception {
        Conflict() {
            super("Ba\u015fka bir format d\u00f6n\u00fc\u015ft\u00fcrme i\u015flemi zaten devam ediyor.");
        }
    }

    static final class BadState extends Exception {
        BadState() {
            super("Format d\u00f6n\u00fc\u015ft\u00fcrme kayd\u0131 okunamad\u0131.");
        }
    }

    /** Current job for GET; resumes a run orphaned by a restart. */
    static JSONObject status(TurkifyStorage storage) throws BadState {
        JSONObject job = readJob(storage);
        if (job != null && "running".equals(job.optString("state")) && !running) {
            startWorker(job.optString("id"), storage);
        }
        return job;
    }

    static JSONObject start(String format, TurkifyStorage storage) throws Conflict, BadState, JSONException {
        if (!"aac".equals(format) && !"opus".equals(format)) {
            throw new BadState();
        }
        if ("opus".equals(format)) {
            throw new IllegalArgumentException("Android paketi indirmeleri AAC/M4A olarak saklar.");
        }
        synchronized (LOCK) {
            if (running) throw new Conflict();
            JSONObject existing = readJob(storage);
            if (existing != null && "running".equals(existing.optString("state"))) throw new Conflict();

            JSONObject meta = storage.metaSnapshot();
            List<String> audioFiles = audioFiles(storage);
            List<JSONObject> tracks = new ArrayList<>();
            for (String fileName : audioFiles) {
                JSONObject entry = meta.optJSONObject(fileName);
                if (entry == null) continue;
                String libraryId = entry.optString("libraryId", "");
                String origin = entry.optString("origin", "");
                String externalId = entry.optString("externalId", "");
                if (libraryId.isEmpty() || (!"spotify".equals(origin) && !"youtube".equals(origin)) || externalId.isEmpty()) {
                    continue;
                }
                tracks.add(new JSONObject()
                        .put("libraryId", libraryId)
                        .put("title", entry.optString("title", fileName))
                        .put("artist", entry.optString("artist", ""))
                        .put("origin", origin)
                        .put("externalId", externalId)
                        .put("oldFileName", fileName)
                        .put("state", "pending"));
            }
            long now = System.currentTimeMillis();
            JSONObject job = new JSONObject()
                    .put("version", 1)
                    .put("id", UUID.randomUUID().toString())
                    .put("format", format)
                    .put("state", "running")
                    .put("createdAt", now)
                    .put("updatedAt", now)
                    .put("manualCount", Math.max(0, audioFiles.size() - tracks.size()))
                    .put("tracks", new JSONArray(tracks))
                    .put("currentTitle", JSONObject.NULL);
            save(storage, job);
            startWorker(job.optString("id"), storage);
            return withProgress(job);
        }
    }

    static JSONObject retry(String id, TurkifyStorage storage) throws Conflict, BadState, JSONException {
        synchronized (LOCK) {
            if (running) throw new Conflict();
            JSONObject job = readJob(storage);
            if (job == null || !id.equals(job.optString("id"))) throw new BadState();
            if ("running".equals(job.optString("state"))) throw new Conflict();
            JSONArray tracks = job.optJSONArray("tracks");
            if (tracks != null) {
                for (int index = 0; index < tracks.length(); index++) {
                    JSONObject track = tracks.optJSONObject(index);
                    if (track != null && "failed".equals(track.optString("state"))) {
                        track.put("state", "pending");
                        track.remove("error");
                    }
                }
            }
            job.put("state", "running");
            job.remove("currentTitle");
            save(storage, job);
            startWorker(job.optString("id"), storage);
            return withProgress(job);
        }
    }

    /** Returns null on success, mirroring the desktop's {@code {job: null}}. */
    static JSONObject dismiss(String id, TurkifyStorage storage) throws Conflict, BadState {
        synchronized (LOCK) {
            if (running) throw new Conflict();
            JSONObject job = readJob(storage);
            if (job == null || !id.equals(job.optString("id"))) throw new BadState();
            if ("running".equals(job.optString("state"))) throw new Conflict();
            deleteRecursively(stagingDir(storage, id));
            jobFile(storage).delete();
            return null;
        }
    }

    private static void startWorker(String id, TurkifyStorage storage) {
        synchronized (LOCK) {
            if (running) return;
            running = true;
        }
        Thread worker = new Thread(() -> run(id, storage), "turkify-migration");
        worker.setDaemon(true);
        worker.start();
    }

    private static void run(String id, TurkifyStorage storage) {
        try {
            for (;;) {
                JSONObject job = readJob(storage);
                if (job == null || !id.equals(job.optString("id"))) return;
                JSONObject next = firstPending(job);
                if (next == null) {
                    job.put("state", "completed");
                    job.remove("currentTitle");
                    save(storage, job);
                    deleteRecursively(stagingDir(storage, id));
                    return;
                }
                try {
                    processTrack(storage, job, next);
                } catch (Exception error) {
                    failTrack(storage, job, next, "download_failed");
                }
            }
        } catch (Exception ignored) {
            // A dead run stays visible as running and resumes on next status
            // read; finished audio is never touched by a failure here.
        } finally {
            running = false;
        }
    }

    /** First non-terminal track, or null when the job is drained. */
    private static JSONObject firstPending(JSONObject job) {
        JSONArray tracks = job.optJSONArray("tracks");
        if (tracks == null) return null;
        for (int index = 0; index < tracks.length(); index++) {
            JSONObject track = tracks.optJSONObject(index);
            if (track != null && !isTerminal(track.optString("state"))) return track;
        }
        return null;
    }

    private static boolean isTerminal(String state) {
        return "completed".equals(state) || "skipped".equals(state) || "failed".equals(state);
    }

    private static JSONObject processTrack(TurkifyStorage storage, JSONObject job, JSONObject track) throws Exception {
        String oldFileName = track.optString("oldFileName", "");
        String origin = track.optString("origin", "");
        String externalId = track.optString("externalId", "");
        String title = track.optString("title", oldFileName);
        String libraryId = track.optString("libraryId", "");

        if (isMigratedExtension(oldFileName)) {
            track.put("state", "skipped");
            track.remove("error");
            job.remove("currentTitle");
            return save(storage, job);
        }

        File staging = stagingDir(storage, job.optString("id"));
        deleteRecursively(staging);
        if (!staging.mkdirs()) throw new IOException("Staging hazirlanamadi.");

        track.put("state", "downloading");
        track.remove("error");
        job.put("currentTitle", title);
        save(storage, job);

        String downloadedName;
        try {
            downloadedName = downloadOne(storage, origin, externalId, title, track.optString("artist", ""), staging);
        } catch (Exception error) {
            deleteRecursively(staging);
            return failTrack(storage, job, track, "download_failed");
        }

        File downloaded = new File(staging, downloadedName);
        if (!downloaded.isFile()
                || downloaded.length() < MIN_REPLACEMENT_BYTES
                || downloaded.length() > MAX_REPLACEMENT_BYTES
                || !isMigratedExtension(downloaded.getName())) {
            downloaded.delete();
            deleteRecursively(staging);
            return failTrack(storage, job, track, "invalid_replacement");
        }

        String replacementName = chooseReplacementName(storage, oldFileName);
        File replacement = new File(storage.musicDirectory(), replacementName);
        try {
            Files.move(downloaded.toPath(), replacement.toPath(), StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException atomicMoveError) {
            try {
                Files.move(downloaded.toPath(), replacement.toPath(), StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException moveError) {
                downloaded.delete();
                deleteRecursively(staging);
                return failTrack(storage, job, track, "invalid_replacement");
            }
        }
        deleteRecursively(staging);

        try {
            storage.replaceTrackMeta(oldFileName, replacementName, libraryId);
        } catch (Exception error) {
            replacement.delete();
            return failTrack(storage, job, track, "metadata_failed");
        }

        File oldAudio = storage.safeChild(oldFileName);
        if (oldAudio != null && oldAudio.isFile() && !oldAudio.delete()) {
            return failTrack(storage, job, track, "cleanup_failed");
        }
        track.put("state", "completed");
        track.remove("error");
        job.remove("currentTitle");
        return save(storage, job);
    }

    /** Re-downloads one track into the staging dir; returns the plain file name. */
    private static String downloadOne(TurkifyStorage storage, String origin, String externalId,
            String title, String artist, File staging) throws Exception {
        PyObject result;
        // The downloader reports into this id and nothing ever polls it, so the
        // entry is dropped again below - otherwise every migrated track left
        // one behind in the progress map for the life of the process.
        String progressId = "migration-" + UUID.randomUUID();
        try (TurkifyDownloadGate.Lease ignored = TurkifyDownloadGate.acquire(true)) {
            try {
                PyObject module = Python.getInstance().getModule("turkify_downloader");
                TurkifyPlugin.ProgressReporter reporter = new TurkifyPlugin.ProgressReporter(progressId);
                if ("youtube".equals(origin)) {
                    String videoId = externalId.startsWith("youtube-") ? externalId.substring("youtube-".length()) : "";
                    if (videoId.isEmpty()) throw new IOException("Gecersiz kayit.");
                    result = module.callAttr(
                            "download_audio_json",
                            "https://www.youtube.com/watch?v=" + videoId,
                            title,
                            staging.getAbsolutePath(),
                            reporter);
                } else if ("spotify".equals(origin)) {
                    String query = (title + " " + artist).trim();
                    if (query.isEmpty()) throw new IOException("Gecersiz kayit.");
                    result = module.callAttr("download_search_json", query, title, staging.getAbsolutePath(), reporter);
                } else {
                    throw new IOException("Gecersiz kayit.");
                }
            } catch (Exception error) {
                if (TurkifyPlugin.isYoutubeEnforcement(error)) {
                    TurkifyDownloadGate.pauseForEnforcement();
                }
                throw error;
            } finally {
                // Success, failure and a cancel that came back as a throw all
                // end here; the id is this track's alone.
                TurkifyPlugin.clearProgress(progressId);
            }
        }
        JSONObject downloadResult = new JSONObject(result == null ? "{}" : result.toString());
        String name = downloadResult.optString("fileName", "");
        String safe = BridgeRequestValidator.safeAudioFileName(name);
        if (safe == null) throw new IOException("Indirici beklenmeyen dosya ad\u0131 d\u00f6nd\u00fc.");
        return safe;
    }

    private static JSONObject failTrack(TurkifyStorage storage, JSONObject job, JSONObject track, String code) {
        try {
            track.put("state", "failed");
            track.put("error", new JSONObject()
                    .put("libraryId", track.optString("libraryId", ""))
                    .put("title", track.optString("title", ""))
                    .put("code", code)
                    .put("message", failureMessage(code)));
            job.remove("currentTitle");
            return save(storage, job);
        } catch (Exception error) {
            return job;
        }
    }

    private static String failureMessage(String code) {
        switch (code) {
            case "download_failed": return "Kaynak indirilemedi.";
            case "invalid_replacement": return "\u0130ndirilen yeni dosya do\u011frulanamad\u0131.";
            case "metadata_failed": return "\u015eark\u0131 bilgileri g\u00fcvenli bi\u00e7imde g\u00fcncellenemedi.";
            case "cleanup_failed": return "Eski dosya g\u00fcvenli bi\u00e7imde kald\u0131r\u0131lamad\u0131.";
            default: return "D\u00f6n\u00fc\u015ft\u00fcrme ba\u015far\u0131s\u0131z.";
        }
    }

    private static boolean isMigratedExtension(String fileName) {
        int dot = fileName.lastIndexOf('.');
        if (dot <= 0) return false;
        String ext = fileName.substring(dot).toLowerCase(Locale.ROOT);
        return ext.equals(".m4a") || ext.equals(".aac") || ext.equals(".mp4");
    }

    private static String chooseReplacementName(TurkifyStorage storage, String oldFileName) throws IOException {
        int dot = oldFileName.lastIndexOf('.');
        String stem = dot > 0 ? oldFileName.substring(0, dot) : oldFileName;
        for (int index = 0; index < 10_000; index++) {
            String candidate = stem + (index == 0 ? "" : " (" + (index + 1) + ")") + ".m4a";
            if (candidate.equals(oldFileName)) continue;
            File probe = new File(storage.musicDirectory(), candidate);
            if (!probe.exists()) return candidate;
        }
        throw new IOException("Yedek ad bulunamad\u0131.");
    }

    private static List<String> audioFiles(TurkifyStorage storage) {
        List<String> names = new ArrayList<>();
        File[] entries = storage.musicDirectory().listFiles();
        if (entries == null) return names;
        for (File entry : entries) {
            if (!entry.isFile() || entry.getName().startsWith(".")) continue;
            if (BridgeRequestValidator.safePulledAudioFileName(entry.getName()) != null) {
                names.add(entry.getName());
            }
        }
        return names;
    }

    private static JSONObject withProgress(JSONObject job) throws JSONException {
        JSONArray tracks = job.optJSONArray("tracks");
        int total = tracks == null ? 0 : tracks.length();
        int completed = 0;
        int succeeded = 0;
        int skipped = 0;
        JSONArray failures = new JSONArray();
        if (tracks != null) {
            for (int index = 0; index < tracks.length(); index++) {
                JSONObject track = tracks.optJSONObject(index);
                if (track == null) continue;
                String state = track.optString("state");
                if (isTerminal(state)) completed++;
                if ("completed".equals(state)) succeeded++;
                if ("skipped".equals(state)) skipped++;
                JSONObject error = track.optJSONObject("error");
                if (error != null) failures.put(error);
            }
        }
        // Return a detached view: the stored job keeps its own counters fresh
        // on every save, the public shape only for the wire.
        JSONObject view = new JSONObject(job.toString());
        view.put("total", total);
        view.put("completed", completed);
        view.put("succeeded", succeeded);
        view.put("skipped", skipped);
        view.put("failed", failures.length());
        view.put("percent", total == 0 ? 100 : (completed * 100) / total);
        view.put("failures", failures);
        if (!view.has("currentTitle")) view.put("currentTitle", JSONObject.NULL);
        if (!view.has("manualCount")) view.put("manualCount", 0);
        return view;
    }

    /** Wire view of a stored job; what GET and the action replies carry. */
    static JSONObject statusView(JSONObject job) throws JSONException {
        return withProgress(job);
    }

    private static File jobFile(TurkifyStorage storage) {
        return new File(storage.musicDirectory(), JOB_FILE);
    }

    private static File stagingDir(TurkifyStorage storage, String id) {
        return new File(new File(storage.musicDirectory(), STAGING_DIR), safeSegment(id));
    }

    private static String safeSegment(String id) {
        if (id == null || id.isEmpty()) return "job";
        StringBuilder clean = new StringBuilder();
        for (int index = 0; index < id.length() && clean.length() < 64; index++) {
            char c = id.charAt(index);
            clean.append((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' ? c : '_');
        }
        return clean.length() == 0 ? "job" : clean.toString();
    }

    private static JSONObject readJob(TurkifyStorage storage) throws BadState {
        File file = jobFile(storage);
        if (!file.isFile()) return null;
        try {
            String raw = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
            JSONObject job = new JSONObject(raw);
            if (job.optInt("version", -1) != 1
                    || job.optString("id", "").isEmpty()
                    || (!"aac".equals(job.optString("format")) && !"opus".equals(job.optString("format")))
                    || (!"running".equals(job.optString("state")) && !"completed".equals(job.optString("state")))
                    || job.optJSONArray("tracks") == null) {
                throw new BadState();
            }
            return job;
        } catch (BadState error) {
            throw error;
        } catch (Exception error) {
            throw new BadState();
        }
    }

    private static JSONObject save(TurkifyStorage storage, JSONObject job) {
        try {
            File target = jobFile(storage);
            File temporary = new File(target.getParentFile(), target.getName() + "." + UUID.randomUUID() + ".tmp");
            Files.write(temporary.toPath(), job.toString().getBytes(StandardCharsets.UTF_8));
            try {
                Files.move(temporary.toPath(), target.toPath(),
                        StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException atomicMoveError) {
                Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Exception ignored) {
            // Status persistence is best-effort; the in-memory job continues.
        }
        return job;
    }

    private static void deleteRecursively(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) deleteRecursively(child);
        }
        file.delete();
    }
}
