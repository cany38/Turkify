package com.cany38.turkify;

import android.content.ContentUris;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.nio.file.FileVisitResult;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

final class TurkifyStorage {
    private static final String LIBRARY_FILE = ".turkify-library.json";
    private static final String META_FILE = ".turkify-meta.json";
    private static final String DURATION_FILE = ".turkify-durations.json";
    private static final String SHARED_SETTINGS_FILE = ".turkify-shared-settings.json";
    private static final String STAGED_SETTINGS_FILE = ".turkify-staged-settings.json";
    private static final int STORE_VERSION = 1;
    static final int MAX_LIBRARY_BYTES = 8 * 1024 * 1024;

    private final Context context;
    private final File musicDirectory;
    private final List<File> fallbackDirectories = new ArrayList<>();

    TurkifyStorage(Context context) {
        this.context = context;
        this.musicDirectory = resolveMusicDirectory(context);
        if (!musicDirectory.exists() && !musicDirectory.mkdirs()) {
            throw new IllegalStateException("Musics directory could not be created");
        }
        setupFallbackDirectories(context);
    }

    private static File resolveMusicDirectory(Context context) {
        File internalDir = new File(context.getFilesDir(), "Musics");
        if (internalDir.exists() && internalDir.isDirectory()) {
            File[] files = internalDir.listFiles();
            if (files != null && files.length > 0) {
                return internalDir;
            }
        }
        File externalDir = context.getExternalFilesDir(Environment.DIRECTORY_MUSIC);
        if (externalDir != null && (externalDir.exists() || externalDir.mkdirs()) && externalDir.canWrite()) {
            return externalDir;
        }
        if (!internalDir.exists()) internalDir.mkdirs();
        return internalDir;
    }

    private void setupFallbackDirectories(Context context) {
        File internalDir = new File(context.getFilesDir(), "Musics");
        if (!internalDir.equals(musicDirectory) && internalDir.exists()) {
            fallbackDirectories.add(internalDir);
        }
        File externalMusic = context.getExternalFilesDir(Environment.DIRECTORY_MUSIC);
        if (externalMusic != null && !externalMusic.equals(musicDirectory) && externalMusic.exists()) {
            fallbackDirectories.add(externalMusic);
        }
        try {
            File publicMusic = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC), "Turkify");
            if (!publicMusic.equals(musicDirectory) && publicMusic.exists()) {
                fallbackDirectories.add(publicMusic);
            }
        } catch (Exception ignored) {}
    }

    File musicDirectory() {
        return musicDirectory;
    }

    /**
     * Deletes only what this app owns: the contents of its app-private Musics
     * folders. Public/shared storage (including the legacy Music/Turkify
     * fallback) is deliberately left alone, and the folders themselves stay.
     */
    synchronized JSONObject clearAppManagedData() throws IOException, JSONException {
        int deleted = 0;
        for (File directory : appManagedMusicDirectories()) {
            if (!directory.isDirectory()) continue;
            deleted += deleteDirectoryContents(directory);
        }
        return new JSONObject().put("ok", true).put("deleted", deleted);
    }

    private List<File> appManagedMusicDirectories() throws IOException {
        List<File> directories = new ArrayList<>();
        addIfAppSpecific(directories, new File(context.getFilesDir(), "Musics"));
        addIfAppSpecific(directories, context.getExternalFilesDir(Environment.DIRECTORY_MUSIC));
        addIfAppSpecific(directories, musicDirectory);
        return directories;
    }

    private void addIfAppSpecific(List<File> directories, File candidate) throws IOException {
        if (candidate == null || !isAppSpecific(candidate)) return;
        File canonical = candidate.getCanonicalFile();
        for (File existing : directories) {
            if (existing.getCanonicalFile().equals(canonical)) return;
        }
        directories.add(candidate);
    }

    private boolean isAppSpecific(File directory) {
        try {
            String path = directory.getCanonicalPath();
            File internalRoot = context.getFilesDir().getCanonicalFile();
            if (isInside(internalRoot, path)) return true;
            File externalRoot = context.getExternalFilesDir(null);
            return externalRoot != null && isInside(externalRoot.getCanonicalFile(), path);
        } catch (IOException error) {
            return false;
        }
    }

    private static boolean isInside(File root, String path) {
        String base = root.getPath();
        return path.equals(base) || path.startsWith(base + File.separator);
    }

    /** Visible for tests: removes every entry below the directory, never the directory itself. */
    static int deleteDirectoryContents(File directory) throws IOException {
        if (directory == null || !directory.isDirectory()) return 0;
        final int[] deleted = new int[] {0};
        final java.nio.file.Path root = directory.toPath();
        Files.walkFileTree(root, new java.nio.file.SimpleFileVisitor<java.nio.file.Path>() {
            @Override
            public FileVisitResult visitFile(java.nio.file.Path file, BasicFileAttributes attrs)
                    throws IOException {
                Files.deleteIfExists(file);
                deleted[0] += 1;
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult postVisitDirectory(java.nio.file.Path dir, IOException error)
                    throws IOException {
                if (error != null) throw error;
                if (!dir.equals(root)) {
                    Files.deleteIfExists(dir);
                    deleted[0] += 1;
                }
                return FileVisitResult.CONTINUE;
            }
        });
        return deleted[0];
    }

    synchronized LibraryAnswer readLibraryResponse() throws JSONException {
        return readLibraryResponse(musicDirectory);
    }

    /** The HTTP-shaped answer to GET /api/library, also usable from tests. */
    static LibraryAnswer readLibraryResponse(File directory) throws JSONException {
        LibraryRecord record = readLibraryRecord(directory);
        if ("unreadable".equals(record.status)) {
            return libraryError(503, "LIBRARY_UNREADABLE", "Kutuphane dosyasi okunamadi.");
        }
        if ("invalid".equals(record.status)) {
            return libraryError(503, "LIBRARY_INVALID", "Kutuphane dosyasi gecersiz; kurtarma gerekiyor.");
        }
        if ("ok".equals(record.status)) {
            return libraryAnswer(200, record.state, record.revision, true);
        }
        // A missing file and a syntactically broken legacy file both read as
        // an empty first record, exactly like the server's self-healing read.
        return libraryAnswer(200, null, 0, false);
    }

    synchronized LibraryAnswer writeLibrary(String requestBody) throws IOException, JSONException {
        return writeLibrary(musicDirectory, requestBody);
    }

    /** The HTTP-shaped answer to PUT /api/library, including revision conflicts. */
    static LibraryAnswer writeLibrary(File directory, String requestBody) throws IOException, JSONException {
        if (requestBody == null) {
            return libraryError(400, "LIBRARY_INVALID", "Gecersiz istek govdesi.");
        }
        if (requestBody.getBytes(StandardCharsets.UTF_8).length > MAX_LIBRARY_BYTES) {
            return libraryError(413, "LIBRARY_TOO_LARGE", "Istek govdesi cok buyuk.");
        }
        JSONObject request;
        try {
            request = new JSONObject(requestBody);
        } catch (JSONException error) {
            return libraryError(400, "LIBRARY_INVALID", "Gecersiz istek govdesi.");
        }
        Integer baseRevision = null;
        if (request.has("baseRevision") && !request.isNull("baseRevision")) {
            Object raw = request.opt("baseRevision");
            if (!(raw instanceof Number) || !validRevision((Number) raw)) {
                return libraryError(400, "LIBRARY_INVALID", "Gecersiz taban revizyonu.");
            }
            baseRevision = ((Number) raw).intValue();
        }
        JSONObject state = request.optJSONObject("state");
        if (state == null || !isValidLibraryState(state)) {
            return libraryError(400, "LIBRARY_INVALID", "Gecersiz kutuphane kaydi.");
        }

        LibraryRecord current = readLibraryRecord(directory);
        if ("unreadable".equals(current.status)) {
            return libraryError(503, "LIBRARY_UNREADABLE", "Kutuphane dosyasi okunamadi.");
        }
        if ("invalid".equals(current.status)) {
            return libraryError(503, "LIBRARY_INVALID", "Kutuphane dosyasi gecersiz; uzerine yazilmadi.");
        }
        boolean currentExists = "ok".equals(current.status);
        if (currentExists && current.revision > 0 && baseRevision == null) {
            return conflict(409, "LIBRARY_BASE_REQUIRED", current, true);
        }
        if (baseRevision != null && baseRevision != current.revision) {
            return conflict(409, "LIBRARY_CONFLICT", current, currentExists);
        }

        int revision = current.revision + 1;
        JSONObject responseState = publicLibraryState(state);
        JSONObject stored = new JSONObject(responseState.toString());
        stored.put("version", STORE_VERSION);
        stored.put("revision", revision);
        writeAtomically(new File(directory, LIBRARY_FILE), stored.toString());
        return libraryAnswer(200, responseState, revision, true);
    }

    private static final class LibraryRecord {
        final String status;
        final JSONObject state;
        final int revision;

        LibraryRecord(String status, JSONObject state, int revision) {
            this.status = status;
            this.state = state;
            this.revision = revision;
        }
    }

    /** `{ status, body }` so the bridge can answer 409/413/503 like the server. */
    static final class LibraryAnswer {
        final int status;
        final JSONObject body;

        LibraryAnswer(int status, JSONObject body) {
            this.status = status;
            this.body = body;
        }
    }

    private static LibraryRecord readLibraryRecord(File directory) throws JSONException {
        File file = new File(directory, LIBRARY_FILE);
        if (!file.isFile()) return new LibraryRecord("missing", null, 0);
        String text;
        try {
            text = withoutBom(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
        } catch (IOException error) {
            return new LibraryRecord("unreadable", null, 0);
        }
        if (text.trim().isEmpty()) return new LibraryRecord("syntax", null, 0);
        Object parsed;
        try {
            parsed = new JSONTokener(text).nextValue();
        } catch (JSONException error) {
            return new LibraryRecord("syntax", null, 0);
        }
        if (!(parsed instanceof JSONObject)) return new LibraryRecord("invalid", null, 0);
        JSONObject object = (JSONObject) parsed;
        JSONObject wrapped = object.optJSONObject("state");
        JSONObject stored = wrapped != null ? wrapped : object;
        if (!isValidLibraryState(stored)) return new LibraryRecord("invalid", null, 0);
        return new LibraryRecord("ok", publicLibraryState(stored), parsedRevision(object));
    }

    private static boolean isValidLibraryState(JSONObject state) {
        if (state.has("version")) {
            Object version = state.opt("version");
            if (!(version instanceof Number) || ((Number) version).doubleValue() != 1d) return false;
        }
        return state.optJSONArray("likedIds") != null
                && state.optJSONArray("playlists") != null
                && state.optJSONArray("removedTrackIds") != null;
    }

    private static boolean validRevision(Number value) {
        double revision = value.doubleValue();
        return revision >= 0 && revision <= Integer.MAX_VALUE && revision == Math.rint(revision);
    }

    private static int parsedRevision(JSONObject parsed) {
        Object raw = parsed.opt("revision");
        return raw instanceof Number && validRevision((Number) raw) ? ((Number) raw).intValue() : 0;
    }

    /** Metadata belongs to the file envelope, not to the state the page edits. */
    private static JSONObject publicLibraryState(JSONObject state) throws JSONException {
        JSONObject copy = new JSONObject(state.toString());
        copy.remove("version");
        copy.remove("revision");
        return copy;
    }

    private static LibraryAnswer conflict(int status, String code, LibraryRecord current, boolean exists)
            throws JSONException {
        JSONObject body = new JSONObject()
                .put("code", code)
                .put("state", current.state == null ? JSONObject.NULL : current.state)
                .put("revision", current.revision)
                .put("exists", exists);
        return new LibraryAnswer(status, body);
    }

    private static LibraryAnswer libraryAnswer(int status, JSONObject state, int revision, boolean exists)
            throws JSONException {
        return new LibraryAnswer(status, new JSONObject()
                .put("state", state == null ? JSONObject.NULL : state)
                .put("revision", revision)
                .put("exists", exists));
    }

    private static LibraryAnswer libraryError(int status, String code, String message)
            throws JSONException {
        return new LibraryAnswer(status, new JSONObject().put("code", code).put("error", message));
    }

    private static boolean isAudioFile(String lowerName) {
        int dot = lowerName.lastIndexOf('.');
        if (dot <= 0) return false;
        return BridgeRequestValidator.isAudioExtension(lowerName.substring(dot));
    }

    /**
     * Finds a real audio file carrying the given provider identity. The
     * metadata file can outlive a failed copy, so a stale record alone is not
     * treated as a duplicate.
     */
    static String findExistingAudioFile(File directory, JSONObject metadata, String externalId) {
        String wanted = normalizeExternalId(externalId);
        if (wanted.isBlank() || metadata == null || directory == null) return null;
        java.util.Iterator<String> keys = metadata.keys();
        while (keys.hasNext()) {
            String fileName = keys.next();
            if (BridgeRequestValidator.safePulledAudioFileName(fileName) == null
                    || !isAudioFile(fileName.toLowerCase(java.util.Locale.ROOT))) continue;
            JSONObject entry = metadata.optJSONObject(fileName);
            if (entry == null || !wanted.equals(normalizeExternalId(entry.optString("externalId", "")))) continue;
            File file = new File(directory, fileName);
            if (file.isFile()) return fileName;
        }
        return null;
    }

    synchronized String findExistingAudioFile(String externalId) {
        return findExistingAudioFile(musicDirectory, readJsonObject(new File(musicDirectory, META_FILE)), externalId);
    }

    static void copyPreviousFileNames(JSONObject meta, JSONObject item) throws JSONException {
        JSONArray previousNames = meta == null ? null : meta.optJSONArray("previousFileNames");
        if (previousNames == null) return;
        JSONArray valid = new JSONArray();
        for (int index = 0; index < previousNames.length(); index++) {
            String fileName = BridgeRequestValidator.safePulledAudioFileName(previousNames.optString(index, ""));
            if (fileName != null) valid.put(fileName);
        }
        if (valid.length() > 0) item.put("previousFileNames", valid);
    }

    static String cleanMediaStoreLabel(String value) {
        if (value == null || value.trim().equalsIgnoreCase("<unknown>")) return "";
        return value;
    }

    synchronized JSONArray listTracks() throws JSONException {
        JSONObject metadata = readJsonObject(new File(musicDirectory, META_FILE));
        JSONObject cachedDurations = readJsonObject(new File(musicDirectory, DURATION_FILE));
        JSONObject nextDurations = new JSONObject();
        boolean durationsChanged = false;
        JSONArray result = new JSONArray();
        Set<String> seenNames = new HashSet<>();

        List<File> allDirs = new ArrayList<>();
        allDirs.add(musicDirectory);
        for (File fb : fallbackDirectories) {
            if (!allDirs.contains(fb)) allDirs.add(fb);
        }

        for (File dir : allDirs) {
            File[] entries = dir.listFiles();
            if (entries == null) continue;

            for (File file : entries) {
                if (!file.isFile() || file.getName().startsWith(".") || !isAudioFile(file.getName().toLowerCase(Locale.ROOT))) {
                    continue;
                }
                String fileName = file.getName();
                String lower = fileName.toLowerCase(Locale.ROOT);
                if (seenNames.contains(lower)) continue;
                seenNames.add(lower);

                String stem = fileName.substring(0, fileName.lastIndexOf('.'));
                JSONObject meta = metadata.optJSONObject(fileName);
                long fileSize = file.length();
                long modifiedAt = file.lastModified();
                double duration = meta == null ? 0 : meta.optDouble("duration", 0);
                if (duration <= 0) {
                    double cached = cachedDurationSeconds(cachedDurations, fileName, fileSize, modifiedAt);
                    if (cached > 0) {
                        duration = cached;
                        JSONObject known = cachedDurations.optJSONObject(fileName);
                        if (known != null) nextDurations.put(fileName, known);
                    } else {
                        duration = TurkifyDurationProbe.fromFile(file);
                        if (duration > 0) {
                            JSONObject entry = new JSONObject();
                            entry.put("size", fileSize);
                            entry.put("modifiedAt", modifiedAt);
                            entry.put("duration", duration);
                            nextDurations.put(fileName, entry);
                            durationsChanged = true;
                        }
                    }
                }
                JSONObject item = new JSONObject();
                item.put("duration", duration);
                item.put("fileName", fileName);
                item.put("title", meta == null ? stem : meta.optString("title", stem));
                item.put("artist", meta == null ? "" : meta.optString("artist", ""));
                item.put("album", meta == null ? "" : meta.optString("album", ""));
                item.put("size", fileSize);
                item.put("modifiedAt", modifiedAt);
                item.put("nativePath", file.getAbsolutePath());
                boolean isVideo = BridgeRequestValidator.isVideoByExtension(fileName)
                        || (meta != null && (meta.optBoolean("video", false) || meta.optInt("videoHeight", 0) > 0));
                if (isVideo) {
                    item.put("video", true);
                }
                if (meta != null) {
                    copyOptional(meta, item, "origin");
                    copyOptional(meta, item, "externalId");
                    if (item.has("externalId")) {
                        item.put("externalId", normalizeExternalId(item.optString("externalId", "")));
                    }
                    if (meta.has("videoHeight")) {
                        item.put("videoHeight", meta.optInt("videoHeight", 0));
                    }
                    if (meta.optBoolean("podcast", false) || meta.optInt("videoHeight", 0) > 0) {
                        item.put("podcast", true);
                    }
                    copyOptional(meta, item, "libraryId");
                    copyPreviousFileNames(meta, item);
                    JSONArray previousIds = meta.optJSONArray("previousLibraryIds");
                    if (previousIds != null) {
                        JSONArray valid = new JSONArray();
                        for (int index = 0; index < previousIds.length(); index++) {
                            String id = previousIds.optString(index, "");
                            if (TurkifyTransfer.validId(id)) valid.put(id);
                        }
                        if (valid.length() > 0) item.put("previousLibraryIds", valid);
                    }
                    String coverFile = meta.optString("coverFile", "");
                    File cover = safeChild(coverFile);
                    if (cover != null && cover.isFile()) {
                        item.put("coverFile", coverFile);
                        item.put("coverNativePath", cover.getAbsolutePath());
                    }
                }
                result.put(item);
            }
        }

        appendMediaStoreTracks(result, seenNames);
        if (durationsChanged || nextDurations.length() != cachedDurations.length()) {
            try {
                writeAtomically(new File(musicDirectory, DURATION_FILE), nextDurations.toString());
            } catch (IOException ignored) {
                // Cache persistence is optional; the list already has its durations.
            }
        }
        return result;
    }

    /** A cache entry counts only for the same file size and modification time. */
    static double cachedDurationSeconds(JSONObject cache, String fileName, long size, long modifiedAt) {
        JSONObject known = cache == null ? null : cache.optJSONObject(fileName);
        if (known == null) return 0;
        if (known.optLong("size", -1) != size || known.optLong("modifiedAt", -1) != modifiedAt) return 0;
        double duration = known.optDouble("duration", 0);
        return Double.isFinite(duration) && duration > 0 ? duration : 0;
    }

    private void appendMediaStoreTracks(JSONArray result, Set<String> seenNames) {
        if (context == null) return;
        try {
            android.content.ContentResolver resolver = context.getContentResolver();
            Uri uri = MediaStore.Audio.Media.EXTERNAL_CONTENT_URI;
            String[] projection = new String[]{
                    MediaStore.Audio.Media._ID,
                    MediaStore.Audio.Media.TITLE,
                    MediaStore.Audio.Media.ARTIST,
                    MediaStore.Audio.Media.ALBUM,
                    MediaStore.Audio.Media.DURATION,
                    MediaStore.Audio.Media.SIZE,
                    MediaStore.Audio.Media.DATE_MODIFIED,
                    MediaStore.Audio.Media.DISPLAY_NAME,
                    MediaStore.Audio.Media.DATA
            };
            String selection = MediaStore.Audio.Media.IS_MUSIC + " != 0";
            try (Cursor cursor = resolver.query(uri, projection, selection, null, null)) {
                if (cursor != null) {
                    int idCol = cursor.getColumnIndex(MediaStore.Audio.Media._ID);
                    int titleCol = cursor.getColumnIndex(MediaStore.Audio.Media.TITLE);
                    int artistCol = cursor.getColumnIndex(MediaStore.Audio.Media.ARTIST);
                    int albumCol = cursor.getColumnIndex(MediaStore.Audio.Media.ALBUM);
                    int durationCol = cursor.getColumnIndex(MediaStore.Audio.Media.DURATION);
                    int sizeCol = cursor.getColumnIndex(MediaStore.Audio.Media.SIZE);
                    int dateCol = cursor.getColumnIndex(MediaStore.Audio.Media.DATE_MODIFIED);
                    int nameCol = cursor.getColumnIndex(MediaStore.Audio.Media.DISPLAY_NAME);
                    int dataCol = cursor.getColumnIndex(MediaStore.Audio.Media.DATA);

                    while (cursor.moveToNext() && result.length() < 1000) {
                        String name = nameCol >= 0 ? cursor.getString(nameCol) : null;
                        if (name == null || seenNames.contains(name.toLowerCase(Locale.ROOT))) continue;
                        if (!isAudioFile(name.toLowerCase(Locale.ROOT))) continue;

                        long id = idCol >= 0 ? cursor.getLong(idCol) : 0;
                        Uri contentUri = ContentUris.withAppendedId(uri, id);
                        String path = dataCol >= 0 ? cursor.getString(dataCol) : contentUri.toString();

                        JSONObject item = new JSONObject();
                        item.put("fileName", name);
                        item.put("title", titleCol >= 0 ? cursor.getString(titleCol) : name);
                        item.put("artist", cleanMediaStoreLabel(artistCol >= 0 ? cursor.getString(artistCol) : ""));
                        item.put("album", cleanMediaStoreLabel(albumCol >= 0 ? cursor.getString(albumCol) : ""));
                        item.put("duration", durationCol >= 0 ? cursor.getLong(durationCol) / 1000.0 : 0);
                        item.put("size", sizeCol >= 0 ? cursor.getLong(sizeCol) : 0);
                        item.put("modifiedAt", dateCol >= 0 ? cursor.getLong(dateCol) * 1000L : System.currentTimeMillis());
                        item.put("nativePath", path);
                        item.put("contentUri", contentUri.toString());
                        item.put("origin", "mediastore");
                        result.put(item);
                        seenNames.add(name.toLowerCase(Locale.ROOT));
                    }
                }
            }
        } catch (Exception ignored) {}
    }

    synchronized void saveTrackMetadata(String fileName, JSONObject payload, String coverFile, String libraryId)
            throws IOException, JSONException {
        if (BridgeRequestValidator.safeAudioFileName(fileName) == null) {
            throw new JSONException("Invalid audio file name");
        }
        JSONObject metadata = readMetaForWrite();
        JSONObject entry = new JSONObject();
        entry.put("title", payload.optString("title", fileName));
        entry.put("artist", payload.optString("artist", "Downloaded"));
        entry.put("album", payload.optString("album", "Downloads"));
        entry.put("duration", payload.optDouble("duration", 0));
        String source = payload.optString("source", "");
        if (source.equals("spotify") || source.equals("youtube") || source.equals("instagram")) {
            entry.put("origin", source);
        }
        String externalId = externalIdFor(payload, source);
        if (externalId != null) entry.put("externalId", externalId);
        if (coverFile != null) entry.put("coverFile", coverFile);
        if (payload.optBoolean("podcast", false)) entry.put("podcast", true);
        if ("video".equals(payload.optString("mode", ""))) {
            int height = 0;
            try {
                height = Integer.parseInt(payload.optString("quality", "").trim());
            } catch (NumberFormatException ignored) {
                height = 0;
            }
            if (height > 0) entry.put("videoHeight", height);
        }
        entry.put("libraryId", libraryId);
        entry.put("updatedAt", System.currentTimeMillis());
        metadata.put(fileName, entry);
        writeAtomically(new File(musicDirectory, META_FILE), metadata.toString());
    }

    /** The whole per-file metadata map, for read-modify passes like transfer. */
    synchronized JSONObject metaSnapshot() {
        return readJsonObject(new File(musicDirectory, META_FILE));
    }

    /** Writes one metadata entry for a pulled track; the record arrives fully formed. */
    synchronized void writeMetaEntry(String fileName, JSONObject meta) throws IOException, JSONException {
        if (BridgeRequestValidator.safePulledAudioFileName(fileName) == null) {
            throw new JSONException("Invalid audio file name");
        }
        meta.put("updatedAt", System.currentTimeMillis());
        JSONObject metadata = readMetaForWrite();
        metadata.put(fileName, meta);
        writeAtomically(new File(musicDirectory, META_FILE), metadata.toString());
    }

    /**
     * Points an existing record at a replacement file (codec migration): the
     * new name gains the old record (plus the old name in
     * {@code previousFileNames}, so likes and lists survive the rename) and
     * the old key disappears, atomically.
     */
    synchronized void replaceTrackMeta(String oldFileName, String newFileName, String libraryId) throws IOException, JSONException {
        if (BridgeRequestValidator.safePulledAudioFileName(oldFileName) == null
                || BridgeRequestValidator.safePulledAudioFileName(newFileName) == null) {
            throw new JSONException("Invalid audio file name");
        }
        JSONObject metadata = readMetaForWrite();
        JSONObject oldEntry = metadata.optJSONObject(oldFileName);
        if (oldEntry == null || !libraryId.equals(oldEntry.optString("libraryId", ""))) {
            throw new JSONException("Eski kayit bulunamadi.");
        }
        JSONObject updated = new JSONObject(oldEntry.toString());
        JSONArray previous = updated.optJSONArray("previousFileNames");
        if (previous == null) previous = new JSONArray();
        boolean seen = false;
        for (int index = 0; index < previous.length(); index++) {
            if (oldFileName.equals(previous.optString(index))) {
                seen = true;
                break;
            }
        }
        if (!seen) previous.put(oldFileName);
        updated.put("previousFileNames", previous);
        updated.put("updatedAt", System.currentTimeMillis());
        metadata.put(newFileName, updated);
        metadata.remove(oldFileName);
        writeAtomically(new File(musicDirectory, META_FILE), metadata.toString());
    }

    /** The stored library state (likes, playlists), or null when there is none yet. */
    synchronized JSONObject libraryStateOrNull() {
        File file = new File(musicDirectory, LIBRARY_FILE);
        if (!file.isFile()) return null;
        try {
            JSONObject parsed = new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
            // writeLibrary() stores the state at the top level with its
            // revision envelope, while callers send it wrapped as
            // {"state": ...}. Accept both shapes and never leak the envelope.
            JSONObject nested = parsed.optJSONObject("state");
            JSONObject state = nested != null ? nested : parsed;
            if (!state.has("likedIds") && !state.has("playlists") && !state.has("removedTrackIds")) {
                return null;
            }
            return publicLibraryState(state);
        } catch (IOException | JSONException error) {
            return null;
        }
    }

    synchronized boolean deleteTrack(String fileName) throws IOException, JSONException {
        String safeName = BridgeRequestValidator.safePulledAudioFileName(fileName);
        if (safeName == null) return false;
        File audio = safeChild(safeName);
        if (audio == null || !audio.isFile()) return false;

        JSONObject metadata;
        try {
            metadata = readMetaForWrite();
        } catch (IOException unreadable) {
            // The song still goes; the unreadable record file is left as it is.
            if (!audio.delete()) throw new IOException("Audio file could not be deleted");
            return true;
        }
        JSONObject entry = metadata.optJSONObject(safeName);
        if (!audio.delete()) throw new IOException("Audio file could not be deleted");
        if (entry != null) {
            String coverFile = entry.optString("coverFile", "");
            // A transfer can hand two songs the same picture; it goes with the last one.
            File cover = coverSharedWithOther(metadata, safeName, coverFile) ? null : safeChild(coverFile);
            if (cover != null && cover.isFile()) cover.delete();
        }
        metadata.remove(safeName);
        writeAtomically(new File(musicDirectory, META_FILE), metadata.toString());
        return true;
    }

    static final class UploadSaveResult {
        final String name;
        final boolean skipped;

        UploadSaveResult(String name, boolean skipped) {
            this.name = name;
            this.skipped = skipped;
        }
    }

    /**
     * Persists a locally uploaded audio or video file into the app's Musics
     * directory without overwriting a different file of the same name.
     */
    synchronized UploadSaveResult saveUploadedMedia(String requestedName, File stagedFile, boolean videoHint, double durationSeconds)
            throws IOException, JSONException {
        File existing = new File(musicDirectory, requestedName);
        long incomingSize = stagedFile.length();
        if (existing.isFile() && existing.length() == incomingSize) {
            stagedFile.delete();
            if (videoHint || durationSeconds > 0) {
                recordUploadMetaIfNeeded(requestedName, videoHint, durationSeconds);
            }
            return new UploadSaveResult(requestedName, true);
        }

        String finalName = uniqueUploadName(requestedName);
        File target = new File(musicDirectory, finalName);
        try {
            Files.move(stagedFile.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException fallback) {
            Files.move(stagedFile.toPath(), target.toPath());
        }
        if (videoHint || durationSeconds > 0) {
            recordUploadMetaIfNeeded(finalName, videoHint, durationSeconds);
        }
        return new UploadSaveResult(finalName, false);
    }

    private void recordUploadMetaIfNeeded(String fileName, boolean videoHint, double durationSeconds)
            throws IOException, JSONException {
        JSONObject metadata = readMetaForWrite();
        JSONObject existing = metadata.optJSONObject(fileName);
        JSONObject entry = existing == null ? new JSONObject() : new JSONObject(existing.toString());
        if (!entry.has("title")) {
            int dot = fileName.lastIndexOf('.');
            entry.put("title", dot > 0 ? fileName.substring(0, dot) : fileName);
        }
        if (videoHint) entry.put("video", true);
        if (durationSeconds > 0 && entry.optDouble("duration", 0) <= 0) {
            entry.put("duration", durationSeconds);
        }
        entry.put("updatedAt", System.currentTimeMillis());
        metadata.put(fileName, entry);
        writeAtomically(new File(musicDirectory, META_FILE), metadata.toString());
    }

    private String uniqueUploadName(String requestedName) {
        File candidate = new File(musicDirectory, requestedName);
        if (!candidate.exists()) return requestedName;
        int dot = requestedName.lastIndexOf('.');
        String stem = dot > 0 ? requestedName.substring(0, dot) : requestedName;
        String ext = dot > 0 ? requestedName.substring(dot) : "";
        for (int index = 2; index < 10_000; index++) {
            String nextName = stem + " (" + index + ")" + ext;
            if (!new File(musicDirectory, nextName).exists()) return nextName;
        }
        return stem + " (" + System.currentTimeMillis() + ")" + ext;
    }

    private static boolean coverSharedWithOther(JSONObject metadata, String fileName, String coverFile) {
        if (coverFile == null || coverFile.isEmpty()) return false;
        java.util.Iterator<String> keys = metadata.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            if (key.equals(fileName)) continue;
            JSONObject other = metadata.optJSONObject(key);
            if (other != null && coverFile.equalsIgnoreCase(other.optString("coverFile", ""))) return true;
        }
        return false;
    }

    /**
     * Two settings bundles, kept apart on purpose.
     *
     * The pulled one is what another device handed this phone; the staged one
     * is what this phone offers to others. They used to share a file, so the
     * phone's own staging - which refreshes on its own every twenty minutes -
     * quietly overwrote whatever it had just received, and the keys, per-song
     * remixes and play counts that arrived in a transfer were gone before the
     * page could adopt them.
     */
    synchronized JSONObject readSharedSettings() {
        return readBundle(SHARED_SETTINGS_FILE);
    }

    /** Stores a validated bundle received from another device. */
    synchronized void writeSharedSettings(JSONObject bundle) throws IOException {
        writeAtomically(new File(musicDirectory, SHARED_SETTINGS_FILE), bundle.toString());
    }

    /** What this phone offers to a device pulling from it; null when none. */
    synchronized JSONObject readStagedSettings() {
        return readBundle(STAGED_SETTINGS_FILE);
    }

    /** Stores what this phone offers; never touches what it received. */
    synchronized void writeStagedSettings(JSONObject bundle) throws IOException {
        writeAtomically(new File(musicDirectory, STAGED_SETTINGS_FILE), bundle.toString());
    }

    private JSONObject readBundle(String name) {
        File file = new File(musicDirectory, name);
        if (!file.isFile()) return null;
        try {
            return new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
        } catch (IOException | JSONException error) {
            return null;
        }
    }

    /** The permanent provider id stored for a download, or null when invalid. */
    static String externalIdFor(JSONObject payload, String source) {
        if ("youtube".equals(source)) {
            String videoId = payload.optString("videoId", "");
            return videoId.matches("[A-Za-z0-9_-]{6,20}") ? "youtube-" + videoId : null;
        }
        if ("spotify".equals(source)) {
            String spotifyId = normalizeExternalId("spotify-" + payload.optString("spotifyId", ""));
            return spotifyId.endsWith("-") ? null : spotifyId;
        }
        if ("instagram".equals(source)) {
            TurkifyInstagram.Link link = TurkifyInstagram.parse(payload.optString("instagramUrl", ""));
            return link == null ? null : "instagram-" + link.shortcode;
        }
        return null;
    }

    /**
     * The web sends a Spotify track's id already prefixed ("spotify-abc"), so
     * downloads up to 1.1.11 stored "spotify-spotify-abc" and their rows never
     * matched the search hit. Reads and writes both collapse the doubled prefix.
     */
    static String normalizeExternalId(String externalId) {
        String value = externalId == null ? "" : externalId;
        while (value.startsWith("spotify-spotify-")) {
            value = value.substring("spotify-".length());
        }
        return value;
    }

    File safeChild(String fileName) {
        if (fileName == null || fileName.isBlank() || fileName.contains("/") || fileName.contains("\\")) {
            return null;
        }
        try {
            File child = new File(musicDirectory, fileName);
            if (child.getCanonicalFile().getParentFile().equals(musicDirectory.getCanonicalFile())) {
                if (child.exists()) return child;
            }
            for (File fallback : fallbackDirectories) {
                File fbChild = new File(fallback, fileName);
                if (fbChild.getCanonicalFile().getParentFile().equals(fallback.getCanonicalFile())) {
                    if (fbChild.exists()) return fbChild;
                }
            }
            // Return target in primary musicDirectory if new file
            return child.getCanonicalFile().getParentFile().equals(musicDirectory.getCanonicalFile()) ? child : null;
        } catch (IOException error) {
            return null;
        }
    }

    private static void copyOptional(JSONObject source, JSONObject target, String key) throws JSONException {
        String value = source.optString(key, "");
        if (!value.isBlank()) target.put(key, value);
    }

    private static JSONObject readJsonObject(File file) {
        if (!file.isFile()) return new JSONObject();
        try {
            return new JSONObject(withoutBom(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8)));
        } catch (IOException | JSONException error) {
            return new JSONObject();
        }
    }

    /** A file saved by a Windows editor may start with a byte-order mark; org.json rejects it. */
    private static String withoutBom(String text) {
        return text.startsWith("\uFEFF") ? text.substring(1) : text;
    }

    /**
     * The metadata map for a read-modify-write pass. A file that is there but
     * will not parse is refused rather than read as empty: writing an empty
     * map plus one entry back wiped every other title, cover and library id
     * on the next download, delete or transfer.
     */
    private JSONObject readMetaForWrite() throws IOException {
        File file = new File(musicDirectory, META_FILE);
        if (!file.isFile()) return new JSONObject();
        String text = withoutBom(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
        if (text.trim().isEmpty()) return new JSONObject();
        try {
            return new JSONObject(text);
        } catch (JSONException error) {
            throw new IOException("Muzik kayit dosyasi okunamadi; uzerine yazilmadi.", error);
        }
    }

    private static void writeAtomically(File target, String content) throws IOException {
        File temporary = new File(target.getParentFile(), target.getName() + "." + UUID.randomUUID() + ".tmp");
        try {
            Files.write(temporary.toPath(), content.getBytes(StandardCharsets.UTF_8));
            try {
                Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException atomicMoveError) {
                Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
        } finally {
            Files.deleteIfExists(temporary.toPath());
        }
    }
}
