package com.cany38.turkify;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.UUID;

final class TurkifyStorage {
    private static final String LIBRARY_FILE = ".turkify-library.json";
    private static final String META_FILE = ".turkify-meta.json";
    private static final String SHARED_SETTINGS_FILE = ".turkify-shared-settings.json";
    private static final String STAGED_SETTINGS_FILE = ".turkify-staged-settings.json";
    private static final int MAX_LIBRARY_BYTES = 60 * 1024 * 1024;

    private final File musicDirectory;

    TurkifyStorage(Context context) {
        musicDirectory = new File(context.getFilesDir(), "Musics");
        if (!musicDirectory.exists() && !musicDirectory.mkdirs()) {
            throw new IllegalStateException("Musics directory could not be created");
        }
    }

    File musicDirectory() {
        return musicDirectory;
    }

    synchronized JSONObject readLibraryResponse() throws JSONException {
        JSONObject response = new JSONObject();
        File file = new File(musicDirectory, LIBRARY_FILE);
        if (!file.isFile()) {
            response.put("state", JSONObject.NULL);
            return response;
        }
        try {
            response.put("state", new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8)));
        } catch (IOException | JSONException error) {
            response.put("state", JSONObject.NULL);
        }
        return response;
    }

    synchronized JSONObject writeLibrary(String requestBody) throws IOException, JSONException {
        if (requestBody == null || requestBody.getBytes(StandardCharsets.UTF_8).length > MAX_LIBRARY_BYTES) {
            throw new JSONException("Invalid library body");
        }
        JSONObject state = new JSONObject(requestBody).optJSONObject("state");
        if (state == null) throw new JSONException("Library state is required");
        writeAtomically(new File(musicDirectory, LIBRARY_FILE), state.toString());
        return new JSONObject().put("state", state);
    }

    private static boolean isAudioFile(String lowerName) {
        int dot = lowerName.lastIndexOf('.');
        if (dot <= 0) return false;
        String ext = lowerName.substring(dot);
        return ext.equals(".m4a") || ext.equals(".opus") || ext.equals(".mp3") || ext.equals(".ogg")
                || ext.equals(".oga") || ext.equals(".webm") || ext.equals(".wav")
                || ext.equals(".flac") || ext.equals(".aac")
                || ext.equals(".mp4") || ext.equals(".m4v") || ext.equals(".mkv")
                || ext.equals(".mov") || ext.equals(".3gp");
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

    synchronized JSONArray listTracks() throws JSONException {
        JSONObject metadata = readJsonObject(new File(musicDirectory, META_FILE));
        JSONArray result = new JSONArray();
        File[] entries = musicDirectory.listFiles();
        if (entries == null) return result;

        for (File file : entries) {
            if (!file.isFile() || file.getName().startsWith(".") || !isAudioFile(file.getName().toLowerCase())) {
                continue;
            }
            String fileName = file.getName();
            String stem = fileName.substring(0, fileName.lastIndexOf('.'));
            JSONObject meta = metadata.optJSONObject(fileName);
            JSONObject item = new JSONObject();
            item.put("duration", meta == null ? 0 : meta.optDouble("duration", 0));
            item.put("fileName", fileName);
            item.put("title", meta == null ? stem : meta.optString("title", stem));
            item.put("artist", meta == null ? "" : meta.optString("artist", ""));
            item.put("album", meta == null ? "" : meta.optString("album", ""));
            item.put("size", file.length());
            item.put("modifiedAt", file.lastModified());
            item.put("nativePath", file.getAbsolutePath());
            if (meta != null) {
                copyOptional(meta, item, "origin");
                copyOptional(meta, item, "externalId");
                if (item.has("externalId")) {
                    item.put("externalId", normalizeExternalId(item.optString("externalId", "")));
                }
                if (meta.has("videoHeight")) {
                    item.put("videoHeight", meta.optInt("videoHeight", 0));
                }
                // Videos saved before the flag was written still carry a height.
                if (meta.optBoolean("podcast", false) || meta.optInt("videoHeight", 0) > 0) {
                    item.put("podcast", true);
                }
                copyOptional(meta, item, "libraryId");
                // Ids a transfer replaced: the page maps them to this song.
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
        return result;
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
        if (source.equals("spotify") || source.equals("youtube")) entry.put("origin", source);
        String externalId = source.equals("youtube")
                ? "youtube-" + payload.optString("videoId", "")
                : normalizeExternalId("spotify-" + payload.optString("spotifyId", ""));
        if (!externalId.endsWith("-")) entry.put("externalId", externalId);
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
            // writeLibrary() stores the bare state object, while callers send
            // it wrapped as {"state": ...}. Accept both shapes: a bare state
            // carries the id lists at the top level.
            JSONObject nested = parsed.optJSONObject("state");
            if (nested != null) return nested;
            if (parsed.has("likedIds") || parsed.has("playlists") || parsed.has("removedTrackIds")) {
                return parsed;
            }
            return null;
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
        // ".." inside a plain name (e.g. "X ... - Y.mp3") is harmless: the
        // canonical containment check below is what actually jails the file
        // inside the music directory. Rejecting it here only fails real
        // tracks at copy time while listing kept advertising them.
        try {
            File child = new File(musicDirectory, fileName);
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
        Files.write(temporary.toPath(), content.getBytes(StandardCharsets.UTF_8));
        try {
            Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException atomicMoveError) {
            Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }
}
