package com.cany38.turkify;

import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMetadataRetriever;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * Reads a playable duration for files whose metadata record has none.
 *
 * The first pass is a small EBML/WebM header parser. It only touches the
 * first 64 KB, which keeps a large Opus library responsive and works even on
 * devices whose MediaMetadataRetriever refuses WebM. Android's own extractors
 * are the fallbacks for everything else.
 */
final class TurkifyDurationProbe {
    private static final int HEADER_BYTES = 64 * 1024;
    private static final long SEGMENT_ID = 0x18538067L;
    private static final long INFO_ID = 0x1549A966L;
    private static final long TIMESTAMP_SCALE_ID = 0x2AD7B1L;
    private static final long DURATION_ID = 0x4489L;

    private TurkifyDurationProbe() {}

    static double fromFile(File file) {
        if (file == null || !file.isFile()) return 0;
        double duration = parseWebmDuration(file);
        if (duration > 0) return duration;
        duration = fromMetadataRetriever(file);
        if (duration > 0) return duration;
        return fromMediaExtractor(file);
    }

    private static double parseWebmDuration(File file) {
        byte[] data = new byte[HEADER_BYTES];
        int length;
        try (FileInputStream input = new FileInputStream(file)) {
            length = input.read(data);
        } catch (IOException error) {
            return 0;
        }
        if (length <= 0) return 0;
        return parseWebmDurationSeconds(data, length);
    }

    /** Package-private so a JVM test can feed a real EBML header byte array. */
    static double parseWebmDurationSeconds(byte[] data, int length) {
        if (data == null || length < 2) return 0;
        Info info = new Info();
        scan(data, 0, Math.min(length, data.length), info);
        if (info.duration <= 0) return 0;
        double seconds = info.duration * (info.timestampScale / 1_000_000_000.0);
        return Double.isFinite(seconds) && seconds > 0 ? seconds : 0;
    }

    private static boolean scan(byte[] data, int start, int end, Info info) {
        int offset = start;
        while (offset < end) {
            Element id = readElement(data, offset, end, true);
            if (id == null) return false;
            offset += id.length;
            Element size = readElement(data, offset, end, false);
            if (size == null) return false;
            offset += size.length;
            int payloadStart = offset;

            if (id.value == SEGMENT_ID) {
                if (size.value < 0) return false;
                // A real file's Segment is megabytes long while only the first
                // 64 KB are in the buffer. Clamp its end instead of rejecting it.
                int segmentEnd = size.unknown
                        ? end
                        : (int) Math.min((long) end, (long) payloadStart + size.value);
                if (scan(data, payloadStart, segmentEnd, info)) return true;
                if (size.unknown || (long) payloadStart + size.value >= end) return false;
                offset = (int) (payloadStart + size.value);
                continue;
            }

            if (size.unknown) return false;
            if (size.value < 0 || size.value > end - payloadStart) return false;
            int payloadEnd = payloadStart + (int) size.value;
            if (id.value == INFO_ID) {
                if (scanInfo(data, payloadStart, payloadEnd, info)) return true;
            }
            offset = payloadEnd;
        }
        return info.duration > 0;
    }

    private static boolean scanInfo(byte[] data, int start, int end, Info info) {
        int offset = start;
        while (offset < end) {
            Element id = readElement(data, offset, end, true);
            if (id == null) break;
            offset += id.length;
            Element size = readElement(data, offset, end, false);
            if (size == null) break;
            offset += size.length;
            if (size.value < 0 || size.value > end - offset) break;
            int payloadEnd = offset + (int) size.value;
            if (id.value == TIMESTAMP_SCALE_ID) {
                info.timestampScale = readUnsigned(data, offset, payloadEnd);
            } else if (id.value == DURATION_ID) {
                info.duration = readFloat(data, offset, payloadEnd);
            }
            offset = payloadEnd;
        }
        return info.duration > 0;
    }

    private static long readUnsigned(byte[] data, int start, int end) {
        long value = 0;
        for (int index = start; index < end && index < start + 8; index += 1) {
            value = (value << 8) | (data[index] & 0xff);
        }
        return value;
    }

    private static double readFloat(byte[] data, int start, int end) {
        int size = end - start;
        ByteBuffer buffer = ByteBuffer.wrap(data, start, size).order(ByteOrder.BIG_ENDIAN);
        if (size == 4) return buffer.getFloat();
        if (size == 8) return buffer.getDouble();
        return 0;
    }

    private static Element readElement(byte[] data, int offset, int end, boolean id) {
        if (offset < 0 || offset >= end) return null;
        int length = vintLength(data[offset] & 0xff);
        if (length == 0 || offset + length > end) return null;
        long value = 0;
        for (int index = 0; index < length; index += 1) {
            value = (value << 8) | (data[offset + index] & 0xff);
        }
        if (id) return new Element(value, length, false);
        long unknownMask = (1L << (7 * length)) - 1L;
        long payload = value & unknownMask;
        return new Element(payload, length, payload == unknownMask);
    }

    private static int vintLength(int first) {
        for (int length = 1; length <= 8; length += 1) {
            if ((first & (0x80 >> (length - 1))) != 0) return length;
        }
        return 0;
    }

    private static double fromMetadataRetriever(File file) {
        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        try {
            retriever.setDataSource(file.getAbsolutePath());
            String value = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (value != null) {
                double duration = Double.parseDouble(value) / 1000.0;
                if (Double.isFinite(duration) && duration > 0) return duration;
            }
        } catch (Throwable ignored) {
            // A broken or unsupported container simply falls through.
        } finally {
            try {
                retriever.release();
            } catch (Throwable ignored) {
                // Best effort only.
            }
        }
        return 0;
    }

    private static double fromMediaExtractor(File file) {
        MediaExtractor extractor = new MediaExtractor();
        try {
            extractor.setDataSource(file.getAbsolutePath());
            for (int index = 0; index < extractor.getTrackCount(); index += 1) {
                MediaFormat format = extractor.getTrackFormat(index);
                if (format.containsKey(MediaFormat.KEY_DURATION)) {
                    double duration = format.getLong(MediaFormat.KEY_DURATION) / 1_000_000.0;
                    if (Double.isFinite(duration) && duration > 0) return duration;
                }
            }
        } catch (Throwable ignored) {
            // No readable track, the caller keeps duration at zero.
        } finally {
            try {
                extractor.release();
            } catch (Throwable ignored) {
                // Best effort only.
            }
        }
        return 0;
    }

    private static final class Element {
        final long value;
        final int length;
        final boolean unknown;

        Element(long value, int length, boolean unknown) {
            this.value = value;
            this.length = length;
            this.unknown = unknown;
        }
    }

    private static final class Info {
        long timestampScale = 1_000_000L;
        double duration;
    }
}
