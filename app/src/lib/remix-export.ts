import {
  DEFAULT_REMIX,
  createRemixChain,
  isDefaultRemix,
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
 * Speed applies via resampling just like during playback: the player uses
 * `preservesPitch = false`, and `playbackRate` shifts pitch the same way.
 * So slowed/sped up results match one to one.
 */

/** Extra render time (s) so the reverb tail is not cut mid-air. */
export const REVERB_TAIL_SECONDS = 2;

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
  const rate = speed > 0 && Number.isFinite(speed) ? speed : 1;
  const base = Math.ceil(sourceFrames / rate);
  const tail = reverb > 0 ? Math.ceil(REVERB_TAIL_SECONDS * sampleRate) : 0;
  return Math.max(1, base + tail);
}

/**
 * Renders audio bytes into a WAV with the remix settings. Browser only;
 * needs an `OfflineAudioContext`.
 */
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
    throw new Error("Remix suresi 4GB WAV boyut limitini asiyor.");
  }
  const offline = new OfflineCtor(decoded.numberOfChannels, frames, decoded.sampleRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.playbackRate.value = config.speed;

  const chain = createRemixChain(offline);
  chain.apply(config);
  const storedEq = readStoredEq();
  if (storedEq) chain.applyEq(storedEq);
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
