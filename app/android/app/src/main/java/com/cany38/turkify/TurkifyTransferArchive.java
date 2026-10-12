package com.cany38.turkify;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/** Writes the same v1 tar contract as the desktop "Send to iPhone" export. */
final class TurkifyTransferArchive {
    static final int BLOCK = 512;
    static final long MAX_AUDIO_BYTES = 200L * 1024L * 1024L;
    private static final long MAX_COVER_BYTES = 5L * 1024L * 1024L;
    private static final Set<String> AUDIO_EXTENSIONS = new HashSet<>(Arrays.asList(
            ".mp3", ".m4a", ".opus", ".ogg", ".oga", ".webm", ".wav", ".flac", ".aac"));
    private static final Set<String> COVER_EXTENSIONS = new HashSet<>(Arrays.asList(
            ".jpg", ".jpeg", ".png", ".webp"));

    private TurkifyTransferArchive() {}

    static final class Summary {
        final int tracks;
        final int covers;
        final long bytes;
        final int skippedLarge;

        Summary(int tracks, int covers, long bytes, int skippedLarge) {
            this.tracks = tracks;
            this.covers = covers;
            this.bytes = bytes;
            this.skippedLarge = skippedLarge;
        }
    }

    private static final class ArchiveFile {
        final String name;
        final File file;

        ArchiveFile(String name, File file) {
            this.name = name;
            this.file = file;
        }
    }

    static Summary write(
            File output,
            File musicDirectory,
            JSONObject library,
            JSONObject settings,
            long createdAt
    ) throws IOException, JSONException {
        JSONObject metadata = readJsonObject(new File(musicDirectory, ".turkify-meta.json"));
        List<JSONObject> tracks = new ArrayList<>();
        List<ArchiveFile> files = new ArrayList<>();
        int skippedLarge = 0;
        int covers = 0;
        Set<String> seenIdentities = new HashSet<>();
        File[] entries = musicDirectory.listFiles();
        if (entries == null) entries = new File[0];
        Arrays.sort(entries, Comparator.comparing(File::getName, String.CASE_INSENSITIVE_ORDER));
        Set<String> hidden = removedIds(library);

        for (File audio : entries) {
            if (!audio.isFile() || audio.getName().startsWith(".")) continue;
            String fileName = audio.getName();
            String ext = extension(fileName);
            if (!AUDIO_EXTENSIONS.contains(ext)) continue;
            long size = audio.length();
            if (size <= 0) continue;
            if (size > MAX_AUDIO_BYTES) {
                skippedLarge += 1;
                continue;
            }

            JSONObject record = metadata.optJSONObject(fileName);
            String libraryId = optionalString(record, "libraryId");
            String trackId = libraryId.isEmpty() ? "disk-" + fileName : "download-" + libraryId;
            if (hidden.contains(trackId)) continue;
            String identity = identityKey(record);
            if (!identity.isEmpty() && !seenIdentities.add(identity)) continue;

            String number = String.format(Locale.ROOT, "%05d", tracks.size() + 1);
            String entry = "media/" + number + ext;
            String stem = fileName.substring(0, fileName.length() - ext.length());
            File cover = findCover(musicDirectory, record, stem);
            JSONObject track = new JSONObject()
                    .put("trackId", trackId)
                    .put("entry", entry)
                    .put("fileName", fileName)
                    .put("size", size)
                    .put("title", valueOr(record, "title", stem))
                    .put("artist", valueOr(record, "artist", ""))
                    .put("album", valueOr(record, "album", ""))
                    .put("duration", record == null ? 0 : record.optDouble("duration", 0));
            String origin = optionalString(record, "origin");
            String externalId = TurkifyStorage.normalizeExternalId(optionalString(record, "externalId"));
            if (origin.equals("youtube") || origin.equals("spotify")) track.put("origin", origin);
            if (!externalId.isEmpty()) track.put("externalId", externalId);
            if (!libraryId.isEmpty()) track.put("libraryId", libraryId);
            JSONArray previous = record == null ? null : record.optJSONArray("previousFileNames");
            if (previous != null && previous.length() > 0) track.put("previousFileNames", previous);
            if (cover != null) {
                String coverExt = extension(cover.getName());
                String coverEntry = "covers/" + number + coverExt;
                track.put("cover", new JSONObject()
                        .put("entry", coverEntry)
                        .put("fileName", cover.getName())
                        .put("size", cover.length()));
                files.add(new ArchiveFile(coverEntry, cover));
                covers += 1;
            }
            files.add(new ArchiveFile(entry, audio));
            tracks.add(track);
        }

        JSONArray trackArray = new JSONArray();
        for (JSONObject track : tracks) trackArray.put(track);
        JSONObject manifest = new JSONObject()
                .put("format", "turkify-transfer")
                .put("version", 1)
                .put("createdAt", createdAt)
                .put("tracks", trackArray)
                .put("library", library == null ? JSONObject.NULL : library)
                .put("settings", settings == null ? JSONObject.NULL : settings);
        byte[] manifestBytes = manifest.toString().getBytes(StandardCharsets.UTF_8);

        File parent = output.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("Transfer archive directory could not be created");
        }
        File temporary = new File(parent == null ? output.getParentFile() : parent, output.getName() + ".tmp");
        if (temporary.exists() && !temporary.delete()) throw new IOException("Old transfer archive could not be replaced");
        long totalBytes = 0;
        try {
            try (OutputStream raw = new BufferedOutputStream(new FileOutputStream(temporary))) {
                writeEntry(raw, "turkify-transfer.json", manifestBytes, createdAt / 1000L);
                totalBytes += BLOCK + padded(manifestBytes.length);
                for (ArchiveFile file : files) {
                    writeHeader(raw, file.name, file.file.length(), createdAt / 1000L);
                    copyFile(raw, file.file);
                    writeZeros(raw, padding(file.file.length()));
                    totalBytes += BLOCK + padded(file.file.length());
                }
                writeZeros(raw, BLOCK * 2L);
                totalBytes += BLOCK * 2L;
            }
            try {
                Files.move(temporary.toPath(), output.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException atomicMoveError) {
                Files.move(temporary.toPath(), output.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException | RuntimeException error) {
            temporary.delete();
            throw error;
        }
        return new Summary(tracks.size(), covers, totalBytes, skippedLarge);
    }

    private static File findCover(File directory, JSONObject record, String stem) {
        List<String> candidates = new ArrayList<>();
        String stored = optionalString(record, "coverFile");
        if (!stored.isEmpty()) candidates.add(stored);
        for (String ext : Arrays.asList(".jpg", ".jpeg", ".png", ".webp")) candidates.add(stem + ext);
        for (String name : candidates) {
            if (!name.equals(new File(name).getName())) continue;
            if (!COVER_EXTENSIONS.contains(extension(name))) continue;
            File file = new File(directory, name);
            if (file.isFile() && file.length() > 0 && file.length() <= MAX_COVER_BYTES) return file;
        }
        return null;
    }

    private static Set<String> removedIds(JSONObject library) {
        Set<String> out = new HashSet<>();
        if (library == null) return out;
        JSONArray removed = library.optJSONArray("removedTrackIds");
        if (removed == null) return out;
        for (int index = 0; index < removed.length(); index++) out.add(removed.optString(index, ""));
        return out;
    }

    private static String valueOr(JSONObject object, String key, String fallback) {
        if (object == null) return fallback;
        String value = object.optString(key, "");
        return value.isEmpty() ? fallback : value;
    }

    private static String optionalString(JSONObject object, String key) {
        return object == null ? "" : object.optString(key, "").trim();
    }

    static String identityKey(JSONObject record) {
        String externalId = TurkifyStorage.normalizeExternalId(optionalString(record, "externalId"));
        if (externalId.isEmpty()) return "";
        return optionalString(record, "origin").toLowerCase(Locale.ROOT)
                + "|" + externalId.toLowerCase(Locale.ROOT);
    }

    private static JSONObject readJsonObject(File file) {
        if (!file.isFile()) return new JSONObject();
        try {
            byte[] bytes = java.nio.file.Files.readAllBytes(file.toPath());
            return new JSONObject(new String(bytes, StandardCharsets.UTF_8));
        } catch (IOException | JSONException error) {
            return new JSONObject();
        }
    }

    private static String extension(String name) {
        int dot = name.lastIndexOf('.');
        return dot <= 0 ? "" : name.substring(dot).toLowerCase(Locale.ROOT);
    }

    private static void writeEntry(OutputStream output, String name, byte[] content, long mtime) throws IOException {
        writeHeader(output, name, content.length, mtime);
        output.write(content);
        writeZeros(output, padding(content.length));
    }

    private static void writeHeader(OutputStream output, String name, long size, long mtime) throws IOException {
        byte[] header = new byte[BLOCK];
        byte[] nameBytes = name.getBytes(StandardCharsets.US_ASCII);
        if (nameBytes.length > 100) throw new IOException("Tar entry name too long");
        System.arraycopy(nameBytes, 0, header, 0, nameBytes.length);
        writeOctal(header, 100, 8, 0644);
        writeOctal(header, 108, 8, 0);
        writeOctal(header, 116, 8, 0);
        writeOctal(header, 124, 12, size);
        writeOctal(header, 136, 12, mtime);
        Arrays.fill(header, 148, 156, (byte) 0x20);
        header[156] = '0';
        byte[] magic = "ustar\00000".getBytes(StandardCharsets.US_ASCII);
        System.arraycopy(magic, 0, header, 257, magic.length);
        long checksum = 0;
        for (byte value : header) checksum += value & 0xff;
        byte[] checksumBytes = String.format(Locale.ROOT, "%06o", checksum).getBytes(StandardCharsets.US_ASCII);
        System.arraycopy(checksumBytes, 0, header, 148, checksumBytes.length);
        header[154] = 0;
        header[155] = ' ';
        output.write(header);
    }

    private static void writeOctal(byte[] target, int offset, int length, long value) {
        String text = Long.toOctalString(Math.max(0, value));
        int digits = length - 1;
        if (text.length() > digits) text = text.substring(text.length() - digits);
        int start = offset + digits - text.length();
        for (int index = offset; index < offset + digits; index++) target[index] = '0';
        byte[] bytes = text.getBytes(StandardCharsets.US_ASCII);
        System.arraycopy(bytes, 0, target, start, bytes.length);
        target[offset + length - 1] = 0;
    }

    private static void copyFile(OutputStream output, File file) throws IOException {
        try (BufferedInputStream input = new BufferedInputStream(new FileInputStream(file))) {
            byte[] buffer = new byte[64 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
        }
    }

    private static long padded(long size) {
        return BLOCK + padding(size);
    }

    private static long padding(long size) {
        return (BLOCK - (size % BLOCK)) % BLOCK;
    }

    private static void writeZeros(OutputStream output, long count) throws IOException {
        byte[] zeros = new byte[BLOCK];
        while (count > 0) {
            int amount = (int) Math.min(count, zeros.length);
            output.write(zeros, 0, amount);
            count -= amount;
        }
    }
}
