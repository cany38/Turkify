import {
  DEFAULT_EQ,
  DEFAULT_REMIX,
  createRemixChain,
  isDefaultRemix,
  needsAudioGraph,
  readStoredEq,
  sanitizeRemix,
} from "./audio-effects";
import type { RemixSettings } from "./audio-effects";
import { encodeWav, wavByteLength, MAX_WAV_DATA_BYTES, WAV_HEADER_BYTES } from "./wav";

/**
 * The layer that pours a remix into a file.
 *
 * While playing, effects apply in realtime; here the same chain is built
 * inside an `OfflineAudioContext`, so the downloaded file matches what the
 * user heard, including the device-wide equalizer. Sound levelers are not
 * part of the export. Not a second effect pass.
 *
 * Speed applies via resampling just like during playback for songs: the player
 * uses `preservesPitch = false`, and `playbackRate` shifts pitch the same way.
 * A video passes `preservePitch` so its voice keeps the pitch the player
 * preserves; the export then uses a pitch-preserving time-stretch instead of
 * resampling. So slowed/sped up results match one to one.
 */

/** Stable codes for failures the UI localizes; no hardcoded language here. */
export type RemixRenderErrorCode = "UNSUPPORTED_AUDIO" | "WAV_TOO_LARGE";

export class RemixRenderError extends Error {
  readonly code: RemixRenderErrorCode;

  constructor(code: RemixRenderErrorCode) {
    super(code);
    this.name = "RemixRenderError";
    this.code = code;
  }
}

/** Hann window used by the pitch-preserving time-stretch below. */
function createHannWindow(length: number): Float32Array {
  const window = new Float32Array(length);
  const divisor = Math.max(1, length - 1);
  for (let i = 0; i < length; i += 1) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / divisor);
  }
  return window;
}

/**
 * Finds the analysis offset whose overlap best continues the previous grain.
 * A short normalized correlation keeps the search cheap while aligning the
 * waveform, which is what keeps the pitch steady instead of phasey.
 */
function bestOverlapOffset(
  input: Float32Array,
  expected: number,
  referenceStart: number,
  correlationLength: number,
  searchRadius: number,
): number {
  const maxStart = Math.max(0, input.length - correlationLength - 1);
  const center = Math.round(expected);
  const from = Math.max(0, center - searchRadius);
  const to = Math.min(maxStart, center + searchRadius);
  const fallback = Math.max(0, Math.min(maxStart, center));
  if (to <= from || correlationLength <= 0) return fallback;

  let referenceEnergy = 0;
  for (let i = 0; i < correlationLength; i += 2) {
    const reference = input[referenceStart + i] ?? 0;
    referenceEnergy += reference * reference;
  }
  if (referenceEnergy < 1e-9) return fallback;

  let bestOffset = fallback;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let candidate = from; candidate <= to; candidate += 1) {
    let dot = 0;
    let energy = 0;
    for (let i = 0; i < correlationLength; i += 2) {
      const sample = input[candidate + i] ?? 0;
      const reference = input[referenceStart + i] ?? 0;
      dot += sample * reference;
      energy += sample * sample;
    }
    const score = dot / Math.sqrt(energy + 1e-9);
    if (score > bestScore) {
      bestScore = score;
      bestOffset = candidate;
    }
  }
  return bestOffset;
}

/**
 * Time-stretches one channel without changing its pitch (WSOLA-style).
 *
 * `speed` has the same meaning as `HTMLMediaElement.playbackRate`: 2 plays
 * twice as fast, 0.5 twice as slow. Grains are copied at their original
 * sample rate, so the pitch stays put while the hop ratio changes duration.
 */
export function timeStretchPreservePitch(input: Float32Array, speed: number): Float32Array {
  const rate = Number.isFinite(speed) && speed > 0 ? speed : 1;
  if (input.length === 0) return new Float32Array(0);
  if (Math.abs(rate - 1) < 1e-6) return new Float32Array(input);

  const outputLength = Math.max(1, Math.ceil(input.length / rate));
  const frameSize = 1024;
  const synthesisHop = frameSize >> 1;
  const analysisHop = synthesisHop * rate;
  const searchRadius = Math.min(128, synthesisHop);
  const correlationLength = Math.min(512, synthesisHop);
  const window = createHannWindow(frameSize);
  const output = new Float32Array(outputLength + frameSize);
  const weight = new Float32Array(outputLength + frameSize);

  let previousAnalysis = 0;
  let first = true;
  for (let outPosition = 0; outPosition < outputLength; outPosition += synthesisHop) {
    let analysisPosition: number;
    if (first) {
      analysisPosition = 0;
      first = false;
    } else {
      analysisPosition = bestOverlapOffset(
        input,
        previousAnalysis + analysisHop,
        previousAnalysis + synthesisHop,
        correlationLength,
        searchRadius,
      );
    }
    const start = Math.max(0, Math.min(input.length - frameSize, analysisPosition));
    for (let i = 0; i < frameSize; i += 1) {
      const sample = input[start + i] ?? 0;
      const w = window[i] ?? 0;
      output[outPosition + i] += sample * w;
      weight[outPosition + i] += w;
    }
    previousAnalysis = start;
  }

  const result = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const w = weight[i] ?? 0;
    result[i] = w > 1e-5 ? (output[i] ?? 0) / w : 0;
  }
  return result;
}

/** Extra render time (s) so the reverb tail is not cut mid-air. */
export const REVERB_TAIL_SECONDS = 2;

/**
 * Upload chunk size (bytes) for large remix files.
 *
 * The save endpoint silently cuts a single request body at ~10 MiB, so a
 * full-length WAV (tens of megabytes) arrived as a ~50 second stub. Blobs
 * above `REMIX_SINGLE_SHOT_MAX_BYTES` go up in sequential 4 MiB chunks that
 * the server appends; small files keep the old single request.
 */
export const REMIX_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;

/** Blobs at or below this size upload in one request. */
export const REMIX_SINGLE_SHOT_MAX_BYTES = 6 * 1024 * 1024;

export interface RemixUploadChunk {
  index: number;
  start: number;
  end: number;
}

/**
 * Splits a byte range into sequential upload chunks.
 *
 * Pure function: chunks are contiguous, cover `[0, total)` exactly once,
 * and every chunk except possibly the last is exactly `chunkBytes` long.
 * Empty for empty/invalid input, so callers never send a zero-length part.
 */
export function chunkPlan(
  totalBytes: number,
  chunkBytes: number = REMIX_UPLOAD_CHUNK_BYTES,
): RemixUploadChunk[] {
  const total = Number.isFinite(totalBytes) ? Math.max(0, Math.floor(totalBytes)) : 0;
  const size =
    Number.isFinite(chunkBytes) && chunkBytes > 0
      ? Math.max(1, Math.floor(chunkBytes))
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

/** Fixed labels used in file names; not translated so names survive a language
 * switch. Values match the presets in `player.tsx` one to one. */
const PRESET_LABELS: { value: RemixSettings; label: string }[] = [
  { value: { speed: 0.8, reverb: 0.2, bass: 0.1 }, label: "Slowed + Reverb" },
  { value: { speed: 1.15, reverb: 0.1, bass: 0 }, label: "Sped Up" },
];

function sameSettings(a: RemixSettings, b: RemixSettings): boolean {
  return a.speed === b.speed && a.reverb === b.reverb && a.bass === b.bass;
}

/**
 * Human-readable label for the settings.
 *
 * A preset gets its name; otherwise the changed parameters are written out,
 * so two different remixes never land on the same file name.
 */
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

/**
 * Suggested file name. The server does its own cleanup too; the trimming
 * here only keeps obvious characters like path separators out.
 */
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

/**
 * Suggested file name in the chosen container. Same stem as the WAV name,
 * only the extension changes, so both formats sort next to each other.
 */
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

/**
 * Frame count to render.
 *
 * Speed shortens or stretches the source; with reverb on, a fixed tail
 * margin lets the tail fit, or the last chord cuts off abruptly.
 */
export function remixFrameCount(
  sourceFrames: number,
  speed: number,
  sampleRate: number,
  reverb: number,
): number {
  const safeSource = Number.isFinite(sourceFrames) && sourceFrames > 0 ? Math.floor(sourceFrames) : 0;
  const safeRate = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.floor(sampleRate) : 44100;
  const rate = Number.isFinite(speed) && speed > 0 ? speed : 1;
  const base = Math.ceil(safeSource / rate);
  const tail = Number.isFinite(reverb) && reverb > 0 ? Math.ceil(REVERB_TAIL_SECONDS * safeRate) : 0;
  return Math.max(1, base + tail);
}

/**
 * Renders audio bytes into a WAV with the remix settings. Browser only;
 * needs an `OfflineAudioContext`.
 */
export async function renderRemix(
  audioData: ArrayBuffer,
  settings: RemixSettings,
  preservePitch = false,
): Promise<Blob> {
  const config = sanitizeRemix(settings);
  const AudioCtor = window.AudioContext;
  const OfflineCtor = window.OfflineAudioContext;
  if (typeof AudioCtor !== "function" || typeof OfflineCtor !== "function") {
    throw new RemixRenderError("UNSUPPORTED_AUDIO");
  }

  // Decoding runs at the same sample rate as the playback context, so what
  // lands in the file never passes through a different resampling than what
  // the player produced.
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

  const estimatedBytes = wavByteLength(frames, decoded.numberOfChannels);
  if (estimatedBytes > MAX_WAV_DATA_BYTES + WAV_HEADER_BYTES) {
    throw new RemixRenderError("WAV_TOO_LARGE");
  }

  const offline = new OfflineCtor(decoded.numberOfChannels, frames, decoded.sampleRate);
  const source = offline.createBufferSource();
  if (preservePitch && Math.abs(config.speed - 1) > 1e-6) {
    // A video keeps the voice pitch the player preserves; a song leaves
    // preservePitch false and takes the resampling path below.
    const stretchedLength = Math.max(1, Math.ceil(decoded.length / config.speed));
    const stretched = offline.createBuffer(
      decoded.numberOfChannels,
      stretchedLength,
      decoded.sampleRate,
    );
    for (let ch = 0; ch < decoded.numberOfChannels; ch += 1) {
      stretched.getChannelData(ch).set(
        timeStretchPreservePitch(decoded.getChannelData(ch), config.speed),
      );
    }
    source.buffer = stretched;
  } else {
    source.buffer = decoded;
    source.playbackRate.value = config.speed;
  }

  // Speed alone needs no graph; sending it through the effect chain would
  // only add the limiter and the 0.88 effect ceiling to a clean signal.
  const storedEq = readStoredEq();
  const graphNeeded = needsAudioGraph(config, storedEq ?? DEFAULT_EQ);
  const chain = graphNeeded ? createRemixChain(offline) : null;
  if (chain) {
    chain.apply(config);
    if (storedEq) chain.applyEq(storedEq);
    source.connect(chain.input);
    chain.output.connect(offline.destination);
  } else {
    source.connect(offline.destination);
  }
  source.start(0);

  const rendered = await offline.startRendering();
  chain?.dispose();

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < rendered.numberOfChannels; ch += 1) {
    channels.push(rendered.getChannelData(ch));
  }
  return new Blob([encodeWav(channels, rendered.sampleRate)], { type: "audio/wav" });
}
