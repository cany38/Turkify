/**
 * 16-bit PCM WAV writer.
 *
 * Remix output is produced in the browser and browsers have no mp3/m4a
 * encoder; WAV is the only lossless, dependency-free option. Files get big,
 * but what comes out is exactly what the user heard.
 *
 * Pure functions: no browser APIs, testable in Node.
 */

export const WAV_HEADER_BYTES = 44;
/** Maximum byte size allowed in a standard 32-bit RIFF chunk (4 GiB - 1). */
export const MAX_WAV_DATA_BYTES = 0xffffffff - 36;

/** File size from frame count; for pre-checks and tests. */
export function wavByteLength(frames: number, channelCount: number): number {
  const safeFrames = Number.isFinite(frames) && frames > 0 ? Math.floor(frames) : 0;
  const safeChannels = Number.isFinite(channelCount) && channelCount > 0 ? Math.floor(channelCount) : 0;
  return WAV_HEADER_BYTES + safeFrames * safeChannels * 2;
}

/**
 * Shrink factor applied to all samples when the peak passes 1.0.
 *
 * Bass boost plus reverb can push output past 1.0. Hard clipping leaves
 * audible damage; shrinking with one factor only quiets the sound a little,
 * the waveform stays intact. Signals under 1.0 are never touched (factor 1).
 */
export function peakScale(channels: Float32Array[]): number {
  let peak = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      const value = Math.abs(channel[i]);
      if (Number.isFinite(value) && value > peak) peak = value;
    }
  }
  return peak > 1 ? 1 / peak : 1;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/** Channels arrive as separate Float32Arrays (the shape Web Audio gives). */
export function encodeWav(channels: Float32Array[], sampleRate: number): ArrayBuffer {
  const channelCount = channels.length;
  if (channelCount === 0) throw new Error("WAV needs at least one channel.");
  const frames = channels[0].length;
  for (const channel of channels) {
    if (channel.length !== frames) throw new Error("Channel lengths must match.");
  }
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new Error("Invalid sample rate.");
  }

  const dataBytes = frames * channelCount * 2;
  if (dataBytes > MAX_WAV_DATA_BYTES || dataBytes < 0) {
    throw new Error("Audio data exceeds 4GB WAV format limit.");
  }

  const totalLength = WAV_HEADER_BYTES + dataBytes;
  const buffer = new ArrayBuffer(totalLength);
  const view = new DataView(buffer);

  // 1. RIFF chunk descriptor
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");

  // 2. fmt sub-chunk
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk length (16 for PCM)
  view.setUint16(20, 1, true); // audio format: 1 = PCM
  view.setUint16(22, channelCount, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channelCount * 2, true); // byte rate (sampleRate * blockAlign)
  view.setUint16(32, channelCount * 2, true); // block align (channelCount * bytesPerSample)
  view.setUint16(34, 16, true); // bits per sample

  // 3. data sub-chunk
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  const scale = peakScale(channels);
  let offset = WAV_HEADER_BYTES;
  for (let i = 0; i < frames; i += 1) {
    for (let ch = 0; ch < channelCount; ch += 1) {
      const raw = channels[ch][i] * scale;
      // NaN/Infinity becomes silence; clamp sample strictly between -1 and 1
      const sample = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
      // Convert to signed 16-bit integer [-32768, 32767] with explicit clamp to prevent integer overflow
      const scaled = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
      const clampedInt16 = Math.max(-32768, Math.min(32767, scaled));
      view.setInt16(offset, clampedInt16, true);
      offset += 2;
    }
  }

  return buffer;
}
