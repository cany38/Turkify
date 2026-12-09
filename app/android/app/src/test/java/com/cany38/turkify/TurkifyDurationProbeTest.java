package com.cany38.turkify;

import static org.junit.Assert.assertEquals;

import org.json.JSONObject;
import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

public class TurkifyDurationProbeTest {
    @Test
    public void readsDurationFromAWebmEbmlHeader() throws Exception {
        ByteArrayOutputStream stream = new ByteArrayOutputStream();
        // Segment, unknown size: the parser must still descend into it.
        stream.write(new byte[] {0x18, 0x53, (byte) 0x80, 0x67, (byte) 0xFF});
        // Info, 14 bytes of children.
        stream.write(new byte[] {0x15, 0x49, (byte) 0xA9, 0x66, (byte) 0x8E});
        // TimestampScale = 1,000,000 ns (the Matroska millisecond default).
        stream.write(new byte[] {0x2A, (byte) 0xD7, (byte) 0xB1, (byte) 0x83, 0x0F, 0x42, 0x40});
        // Duration = 123.456 timestamp units.
        stream.write(new byte[] {0x44, (byte) 0x89, (byte) 0x84});
        stream.write(ByteBuffer.allocate(4).order(ByteOrder.BIG_ENDIAN).putFloat(123.456f).array());

        byte[] data = stream.toByteArray();
        double seconds = TurkifyDurationProbe.parseWebmDurationSeconds(data, data.length);
        assertEquals(0.123456, seconds, 0.001);
    }

    @Test
    public void missingInfoOrMissingDurationIsZero() throws Exception {
        byte[] noInfo = new byte[] {0x18, 0x53, (byte) 0x80, 0x67, (byte) 0xFF};
        assertEquals(0, TurkifyDurationProbe.parseWebmDurationSeconds(noInfo, noInfo.length), 0);

        ByteArrayOutputStream stream = new ByteArrayOutputStream();
        stream.write(new byte[] {0x15, 0x49, (byte) 0xA9, 0x66, (byte) 0x87});
        stream.write(new byte[] {0x2A, (byte) 0xD7, (byte) 0xB1, (byte) 0x83, 0x0F, 0x42, 0x40});
        byte[] data = stream.toByteArray();
        assertEquals(0, TurkifyDurationProbe.parseWebmDurationSeconds(data, data.length), 0);
    }

    @Test
    public void readsDurationWhenSegmentIsLargerThanTheBufferAndDurationComesFirst() throws Exception {
        for (int sizeBytes : new int[] {4, 8}) {
            byte[] data = bigSegment(sizeBytes, 3_000_000L, true);
            assertEquals(0.2, TurkifyDurationProbe.parseWebmDurationSeconds(data, data.length), 0.001);
        }
    }

    private static byte[] bigSegment(int sizeBytes, long segmentSize, boolean durationFirst) throws Exception {
        ByteArrayOutputStream stream = new ByteArrayOutputStream();
        stream.write(new byte[] {0x18, 0x53, (byte) 0x80, 0x67});
        stream.write(encodeVint(segmentSize, sizeBytes));
        stream.write(new byte[] {0x15, 0x49, (byte) 0xA9, 0x66, (byte) 0x8E});

        byte[] duration = new byte[] {0x44, (byte) 0x89, (byte) 0x84,
                0x43, 0x48, 0x00, 0x00}; // 200.0f
        byte[] timestamp = new byte[] {0x2A, (byte) 0xD7, (byte) 0xB1, (byte) 0x83, 0x0F, 0x42, 0x40};
        stream.write(durationFirst ? duration : timestamp);
        stream.write(durationFirst ? timestamp : duration);
        return stream.toByteArray();
    }

    private static byte[] encodeVint(long value, int length) {
        byte[] bytes = new byte[length];
        long remaining = value;
        for (int index = length - 1; index >= 0; index -= 1) {
            bytes[index] = (byte) (remaining & 0xFF);
            remaining >>= 8;
        }
        bytes[0] |= (byte) (0x80 >> (length - 1));
        return bytes;
    }

    @Test
    public void durationCacheNeedsTheSameSizeAndModificationTime() throws Exception {
        JSONObject cache = new JSONObject();
        cache.put("track.webm", new JSONObject()
                .put("size", 1200L)
                .put("modifiedAt", 42L)
                .put("duration", 201.5));

        assertEquals(201.5, TurkifyStorage.cachedDurationSeconds(cache, "track.webm", 1200, 42), 0);
        assertEquals(0, TurkifyStorage.cachedDurationSeconds(cache, "track.webm", 1201, 42), 0);
        assertEquals(0, TurkifyStorage.cachedDurationSeconds(cache, "track.webm", 1200, 43), 0);
        assertEquals(0, TurkifyStorage.cachedDurationSeconds(cache, "other.webm", 1200, 42), 0);
    }
}
