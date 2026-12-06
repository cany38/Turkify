import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getAudioDurationFallback, parseOggHeader } from "../src/lib/track-meta";

function oggPage(data: Buffer, granule: number): Buffer {
  const segments: number[] = [];
  let remaining = data.length;
  while (remaining >= 255) {
    segments.push(255);
    remaining -= 255;
  }
  segments.push(remaining);
  const header = Buffer.alloc(27 + segments.length);
  header.write("OggS", 0, "ascii");
  header.writeBigInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(1, 14);
  header[26] = segments.length;
  segments.forEach((length, index) => {
    header[27 + index] = length;
  });
  return Buffer.concat([header, data]);
}

function vorbisIdPage(sampleRate: number, granule: number): Buffer {
  const data = Buffer.alloc(30);
  data.write("\x01vorbis", 0, "ascii");
  data[11] = 2;
  data.writeUInt32LE(sampleRate, 12);
  data[29] = 1;
  return oggPage(data, granule);
}

function opusHeadPage(granule: number, preSkip: number): Buffer {
  const data = Buffer.alloc(19);
  data.write("OpusHead", 0, "ascii");
  data[8] = 1;
  data[9] = 2;
  data.writeUInt16LE(preSkip, 10);
  data.writeUInt32LE(48000, 12);
  return oggPage(data, granule);
}

function opusTagsPage(title: string): Buffer {
  const vendor = Buffer.from("test", "utf8");
  const comment = Buffer.from(`TITLE=${title}`, "utf8");
  const data = Buffer.alloc(8 + 4 + vendor.length + 4 + 4 + comment.length);
  data.write("OpusTags", 0, "ascii");
  data.writeUInt32LE(vendor.length, 8);
  vendor.copy(data, 12);
  data.writeUInt32LE(1, 12 + vendor.length);
  data.writeUInt32LE(comment.length, 16 + vendor.length);
  comment.copy(data, 20 + vendor.length);
  return oggPage(data, 0);
}

test("Ogg duration uses the last granule and the Vorbis sample rate", () => {
  const parsed = parseOggHeader(Buffer.concat([
    vorbisIdPage(44_100, 4_410),
    oggPage(Buffer.from("audio", "ascii"), 88_200),
  ]));
  expect(parsed.sampleRate).toBe(44_100);
  expect(parsed.duration).toBe(2);
});

test("Opus duration uses the 48 kHz granule clock and subtracts pre-skip", () => {
  const parsed = parseOggHeader(Buffer.concat([
    opusHeadPage(0, 312),
    oggPage(Buffer.from("audio", "ascii"), 96_000),
  ]));
  expect(parsed.sampleRate).toBe(48_000);
  expect(parsed.preSkip).toBe(312);
  expect(parsed.duration).toBe(1.99);
});

test("OpusTags comments are read with the full 8-byte signature", () => {
  const parsed = parseOggHeader(Buffer.concat([
    opusHeadPage(0, 312),
    opusTagsPage("Opus Song"),
  ]));
  expect(parsed.tags?.title).toBe("Opus Song");
});

test("Ogg duration fallback reads the last page beyond the 128 KiB head", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-ogg-tail-"));
  try {
    const file = path.join(dir, "long.opus");
    const head = opusHeadPage(48_000, 312);
    const tail = oggPage(Buffer.from("end", "ascii"), 5_760_000);
    await fs.writeFile(file, Buffer.concat([head, Buffer.alloc(150 * 1024), tail]));
    await expect(getAudioDurationFallback(file)).resolves.toBe(119.99);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});