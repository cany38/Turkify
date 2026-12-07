import { VIDEO_SPEED_MAX } from "./podcast";

/**
 * Turkify remix audio engine: speed / reverb / bass boost.
 *
 * No UI; this file only holds data + the Web Audio graph.
 * - No re-encoding / resampling: everything runs in the realtime graph.
 * - At default settings the remix path passes through a transparent gain bypass.
 * - Speed is not applied in this graph but via HTMLAudioElement.playbackRate.
 */

export interface RemixSettings {
  speed: number;
  reverb: number;
  bass: number;
}

export const DEFAULT_REMIX: RemixSettings = { speed: 1, reverb: 0, bass: 0 };

/** Seconds as heard at this remix speed: a 10:00 track at 1.2x lasts 8:20. */
export function heardSeconds(mediaSeconds: number, speed: number): number {
  return speed > 0 && Number.isFinite(speed) ? mediaSeconds / speed : mediaSeconds;
}

export const REMIX_STORAGE_KEY = "turkify:remix:v1";
export const TRACK_REMIX_STORAGE_KEY = "turkify:track-remix:v1";

export function readTrackRemix(trackId: string): RemixSettings | null {
  try {
    const records = JSON.parse(window.localStorage.getItem(TRACK_REMIX_STORAGE_KEY) ?? "{}");
    if (!records || !Object.hasOwn(records, trackId)) return null;
    const value = records[trackId];
    if (!value || ![value.speed, value.reverb, value.bass].every((n) => typeof n === "number" && Number.isFinite(n))) return null;
    return sanitizeRemix(value);
  } catch {
    return null;
  }
}

export function writeTrackRemix(trackId: string, settings: RemixSettings): boolean {
  try {
    const raw = window.localStorage.getItem(TRACK_REMIX_STORAGE_KEY);
    const records = raw ? JSON.parse(raw) : {};
    if (!records || typeof records !== "object" || Array.isArray(records)) return false;
    window.localStorage.setItem(TRACK_REMIX_STORAGE_KEY, JSON.stringify({ ...records, [trackId]: sanitizeRemix(settings) }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Ayni sarkinin iki gorunumu olabilir: stream kaydi (`spotify-...` /
 * `youtube-...`) ve indirilen kopya (`download-...` / `disk-...`, orijinal
 * id `externalId` alaninda). Remix iki listede de calissin diye okuma ve
 * yazma iki anahtari da kapsar.
 */
export function trackRemixKeys(track: { id: string; externalId?: string }): string[] {
  const keys = [track.id];
  if (track.externalId && track.externalId !== track.id) keys.push(track.externalId);
  return keys;
}

/** Ilk eslesen anahtarin kaydi doner; hicbiri yoksa null. */
export function readTrackRemixForTrack(track: { id: string; externalId?: string }): RemixSettings | null {
  for (const key of trackRemixKeys(track)) {
    const found = readTrackRemix(key);
    if (found !== null) return found;
  }
  return null;
}

/** Ayni sarkinin tum gorunumlerine yazar; en az biri yazildiysa true. */
export function writeTrackRemixForTrack(track: { id: string; externalId?: string }, settings: RemixSettings): boolean {
  let ok = false;
  for (const key of trackRemixKeys(track)) {
    if (writeTrackRemix(key, settings)) ok = true;
  }
  return ok;
}

/** Cap for per-track remix entries in a transfer bundle. */
export const MAX_TRANSFER_TRACK_REMIX = 500;

export type TrackRemixMap = Record<string, RemixSettings>;

/**
 * Validates a staged per-track remix map: bad keys and entries drop out,
 * default-valued entries drop out, the rest is capped. Never throws.
 */
export function cleanTrackRemixMap(value: unknown, limit: number = MAX_TRANSFER_TRACK_REMIX): TrackRemixMap {
  const out: TrackRemixMap = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  let count = 0;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (count >= limit) break;
    if (!key || key.length > 200 || key.startsWith("blob:")) continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.speed !== "number" || !Number.isFinite(record.speed)) continue;
    if (typeof record.reverb !== "number" || !Number.isFinite(record.reverb)) continue;
    if (typeof record.bass !== "number" || !Number.isFinite(record.bass)) continue;
    const settings = sanitizeRemix({ speed: record.speed, reverb: record.reverb, bass: record.bass });
    if (isDefaultRemix(settings)) continue;
    out[key] = settings;
    count += 1;
  }
  return out;
}

/** Reads this browser's per-track remix map for transfer staging. */
export function loadTrackRemixMap(): TrackRemixMap {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return {};
    return cleanTrackRemixMap(JSON.parse(window.localStorage.getItem(TRACK_REMIX_STORAGE_KEY) ?? "{}"));
  } catch {
    return {};
  }
}

export function removeTrackRemix(trackId: string): boolean {
  try {
    const raw = window.localStorage.getItem(TRACK_REMIX_STORAGE_KEY);
    const records = raw ? JSON.parse(raw) : {};
    if (!records || typeof records !== "object" || Array.isArray(records)) return false;
    if (!Object.hasOwn(records, trackId)) return true;
    delete records[trackId];
    window.localStorage.setItem(TRACK_REMIX_STORAGE_KEY, JSON.stringify(records));
    return true;
  } catch {
    return false;
  }
}

/** Per-track remix values last taken from the main device, keyed by local id. */
export const TRACK_REMIX_ADOPTED_KEY = "turkify:track-remix-adopted:v1";

export function readAdoptedTrackRemix(): TrackRemixMap {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return {};
    return cleanTrackRemixMap(
      JSON.parse(window.localStorage.getItem(TRACK_REMIX_ADOPTED_KEY) ?? "{}"),
      Number.POSITIVE_INFINITY,
    );
  } catch {
    return {};
  }
}

export function writeAdoptedTrackRemix(map: TrackRemixMap): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(TRACK_REMIX_ADOPTED_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

function sameRemix(a: RemixSettings, b: RemixSettings): boolean {
  return (
    Math.abs(a.speed - b.speed) < 1e-6 &&
    Math.abs(a.reverb - b.reverb) < 1e-6 &&
    Math.abs(a.bass - b.bass) < 1e-6
  );
}

export interface TrackRemixStore {
  read: (key: string) => RemixSettings | null;
  write: (key: string, settings: RemixSettings) => boolean;
  remove: (key: string) => boolean;
}

export interface TrackRemixSyncResult {
  /** Baseline to persist: entries this device now holds as the main device's. */
  adopted: TrackRemixMap;
  /** Local keys whose stored remix changed. */
  changed: string[];
}

/**
 * Syncs per-track remix from the main device. Its value wins for every song
 * this device has not re-tuned since the last sync (no local entry, or the
 * local entry still equals the one adopted last time), so a remix changed on
 * the main device updates here while one set on this device stays. Entries
 * the main device dropped are removed under the same rule, but only when the
 * incoming map is complete rather than cut at the transfer cap. `remap` turns
 * main-device ids (e.g. `disk-<file>`) into this device's ids. Never throws.
 */
export function syncTrackRemixMap(
  value: unknown,
  previous: TrackRemixMap,
  store: TrackRemixStore,
  remap: (key: string) => string = (key) => key,
): TrackRemixSyncResult {
  const cleaned = cleanTrackRemixMap(value);
  const complete = Object.keys(cleaned).length < MAX_TRANSFER_TRACK_REMIX;
  const incoming: TrackRemixMap = {};
  for (const [key, settings] of Object.entries(cleaned)) incoming[remap(key)] = settings;

  const adopted: TrackRemixMap = {};
  const changed: string[] = [];
  for (const [key, settings] of Object.entries(incoming)) {
    try {
      const local = store.read(key);
      const base = Object.hasOwn(previous, key) ? previous[key] : null;
      // Re-tuned on this device: keep it and stop tracking it as adopted.
      if (local !== null && !sameRemix(local, settings) && !(base && sameRemix(local, base))) continue;
      if (local === null || !sameRemix(local, settings)) {
        if (!store.write(key, settings)) continue;
        changed.push(key);
      }
      adopted[key] = settings;
    } catch {
      // One hostile entry must not stop the rest.
    }
  }
  for (const [key, base] of Object.entries(previous)) {
    if (Object.hasOwn(incoming, key)) continue;
    try {
      const local = store.read(key);
      if (local === null || !sameRemix(local, base)) continue;
      if (!complete) {
        adopted[key] = base;
      } else if (store.remove(key)) {
        changed.push(key);
      }
    } catch {
      // ignore
    }
  }
  return { adopted, changed };
}

/**
 * Moves stored per-track remix records and their adopted baseline from old
 * ids to new ones (`disk-<file>` -> `download-<id>`); a record already under
 * the new id wins. False when storage is unreadable.
 */
export function remapTrackRemixKeys(mapping: Record<string, string>): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    for (const storageKey of [TRACK_REMIX_STORAGE_KEY, TRACK_REMIX_ADOPTED_KEY]) {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) continue;
      const records = JSON.parse(raw);
      if (!records || typeof records !== "object" || Array.isArray(records)) continue;
      let moved = false;
      for (const [from, to] of Object.entries(mapping)) {
        if (from === to || !Object.hasOwn(records, from)) continue;
        if (!Object.hasOwn(records, to)) records[to] = records[from];
        delete records[from];
        moved = true;
      }
      if (moved) window.localStorage.setItem(storageKey, JSON.stringify(records));
    }
    return true;
  } catch {
    return false;
  }
}

const SPEED_MIN = 0.5;
/**
 * Outer bound for a stored speed. The song slider tops out at
 * `SONG_SPEED_MAX`; a video's 2x has to survive a save/read round trip, so
 * the clamp itself sits above both and `isVideoTrack` decides per track.
 */
const SPEED_MAX = VIDEO_SPEED_MAX;
const AMOUNT_MIN = 0;
const AMOUNT_MAX = 1;
/** Lowshelf gain at bass = 1; never exceeded. */
const BASS_MAX_DB = 9;
/** Code-generated impulse response length (s). */
const IR_SECONDS = 1.8;
/** Delay between the dry sound and the reverb tail start (s). */
const IR_PREDELAY_SECONDS = 0.024;
/** Wet path trim (linear gain): the IR is energy-normalized per channel and
 * `convolver.normalize = false`, so the wet path already matches the dry
 * path level; this trim leaves the tail headroom on dense recordings. */
const WET_MAKEUP = 0.72;
/** Smoothing time (s) that keeps parameter moves click/pop-free. */
const SMOOTHING_TIME = 0.02;
/** Final ceiling of the effected path with 4x oversampling headroom: about -1 dBFS. */
const EFFECT_CEILING = 0.88;

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Clamps incoming values to their limits; tolerant of NaN/Infinity/wrong types. */
export function sanitizeRemix(input: unknown): RemixSettings {
  if (typeof input !== "object" || input === null) return { ...DEFAULT_REMIX };
  const record = input as Record<string, unknown>;
  const speed = toFiniteNumber(record.speed);
  const reverb = toFiniteNumber(record.reverb);
  const bass = toFiniteNumber(record.bass);
  return {
    speed: clamp(speed ?? DEFAULT_REMIX.speed, SPEED_MIN, SPEED_MAX),
    reverb: clamp(reverb ?? DEFAULT_REMIX.reverb, AMOUNT_MIN, AMOUNT_MAX),
    bass: clamp(bass ?? DEFAULT_REMIX.bass, AMOUNT_MIN, AMOUNT_MAX),
  };
}

/** Whether settings equal the default (bypass condition). */
export function isDefaultRemix(settings: RemixSettings): boolean {
  return (
    settings.speed === DEFAULT_REMIX.speed &&
    settings.reverb === DEFAULT_REMIX.reverb &&
    settings.bass === DEFAULT_REMIX.bass
  );
}

/**
 * Whether the bass/reverb/limiter/ceiling path can stay bypassed.
 *
 * Speed is applied by the media element or buffer source, never by this
 * graph, so a speed-only remix must not open the effect path: doing that
 * routes the sound through the limiter and the 0.88 effect ceiling for no
 * reason and makes an exported file quieter than what was playing.
 */
export function shouldBypassEffectPath(settings: RemixSettings, leveler = false): boolean {
  return !leveler && settings.reverb === 0 && settings.bass === 0;
}

/** Returns null on invalid/missing fields; never accepts a broken value silently. */
export function readStoredRemix(): RemixSettings | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return null;
    const raw = window.localStorage.getItem(REMIX_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const speed = toFiniteNumber(record.speed);
    const reverb = toFiniteNumber(record.reverb);
    const bass = toFiniteNumber(record.bass);
    if (speed === null || reverb === null || bass === null) return null;
    return sanitizeRemix({ speed, reverb, bass });
  } catch {
    // A broken record / blocked access must not crash the app; ignore.
    return null;
  }
}

export function writeStoredRemix(settings: RemixSettings): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    const payload = sanitizeRemix(settings);
    window.localStorage.setItem(REMIX_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    // Quota full / access blocked: ignore silently.
    return false;
  }
}

/** Center frequencies (Hz) of the 8-band equalizer. First and last bands are shelves. */
export const EQ_FREQUENCIES = [60, 170, 310, 600, 1000, 3000, 6000, 12000] as const;
export const EQ_BAND_COUNT = EQ_FREQUENCIES.length;
/** Per-band gain limit (dB). */
export const EQ_MAX_DB = 20;
/** Band gains (dB), same order as `EQ_FREQUENCIES`. 0 = neutral. */
export type EqSettings = number[];
export const DEFAULT_EQ: EqSettings = EQ_FREQUENCIES.map(() => 0);

/** Equalizer preset: id + 8-band gain array. */
export interface EqPreset {
  id: string;
  value: EqSettings;
}

/** Built-in equalizer presets; in UI order. */
export const EQ_PRESETS: EqPreset[] = [
  { id: "flat", value: EQ_FREQUENCIES.map(() => 0) },
  { id: "bass-boost", value: [10, 9, 5, 2, 0, 0, 0, 0] },
  { id: "vocal", value: [-4, -3, 0, 5, 6, 5, 2, 0] },
  {
    id: "pastel-ghost",
    value: [5, 6, 3, -1, -6, -10, -17, -20],
  },
  { id: "treble", value: [0, 0, 0, 0, 2, 5, 8, 10] },
];
export const EQ_STORAGE_KEY = "turkify:eq:v1";

/** Writes each band a finite, in-range dB value; accepts array input. */
export function sanitizeEq(input: unknown): EqSettings {
  const source = Array.isArray(input) ? input : [];
  return EQ_FREQUENCIES.map((_, index) => clamp(toFiniteNumber(source[index]) ?? 0, -EQ_MAX_DB, EQ_MAX_DB));
}

/**
 * Whether the Web Audio graph has to carry the sound at all.
 *
 * This matters far beyond CPU. Routing an <audio> element through
 * `createMediaElementSource` is irreversible for that element, and on iOS the
 * AudioContext is suspended as soon as the app goes to the background or the
 * screen locks - so the music stops. A plain <audio> element keeps playing.
 *
 * Speed is deliberately not part of the test: it is applied through
 * `playbackRate` on the element itself, so a sped-up track still plays on the
 * native path. Only reverb, bass and the equalizer need the graph.
 */
export function needsAudioGraph(remix: RemixSettings, eq: EqSettings, leveler = false): boolean {
  if (leveler || remix.reverb !== 0 || remix.bass !== 0) return true;
  return !isDefaultEq(eq);
}

/** Whether every band is neutral (visual "flat" state). */
export function isDefaultEq(eq: EqSettings): boolean {
  return eq.every((value) => Math.abs(value) < 0.001);
}

export function readStoredEq(): EqSettings | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return null;
    const raw = window.localStorage.getItem(EQ_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return sanitizeEq(parsed);
  } catch {
    // A broken record / blocked access must not crash the app; ignore.
    return null;
  }
}

export function writeStoredEq(eq: EqSettings): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(EQ_STORAGE_KEY, JSON.stringify(sanitizeEq(eq)));
    return true;
  } catch {
    // Quota full / access blocked: ignore silently.
    return false;
  }
}

/** Volume leveler on/off; device-wide like the equalizer, kept across restarts. */
export const LEVELER_STORAGE_KEY = "turkify:leveler:v1";

/** Null when nothing valid was stored, so the caller keeps its default. */
export function readStoredLeveler(): boolean | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return null;
    const raw = window.localStorage.getItem(LEVELER_STORAGE_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return null;
  } catch {
    return null;
  }
}

export function writeStoredLeveler(on: boolean): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(LEVELER_STORAGE_KEY, on ? "1" : "0");
    return true;
  } catch {
    return false;
  }
}

export const LEVELER_PROCESSOR = "turkify-leveler";

/**
 * Volume leveler, run on the audio thread.
 *
 * It measures loudness the way ITU-R BS.1770 does (K-weighted mean square,
 * about the 400 ms "momentary" window) and moves one gain for the whole
 * signal toward a target level. The gain changes over seconds, never within
 * a waveform, so the sound itself is not reshaped: a quiet song or intro is
 * raised, a loud one lowered, and drums keep their attack.
 *
 * - Boosts are capped by the peaks of the last seconds, so a raised passage
 *   is not pushed into limiting.
 * - A 256-sample lookahead (about 5 ms) sees every peak before it is played
 *   and lowers the gain in time, so no sample ever leaves above the ceiling:
 *   nothing reaches the hard clipper further down, hence no crackle.
 * - Silence and fade-outs below the gate hold the gain, so hiss between songs
 *   is never pumped up.
 * - The gain moves per sample along a line between block values: no zipper
 *   noise, no clicks.
 */
export const LEVELER_SOURCE = `
const TARGET_LUFS = -14;
const GATE_LUFS = -45;
const MAX_BOOST_DB = 10;
const MAX_CUT_DB = -12;
const CEILING_DB = -1;
const PEAK_ALLOWANCE_DB = 1;
const DETECT_SECONDS = 0.4;
const PEAK_HOLD_SECONDS = 4;
const RISE_SECONDS = 2.5;
const FALL_SECONDS = 0.3;
const LOOKAHEAD = 256;

function shelf(fs) {
  const f0 = 1681.974450955533, g = 3.999843853973347, q = 0.7071752369554196;
  const k = Math.tan(Math.PI * f0 / fs);
  const vh = Math.pow(10, g / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const a0 = 1 + k / q + k * k;
  return [
    (vh + vb * k / q + k * k) / a0,
    2 * (k * k - vh) / a0,
    (vh - vb * k / q + k * k) / a0,
    2 * (k * k - 1) / a0,
    (1 - k / q + k * k) / a0,
  ];
}

function highpass(fs) {
  const f0 = 38.13547087602444, q = 0.5003270373238773;
  const k = Math.tan(Math.PI * f0 / fs);
  const a0 = 1 + k / q + k * k;
  return [1, -2, 1, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0];
}

class TurkifyLeveler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.shelf = shelf(sampleRate);
    this.highpass = highpass(sampleRate);
    // Per channel: shelf input x1 x2, shelf output m1 m2, high-pass output y1 y2.
    this.state = [];
    this.delay = [];
    // Peaks of the latest blocks; together they cover everything still in the delay.
    this.recent = new Float64Array(16);
    this.reset();
    this.port.onmessage = (event) => {
      if (event.data === "reset") this.reset();
    };
  }

  reset() {
    this.primed = false;
    this.power = 0;
    this.peak = 0;
    this.gainDb = 0;
    this.gain = 1;
    this.pos = 0;
    this.recent.fill(0);
    this.recentPos = 0;
    for (const s of this.state) s.fill(0);
    for (const d of this.delay) d.fill(0);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0 || !output || output.length === 0) return true;
    const frames = input[0].length;
    const channels = Math.min(input.length, output.length);
    while (this.state.length < channels) this.state.push(new Float64Array(6));
    while (this.delay.length < channels) this.delay.push(new Float32Array(LOOKAHEAD));
    const s0 = this.shelf[0], s1 = this.shelf[1], s2 = this.shelf[2], s3 = this.shelf[3], s4 = this.shelf[4];
    const h0 = this.highpass[0], h1 = this.highpass[1], h2 = this.highpass[2], h3 = this.highpass[3], h4 = this.highpass[4];
    let sum = 0;
    let blockPeak = 0;
    for (let c = 0; c < channels; c += 1) {
      const x = input[c];
      const st = this.state[c];
      let x1 = st[0], x2 = st[1], m1 = st[2], m2 = st[3], y1 = st[4], y2 = st[5];
      for (let i = 0; i < frames; i += 1) {
        const v = x[i];
        const a = v < 0 ? -v : v;
        if (a > blockPeak) blockPeak = a;
        const m = s0 * v + s1 * x1 + s2 * x2 - s3 * m1 - s4 * m2;
        const y = h0 * m + h1 * m1 + h2 * m2 - h3 * y1 - h4 * y2;
        x2 = x1; x1 = v; m2 = m1; m1 = m; y2 = y1; y1 = y;
        sum += y * y;
      }
      st[0] = x1; st[1] = x2; st[2] = m1; st[3] = m2; st[4] = y1; st[5] = y2;
    }

    const seconds = frames / sampleRate;
    const blockPower = sum / frames;
    const blockLoudness = -0.691 + 10 * Math.log10(blockPower + 1e-12);
    if (!this.primed && blockLoudness > GATE_LUFS) {
      // The first sound sets the estimate outright; ramping up from silence
      // would read it as quiet and boost the opening.
      this.power = blockPower;
      this.primed = true;
    } else {
      this.power += (blockPower - this.power) * (1 - Math.exp(-seconds / DETECT_SECONDS));
    }
    this.peak = Math.max(blockPeak, this.peak * Math.exp(-seconds / PEAK_HOLD_SECONDS));

    const loudness = -0.691 + 10 * Math.log10(this.power + 1e-12);
    let target = this.gainDb;
    if (this.primed && loudness > GATE_LUFS) {
      target = Math.min(MAX_BOOST_DB, Math.max(MAX_CUT_DB, TARGET_LUFS - loudness));
    }
    target = Math.min(target, CEILING_DB + PEAK_ALLOWANCE_DB - 20 * Math.log10(this.peak + 1e-9));
    const tau = target > this.gainDb ? RISE_SECONDS : FALL_SECONDS;
    this.gainDb += (target - this.gainDb) * (1 - Math.exp(-seconds / tau));

    // Hard ceiling: the samples played during this block entered within the
    // lookahead, so the peak of the latest blocks bounds every one of them.
    // Ramping to a gain that keeps that peak under the ceiling - and having
    // ramped from one that did the same - keeps every sample under it.
    this.recent[this.recentPos] = blockPeak;
    this.recentPos = (this.recentPos + 1) % this.recent.length;
    const span = Math.min(this.recent.length, Math.ceil(LOOKAHEAD / frames) + 1);
    let windowPeak = 0;
    for (let k = 1; k <= span; k += 1) {
      const p = this.recent[(this.recentPos - k + this.recent.length) % this.recent.length];
      if (p > windowPeak) windowPeak = p;
    }
    // Recovery from a caught peak follows the slow rise, never a jump back.
    this.gainDb = Math.min(this.gainDb, CEILING_DB - 20 * Math.log10(windowPeak + 1e-9));

    const next = Math.pow(10, this.gainDb / 20);
    const step = (next - this.gain) / frames;
    const start = this.pos;
    for (let c = 0; c < channels; c += 1) {
      const x = input[c];
      const y = output[c];
      const d = this.delay[c];
      let p = start;
      let g = this.gain;
      for (let i = 0; i < frames; i += 1) {
        g += step;
        const delayed = d[p];
        d[p] = x[i];
        y[i] = delayed * g;
        p = p + 1 === LOOKAHEAD ? 0 : p + 1;
      }
      this.pos = p;
    }
    this.gain = next;
    return true;
  }
}

registerProcessor("${LEVELER_PROCESSOR}", TurkifyLeveler);
`;

const levelerModules = new WeakMap<BaseAudioContext, Promise<void>>();

/** Loads the leveler processor into a context once; rejects when the device cannot run it. */
export function loadLevelerModule(ctx: BaseAudioContext): Promise<void> {
  let loading = levelerModules.get(ctx);
  if (!loading) {
    loading = (async () => {
      if (!ctx.audioWorklet || typeof AudioWorkletNode !== "function") {
        throw new Error("AudioWorklet unsupported");
      }
      const url = URL.createObjectURL(new Blob([LEVELER_SOURCE], { type: "text/javascript" }));
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    })();
    levelerModules.set(ctx, loading);
    // A failed load may succeed on a later toggle.
    loading.catch(() => levelerModules.delete(ctx));
  }
  return loading;
}

/** Tiny PRNG producing the same tail for the same seed every time. */
function createSeededNoise(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

/** Code-generated stereo impulse response: predelay + soft decay. */
function buildImpulseResponse(ctx: BaseAudioContext): AudioBuffer {
  const rate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(rate * IR_SECONDS));
  const predelayFrames = Math.min(length - 1, Math.floor(rate * IR_PREDELAY_SECONDS));
  const tailLength = Math.max(1, length - predelayFrames);
  const buffer = ctx.createBuffer(2, length, rate);
  const energies: number[] = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
    const data = buffer.getChannelData(ch);
    const noise = createSeededNoise(0x51f15e + ch * 0x9e3779b9);
    let channelEnergy = 0;
    let smoothedNoise = 0;
    for (let i = predelayFrames; i < length; i += 1) {
      const tailFrame = i - predelayFrames;
      const t = tailFrame / tailLength;
      const attack = Math.min(1, tailFrame / Math.max(1, rate * 0.012));
      const decay = Math.exp(-4.2 * t);
      smoothedNoise = smoothedNoise * 0.58 + (noise() * 2 - 1) * 0.42;
      const sample = smoothedNoise * attack * decay;
      data[i] = sample;
      channelEnergy += sample * sample;
    }
    energies.push(channelEnergy);
  }
  // Per-channel energy normalization: each channel scales to unit energy
  // (1.0) by its own energy, keeping convolution roughly RMS-preserving for
  // wideband signals. Channel energies are not summed.
  for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
    const channelEnergy = energies[ch];
    if (channelEnergy > 0) {
      const scale = 1 / Math.sqrt(channelEnergy);
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < length; i += 1) {
        data[i] = data[i] * scale;
      }
    }
  }
  return buffer;
}

/**
 * Safe bounds for BiquadFilterNode parameters.
 * Exceeding Nyquist or setting Q <= 0 or Q >> 50 causes filter instability / NaN bursts.
 */
export function clampFilterFrequency(freq: number, sampleRate = 44100): number {
  if (!Number.isFinite(freq)) return 1000;
  const safeRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 44100;
  const nyquist = safeRate / 2;
  // Keep strictly within [10 Hz, Nyquist - 10 Hz]
  return Math.max(10, Math.min(Math.max(10, nyquist - 10), freq));
}

export function clampFilterQ(q: number): number {
  if (!Number.isFinite(q)) return 1;
  // Keep Q in stable audible resonance range [0.001, 30]
  return Math.max(0.001, Math.min(30, q));
}

export function clampFilterGain(gain: number): number {
  if (!Number.isFinite(gain)) return 0;
  return Math.max(-40, Math.min(40, gain));
}

export interface SafeStereoPanner {
  input: AudioNode;
  output: AudioNode;
  pan: {
    value: number;
    setValueAtTime(value: number, startTime: number): void;
    linearRampToValueAtTime(value: number, endTime: number): void;
  };
}

/**
 * Creates a StereoPannerNode or a ChannelSplitter/Merger-based fallback
 * for environments where StereoPannerNode is not supported.
 */
export function createStereoPannerSafe(ctx: BaseAudioContext): SafeStereoPanner {
  const anyCtx = ctx as unknown as { createStereoPanner?: () => StereoPannerNode };
  if (typeof anyCtx.createStereoPanner === "function") {
    const node = anyCtx.createStereoPanner();
    return {
      input: node,
      output: node,
      pan: {
        get value() {
          return node.pan.value;
        },
        set value(v: number) {
          node.pan.value = Math.max(-1, Math.min(1, v));
        },
        setValueAtTime(v: number, t: number) {
          node.pan.setValueAtTime(Math.max(-1, Math.min(1, v)), t);
        },
        linearRampToValueAtTime(v: number, t: number) {
          node.pan.linearRampToValueAtTime(Math.max(-1, Math.min(1, v)), t);
        },
      },
    };
  }

  // Fallback using ChannelSplitter and ChannelMerger
  const splitter = ctx.createChannelSplitter(2);
  const leftGain = ctx.createGain();
  const rightGain = ctx.createGain();
  const merger = ctx.createChannelMerger(2);

  splitter.connect(leftGain, 0);
  splitter.connect(rightGain, 1);
  leftGain.connect(merger, 0, 0);
  rightGain.connect(merger, 0, 1);

  let currentPan = 0;
  const updateGains = (panVal: number, atTime?: number, ramp = false) => {
    const clamped = Math.max(-1, Math.min(1, panVal));
    currentPan = clamped;
    // Equal-power panning
    const l = Math.cos(((clamped + 1) * Math.PI) / 4);
    const r = Math.sin(((clamped + 1) * Math.PI) / 4);
    if (atTime !== undefined) {
      if (ramp) {
        leftGain.gain.linearRampToValueAtTime(l, atTime);
        rightGain.gain.linearRampToValueAtTime(r, atTime);
      } else {
        leftGain.gain.setValueAtTime(l, atTime);
        rightGain.gain.setValueAtTime(r, atTime);
      }
    } else {
      leftGain.gain.value = l;
      rightGain.gain.value = r;
    }
  };

  updateGains(0);

  return {
    input: splitter,
    output: merger,
    pan: {
      get value() {
        return currentPan;
      },
      set value(v: number) {
        updateGains(v);
      },
      setValueAtTime(v: number, t: number) {
        updateGains(v, t, false);
      },
      linearRampToValueAtTime(v: number, t: number) {
        updateGains(v, t, true);
      },
    },
  };
}

const impulseResponseCache = new Map<number, AudioBuffer>();

/** Returns cached impulse response for the context's sample rate or builds and caches one. */
export function getCachedImpulseResponse(ctx: BaseAudioContext): AudioBuffer {
  const rate = ctx.sampleRate;
  const cached = impulseResponseCache.get(rate);
  if (cached) return cached;
  const fresh = buildImpulseResponse(ctx);
  impulseResponseCache.set(rate, fresh);
  return fresh;
}

export function clearImpulseResponseCache(): void {
  impulseResponseCache.clear();
}

export interface RemixChain {
  input: AudioNode;
  output: AudioNode;
  apply(settings: RemixSettings): void;
  applyEq(eq: EqSettings): void;
  /** Rejects when the device cannot run the leveler; the sound is left as it was. */
  setLeveler(on: boolean): Promise<void>;
  dispose(): void;
}

/**
 * Builds the realtime effect chain. Takes a `BaseAudioContext`, so it can
 * also run on an `OfflineAudioContext` to measure clipping.
 *
 * Graph (effect mode):
 * input -> bass filter -> dry path + (convolver -> wet filters) -> [leveler] -> limiter -> output
 */
/**
 * EQ gain automation for one band.
 *
 * Realtime playback smooths toward a moved band so the change never clicks.
 * An OfflineAudioContext renders faster than real time, so setTargetAtTime
 * would ramp from 0 dB during the first ~100 ms of the exported file; offline
 * renders must start at the chosen gain instead.
 */
export function applyEqGain(
  param: {
    setValueAtTime(value: number, startTime: number): void;
    setTargetAtTime(value: number, startTime: number, timeConstant: number): void;
  },
  gain: number,
  realtime: boolean,
  now: number,
  smoothing: number,
): void {
  if (realtime) param.setTargetAtTime(gain, now, smoothing);
  else param.setValueAtTime(gain, now);
}
export function createRemixChain(ctx: BaseAudioContext): RemixChain {
  const input = ctx.createGain();
  const output = ctx.createGain();

  // Equalizer: wired in series between input and the rest of the chain,
  // always active (EQ applies even in remix bypass). Practically transparent
  // with all bands at 0 dB, so no separate bypass switch is needed.
  const eqFilters = EQ_FREQUENCIES.map((frequency, index) => {
    const filter = ctx.createBiquadFilter();
    if (index === 0) filter.type = "lowshelf";
    else if (index === EQ_FREQUENCIES.length - 1) filter.type = "highshelf";
    else filter.type = "peaking";
    filter.frequency.value = clampFilterFrequency(frequency, ctx.sampleRate);
    if (filter.type === "peaking") filter.Q.value = clampFilterQ(1.1);
    filter.gain.value = 0;
    return filter;
  });
  // Junction node: the single point the EQ output feeds; the bypass/effect
  // switch manages everything after it.
  const preFx = ctx.createGain();
  const eqHead = eqFilters[0];
  const eqTail = eqFilters[eqFilters.length - 1];

  // Limiter at the equalizer output: prevents bass boosts or stacked band gains
  // from exceeding 0 dBFS and clipping / distorting at the output.
  const eqLimiter = ctx.createDynamicsCompressor();
  eqLimiter.threshold.value = -1;
  eqLimiter.knee.value = 0;
  eqLimiter.ratio.value = 20;
  eqLimiter.attack.value = 0.003;
  eqLimiter.release.value = 0.12;

  if (eqHead && eqTail) {
    input.connect(eqHead);
    for (let i = 0; i < eqFilters.length - 1; i += 1) {
      const current = eqFilters[i];
      const next = eqFilters[i + 1];
      if (current && next) current.connect(next);
    }
    eqTail.connect(eqLimiter);
    eqLimiter.connect(preFx);
  } else {
    input.connect(preFx);
  }

  const bassFilter = ctx.createBiquadFilter();
  bassFilter.type = "lowshelf";
  bassFilter.frequency.value = clampFilterFrequency(120, ctx.sampleRate);

  const dryGain = ctx.createGain();
  const wetGain = ctx.createGain();
  const masterGain = ctx.createGain();
  const wetHighPass = ctx.createBiquadFilter();
  const wetLowPass = ctx.createBiquadFilter();
  const bypassGain = ctx.createGain();
  const effectGain = ctx.createGain();
  const limiter = ctx.createDynamicsCompressor();
  const safetyClipper = ctx.createWaveShaper();
  const ceilingGain = ctx.createGain();
  // Leveler sits right before the limiter: it levels whatever EQ, bass and
  // reverb produced, and the limiter still guards its peaks. The worklet node
  // is created on first use; dry/wet gains crossfade it in and out.
  const levelerDry = ctx.createGain();
  const levelerWet = ctx.createGain();
  let levelerNode: AudioWorkletNode | null = null;
  let levelerOn = false;
  let levelerLinked = false;
  let lastSettings: RemixSettings = { ...DEFAULT_REMIX };
  let disposed = false;

  const convolver = ctx.createConvolver();
  convolver.normalize = false;
  convolver.buffer = getCachedImpulseResponse(ctx);
  wetHighPass.type = "highpass";
  wetHighPass.frequency.value = clampFilterFrequency(180, ctx.sampleRate);
  wetHighPass.Q.value = clampFilterQ(0.7);
  wetLowPass.type = "lowpass";
  wetLowPass.frequency.value = clampFilterFrequency(7_600, ctx.sampleRate);
  wetLowPass.Q.value = clampFilterQ(0.7);

  dryGain.gain.value = 1;
  wetGain.gain.value = 0;
  masterGain.gain.value = 1;
  bypassGain.gain.value = 1;
  effectGain.gain.value = 0;
  limiter.threshold.value = -1;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.12;
  safetyClipper.curve = new Float32Array([-1, 1]);
  // No oversampling: the limiter already keeps peaks under the curve, and 4x
  // oversampling cost the most CPU in the chain for audio that never clips.
  safetyClipper.oversample = "none";
  ceilingGain.gain.value = EFFECT_CEILING;

  // Both paths stay connected; gain crossfade prevents sudden connect/disconnect clicks.
  preFx.connect(bypassGain);
  bypassGain.connect(output);
  preFx.connect(bassFilter);
  bassFilter.connect(dryGain);
  dryGain.connect(masterGain);
  bassFilter.connect(convolver);
  convolver.connect(wetHighPass);
  wetHighPass.connect(wetLowPass);
  wetLowPass.connect(wetGain);
  wetGain.connect(masterGain);
  levelerDry.gain.value = 1;
  levelerWet.gain.value = 0;
  masterGain.connect(levelerDry);
  levelerDry.connect(limiter);
  levelerWet.connect(limiter);
  limiter.connect(safetyClipper);
  safetyClipper.connect(ceilingGain);
  ceilingGain.connect(effectGain);
  effectGain.connect(output);
  let firstApply = true;

  // Idle branches are cut from the graph. Web Audio keeps computing a node
  // whose output is merely multiplied by zero, and the convolver and limiter
  // are the expensive part of this chain; on a busy phone that spare work is
  // what turns into dropouts. A branch is linked before its gain fades in and
  // cut only after it faded out, so neither step clicks.
  let effectLinked = true;
  let wetLinked = true;
  let unlinkTimer: ReturnType<typeof setTimeout> | undefined;
  // An OfflineAudioContext renders faster than real time; timers cannot
  // follow it, so only a realtime context unlinks later.
  const realtime = typeof (ctx as { close?: unknown }).close === "function";

  function linkEffect(on: boolean): void {
    if (on === effectLinked) return;
    try {
      if (on) preFx.connect(bassFilter);
      else preFx.disconnect(bassFilter);
      effectLinked = on;
    } catch {
      // ignore
    }
  }

  function linkWet(on: boolean): void {
    if (on === wetLinked) return;
    try {
      if (on) bassFilter.connect(convolver);
      else bassFilter.disconnect(convolver);
      wetLinked = on;
    } catch {
      // ignore
    }
  }

  /** Linking starts the leveler from unity gain, never from a stale boost. */
  function linkLeveler(on: boolean): void {
    if (!levelerNode || on === levelerLinked) return;
    try {
      if (on) {
        levelerNode.port.postMessage("reset");
        masterGain.connect(levelerNode);
      } else {
        masterGain.disconnect(levelerNode);
      }
      levelerLinked = on;
    } catch {
      // ignore
    }
  }

  function apply(settings: RemixSettings): void {
    const next = sanitizeRemix(settings);
    lastSettings = next;
    const now = ctx.currentTime;
    const bassDb = next.bass * BASS_MAX_DB;
    // Equal-power dry/wet mix: total level must not swell with reverb. The IR
    // is unit-energy normalized per channel so the wet path already matches
    // the dry path; WET_MAKEUP leaves the wet tail headroom.
    const dry = Math.cos(next.reverb * (Math.PI / 2));
    const wet = Math.sin(next.reverb * (Math.PI / 2)) * WET_MAKEUP;
    // Bass compensation: takes back two thirds of the shelf gain (dB); a net
    // +3 dB bass lift remains.
    const master = Math.pow(10, -bassDb / 30);
    // The leveler lives on the effect path, so it keeps that path in use.
    const leveling = levelerOn && levelerNode !== null;
    const shouldBypass = shouldBypassEffectPath(next, leveling);
    const bypassTarget = shouldBypass ? 1 : 0;
    const effectTarget = shouldBypass ? 0 : 1;
    const wantEffect = !shouldBypass;
    const wantWet = wantEffect && next.reverb > 0;
    const wantLeveler = wantEffect && leveling;
    const levelerTarget = wantLeveler ? 1 : 0;
    if (unlinkTimer !== undefined) {
      clearTimeout(unlinkTimer);
      unlinkTimer = undefined;
    }
    // Branches that must carry sound are linked before their gains rise.
    if (wantEffect) linkEffect(true);
    if (wantWet) linkWet(true);
    if (wantLeveler) linkLeveler(true);
    if (firstApply) {
      bassFilter.gain.setValueAtTime(clampFilterGain(bassDb), now);
      dryGain.gain.setValueAtTime(dry, now);
      wetGain.gain.setValueAtTime(wet, now);
      masterGain.gain.setValueAtTime(master, now);
      bypassGain.gain.setValueAtTime(bypassTarget, now);
      effectGain.gain.setValueAtTime(effectTarget, now);
      levelerWet.gain.setValueAtTime(levelerTarget, now);
      levelerDry.gain.setValueAtTime(1 - levelerTarget, now);
      firstApply = false;
      // Gains jump, so the idle branches can go right away.
      linkEffect(wantEffect);
      linkWet(wantWet);
      linkLeveler(wantLeveler);
    } else {
      bassFilter.gain.setTargetAtTime(clampFilterGain(bassDb), now, SMOOTHING_TIME);
      dryGain.gain.setTargetAtTime(dry, now, SMOOTHING_TIME);
      wetGain.gain.setTargetAtTime(wet, now, SMOOTHING_TIME);
      masterGain.gain.setTargetAtTime(master, now, SMOOTHING_TIME);
      bypassGain.gain.setTargetAtTime(bypassTarget, now, SMOOTHING_TIME);
      effectGain.gain.setTargetAtTime(effectTarget, now, SMOOTHING_TIME);
      levelerWet.gain.setTargetAtTime(levelerTarget, now, SMOOTHING_TIME);
      levelerDry.gain.setTargetAtTime(1 - levelerTarget, now, SMOOTHING_TIME);
      if (realtime && (!wantEffect || !wantWet || !wantLeveler)) {
        // setTargetAtTime is within 1% after five time constants.
        unlinkTimer = setTimeout(() => {
          unlinkTimer = undefined;
          if (!wantEffect) linkEffect(false);
          if (!wantWet) linkWet(false);
          if (!wantLeveler) linkLeveler(false);
        }, SMOOTHING_TIME * 5 * 1000 + 50);
      }
    }
  }

  /** Applies band gains with smoothing; call frequency does not matter. */
  function applyEq(eq: EqSettings): void {
    const next = sanitizeEq(eq);
    const now = ctx.currentTime;
    for (let i = 0; i < eqFilters.length; i += 1) {
      const filter = eqFilters[i];
      if (filter) {
        applyEqGain(filter.gain, clampFilterGain(next[i] ?? 0), realtime, now, SMOOTHING_TIME);
      }
    }
  }

  async function setLeveler(on: boolean): Promise<void> {
    levelerOn = on;
    if (on && !levelerNode) {
      await loadLevelerModule(ctx);
      if (disposed) return;
      if (!levelerNode) {
        levelerNode = new AudioWorkletNode(ctx, LEVELER_PROCESSOR);
        levelerNode.connect(levelerWet);
      }
    }
    // Before the first apply the flag is enough: that apply sets everything.
    if (!firstApply) apply(lastSettings);
  }

  function dispose(): void {
    disposed = true;
    if (unlinkTimer !== undefined) {
      clearTimeout(unlinkTimer);
      unlinkTimer = undefined;
    }
    try {
      input.disconnect();
    } catch {
      // ignore
    }
    for (const filter of eqFilters) {
      try {
        filter.disconnect();
      } catch {
        // ignore
      }
    }
    try {
      eqLimiter.disconnect();
    } catch {
      // ignore
    }
    try {
      preFx.disconnect();
    } catch {
      // ignore
    }
    try {
      bassFilter.disconnect();
    } catch {
      // ignore
    }
    try {
      dryGain.disconnect();
    } catch {
      // ignore
    }
    try {
      wetGain.disconnect();
    } catch {
      // ignore
    }
    try {
      convolver.disconnect();
      convolver.buffer = null;
    } catch {
      // ignore
    }
    try {
      wetHighPass.disconnect();
      wetLowPass.disconnect();
    } catch {
      // ignore
    }
    try {
      masterGain.disconnect();
    } catch {
      // ignore
    }
    try {
      levelerDry.disconnect();
      levelerWet.disconnect();
      levelerNode?.disconnect();
      levelerNode = null;
    } catch {
      // ignore
    }
    try {
      bypassGain.disconnect();
      effectGain.disconnect();
      limiter.disconnect();
      safetyClipper.disconnect();
      safetyClipper.curve = null;
      ceilingGain.disconnect();
    } catch {
      // ignore
    }
    try {
      output.disconnect();
    } catch {
      // ignore
    }
  }

  return { input, output, apply, applyEq, setLeveler, dispose };
}
