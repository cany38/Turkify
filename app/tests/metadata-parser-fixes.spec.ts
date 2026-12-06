import { expect, test } from "@playwright/test";

import { decodeId3Text, parseFlacHeader } from "../src/lib/track-meta";

function flacWithTotalSamples(totalSamples: number, sampleRate: number): Buffer {
  const buffer = Buffer.alloc(42);
  buffer.write("fLaC", 0, "ascii");
  buffer[4] = 0x80;
  buffer[7] = 34;
  const data = 8;
  buffer[data + 10] = (sampleRate >> 12) & 0xff;
  buffer[data + 11] = (sampleRate >> 4) & 0xff;
  buffer[data + 12] = (sampleRate & 0x0f) << 4;
  buffer[data + 13] = Math.floor(totalSamples / 0x100000000) & 0x0f;
  const low32 = totalSamples >>> 0;
  buffer[data + 14] = (low32 >>> 24) & 0xff;
  buffer[data + 15] = (low32 >>> 16) & 0xff;
  buffer[data + 16] = (low32 >>> 8) & 0xff;
  buffer[data + 17] = low32 & 0xff;
  return buffer;
}

test("Windows-1254 punctuation bytes are decoded instead of C1 controls", () => {
  const decoded = decodeId3Text(Buffer.from([0x80, 0x93, 0x94, 0x99, 0xd0, 0x20, 0xfd]), 0x00);
  expect(decoded).toBe("€“”™Ğ ı");
});

test("FLAC totalSamples above 2^31 does not overflow the duration", () => {
  expect(parseFlacHeader(flacWithTotalSamples(3_000_000_000, 48_000)).duration).toBe(62_500);
});