import {
  DEFAULT_REMIX,
  createRemixChain,
  isDefaultRemix,
  sanitizeRemix,
} from "./audio-effects";
import type { RemixSettings } from "./audio-effects";
import { encodeWav } from "./wav";

/** The layer that pours a remix into a file: the same chain as playback, rendered inside an `OfflineAudioContext`. */

/** Extra render time (s) so the reverb tail is not cut mid-air. */
export const REVERB_TAIL_SECONDS = 2;

/** Upload chunk size (bytes): the save endpoint cuts a single body at ~10 MiB, so larger blobs go up in chunks. */
export const REMIX_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;

/** Blobs at or below this size upload in one request. */
export const REMIX_SINGLE_SHOT_MAX_BYTES = 6 * 1024 * 1024;

export interface RemixUploadChunk {
  index: number;
  start: number;
  end: number;
}

/** Splits a byte range into sequential contiguous chunks; empty for empty/invalid input. */
export function chunkPlan(
  totalBytes: number,
  chunkBytes: number = REMIX_UPLOAD_CHUNK_BYTES,
): RemixUploadChunk[] {
  const total = Number.isFinite(totalBytes) ? Math.max(0, Math.floor(totalBytes)) : 0;
  const size =
    Number.isFinite(chunkBytes) && chunkBytes > 0
      ? Math.floor(chunkBytes)
      : REMIX_UPLOAD_CHUNK_BYTES;
  if (total === 0) return [];
  const out: RemixUploadChunk[] = [];
  let start = 0;
  let index = 0;
  while (start < total) {
    const end = Math.min(total, start + size);
    out.push({ index, start, end });
    start = end;
    index += 1;
  }
  return out;
}

/** Fixed labels used in file names; not translated, they match the presets in `player.tsx` one to one. */
const PRESET_LABELS: { value: RemixSettings; label: string }[] = [
  { value: { speed: 0.8, reverb: 0.2, bass: 0.1 }, label: "Slowed + Reverb" },
  { value: { speed: 1.15, reverb: 0.1, bass: 0 }, label: "Sped Up" },
];

function sameSettings(a: RemixSettings, b: RemixSettings): boolean {
  return a.speed === b.speed && a.reverb === b.reverb && a.bass === b.bass;
}

/** Human-readable label for the settings; two different remixes never share a file name. */
export function remixLabel(settings: RemixSettings): string {
  const config = sanitizeRemix(settings);
  if (isDefaultRemix(config)) return "Normal";
  const preset = PRESET_LABELS.find((entry) => sameSettings(entry.value, config));
  if (preset) return preset.label;
  const parts: string[] = [];
  if (config.speed !== DEFAULT_REMIX.speed) {
    parts.push(`${Math.round(config.speed * 100) / 100}x`);
  }
  if (config.reverb > 0) parts.push(`reverb ${Math.round(config.reverb * 100)}`);
  if (config.bass > 0) parts.push(`bass ${Math.round(config.bass * 100)}`);
  return parts.length > 0 ? parts.join(" ") : "Remix";
}

/** Suggested file name; the server does its own cleanup too. */
export function buildRemixFileName(
  title: string,
  artist: string,
  settings: RemixSettings,
): string {
  const clean = (value: string): string =>
    value.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  const name = clean(artist) ? `${clean(artist)} - ${clean(title)}` : clean(title);
  const stem = name || "parca";
  return `${stem} (${remixLabel(settings)}).wav`;
}

/** Remix download container: lossless WAV, compact MP3, or compact AAC (.m4a). */
export type RemixExportFormat = "wav" | "mp3" | "aac";

/** File extension (with dot) for an export format. */
export function remixExtension(format: RemixExportFormat): ".wav" | ".mp3" | ".m4a" {
  if (format === "mp3") return ".mp3";
  if (format === "aac") return ".m4a";
  return ".wav";
}

/** Suggested file name in the chosen container; same stem, only the extension changes. */
export function remixFileName(
  title: string,
  artist: string,
  settings: RemixSettings,
  format: RemixExportFormat,
): string {
  const wav = buildRemixFileName(title, artist, settings);
  const stem = wav.slice(0, wav.length - 4);
  if (format === "mp3") return `${stem}.mp3`;
  if (format === "aac") return `${stem}.m4a`;
  return wav;
}

/** Frame count to render; the tail margin lets the reverb fit instead of cutting off. */
export function remixFrameCount(
  sourceFrames: number,
  speed: number,
  sampleRate: number,
  reverb: number,
): number {
  const rate = speed > 0 && Number.isFinite(speed) ? speed : 1;
  const base = Math.ceil(sourceFrames / rate);
  const tail = reverb > 0 ? Math.ceil(REVERB_TAIL_SECONDS * sampleRate) : 0;
  return Math.max(1, base + tail);
}

/** Renders audio bytes into a WAV with the remix settings; browser only. */
export async function renderRemix(
  audioData: ArrayBuffer,
  settings: RemixSettings,
): Promise<Blob> {
  const config = sanitizeRemix(settings);
  const AudioCtor = window.AudioContext;
  const OfflineCtor = window.OfflineAudioContext;
  if (typeof AudioCtor !== "function" || typeof OfflineCtor !== "function") {
    throw new Error("Bu tarayici ses islemeyi desteklemiyor.");
  }

  // Decode at the playback context's sample rate so the file matches what the player produced.
  const decodeCtx = new AudioCtor();
  let decoded: AudioBuffer;
  try {
    decoded = await decodeCtx.decodeAudioData(audioData);
  } finally {
    void decodeCtx.close().catch(() => undefined);
  }

  const frames = remixFrameCount(
    decoded.length,
    config.speed,
    decoded.sampleRate,
    config.reverb,
  );
  const offline = new OfflineCtor(decoded.numberOfChannels, frames, decoded.sampleRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.playbackRate.value = config.speed;

  const chain = createRemixChain(offline);
  chain.apply(config);
  source.connect(chain.input);
  chain.output.connect(offline.destination);
  source.start(0);

  const rendered = await offline.startRendering();
  chain.dispose();

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < rendered.numberOfChannels; ch += 1) {
    channels.push(rendered.getChannelData(ch));
  }
  return new Blob([encodeWav(channels, rendered.sampleRate)], { type: "audio/wav" });
}
