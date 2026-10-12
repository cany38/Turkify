/** 16-bit PCM WAV writer: browsers have no mp3 encoder, so WAV is the only dependency-free option. */

export const WAV_HEADER_BYTES = 44;

/** File size from frame count; for pre-checks and tests. */
export function wavByteLength(frames: number, channelCount: number): number {
  return WAV_HEADER_BYTES + frames * channelCount * 2;
}

/** Shrink factor applied to all samples when the peak passes 1.0, keeping the waveform intact. */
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

  const scale = peakScale(channels);
  const dataBytes = frames * channelCount * 2;
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk length
  view.setUint16(20, 1, true); // 1 = PCM
  view.setUint16(22, channelCount, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channelCount * 2, true); // bytes/sec
  view.setUint16(32, channelCount * 2, true); // block alignment
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = WAV_HEADER_BYTES;
  for (let i = 0; i < frames; i += 1) {
    for (let ch = 0; ch < channelCount; ch += 1) {
      const raw = channels[ch][i] * scale;
      // NaN/Infinity becomes silence; one bad sample must not blow up the file.
      const sample = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
      view.setInt16(offset, Math.round(sample * 32767), true);
      offset += 2;
    }
  }
  return buffer;
}
