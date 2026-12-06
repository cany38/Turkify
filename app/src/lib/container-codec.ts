import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";

const OGG_OPUS = Buffer.from("OpusHead", "ascii");
const OGG_VORBIS = Buffer.from([0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]);
const WEBM_OPUS = Buffer.from("A_OPUS", "ascii");
const WEBM_VORBIS = Buffer.from("A_VORBIS", "ascii");

export type ContainerAudioCodec = "opus" | "vorbis";

/**
 * Identifies the audio codec from the container itself, not the file name.
 *
 * Ogg may carry Opus or Vorbis and WebM may carry either as well, so an
 * extension cannot answer this. The codec signatures live in the first
 * headers, which is enough when the normal ffmpeg probe is unavailable.
 */
export async function sniffContainerCodec(filePath: string): Promise<ContainerAudioCodec | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const data = buffer.subarray(0, bytesRead);

    if (data.length >= 4 && data.toString("ascii", 0, 4) === "OggS") {
      if (data.includes(OGG_OPUS)) return "opus";
      if (data.includes(OGG_VORBIS)) return "vorbis";
      return null;
    }

    // EBML header used by WebM/Matroska.
    if (
      data.length >= 4 &&
      data[0] === 0x1a &&
      data[1] === 0x45 &&
      data[2] === 0xdf &&
      data[3] === 0xa3
    ) {
      if (data.includes(WEBM_OPUS)) return "opus";
      if (data.includes(WEBM_VORBIS)) return "vorbis";
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}