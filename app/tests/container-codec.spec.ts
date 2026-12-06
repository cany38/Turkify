import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { sniffContainerCodec } from "../src/lib/container-codec";
import { inferDownloadedFormatInfo } from "../src/lib/format-info-cache";

const EBML = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

test("Ogg and WebM codecs come from the container, not the extension", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-codec-sniff-"));
  try {
    const cases: Array<[string, Buffer, "opus" | "vorbis"]> = [
      ["opus.ogg", Buffer.concat([Buffer.from("OggS"), Buffer.alloc(23), Buffer.from("OpusHead")]), "opus"],
      ["vorbis.ogg", Buffer.concat([Buffer.from("OggS"), Buffer.alloc(23), Buffer.from([0x01]), Buffer.from("vorbis")]), "vorbis"],
      ["opus.webm", Buffer.concat([EBML, Buffer.alloc(16), Buffer.from("A_OPUS")]), "opus"],
      ["vorbis.webm", Buffer.concat([EBML, Buffer.alloc(16), Buffer.from("A_VORBIS")]), "vorbis"],
    ];
    for (const [name, bytes, codec] of cases) {
      const file = path.join(dir, name);
      await fs.writeFile(file, bytes);
      await expect(sniffContainerCodec(file)).resolves.toBe(codec);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("ambiguous Ogg/WebM extensions do not guess a codec", () => {
  expect(inferDownloadedFormatInfo("track.ogg", 1000, 10)).toBeNull();
  expect(inferDownloadedFormatInfo("track.oga", 1000, 10)).toBeNull();
  expect(inferDownloadedFormatInfo("track.webm", 1000, 10)).toBeNull();
  expect(inferDownloadedFormatInfo("clip.webm", 1000, 10, true)).toBeNull();
  expect(inferDownloadedFormatInfo("track.opus", 1000, 10)?.codec).toBe("opus");
  expect(inferDownloadedFormatInfo("track.mp3", 1000, 10)?.codec).toBe("mp3");
});