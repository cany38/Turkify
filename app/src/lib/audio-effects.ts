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

/**
 * General settings last offered by the main device, as JSON fingerprints.
 * Recording them keeps a local reset (Normal preset, flat EQ) from instantly
 * re-adopting the same remote value; only a changed remote value re-arms.
 */
export const ADOPTED_SETTINGS_KEY = "turkify:adopted-settings:v1";

export interface AdoptedSettingsFingerprints {
  remix?: string;
  eq?: string;
  format?: string;
}

export function readAdoptedSettingsFingerprints(): AdoptedSettingsFingerprints {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return {};
    const parsed: unknown = JSON.parse(window.localStorage.getItem(ADOPTED_SETTINGS_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as AdoptedSettingsFingerprints;
  } catch {
    return {};
  }
}

/** Records the fingerprint when unseen; true when this value is new. */
export function markAdoptedSetting(field: keyof AdoptedSettingsFingerprints, fingerprint: string): boolean {
  const current = readAdoptedSettingsFingerprints();
  if (current[field] === fingerprint) return false;
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(
      ADOPTED_SETTINGS_KEY,
      JSON.stringify({ ...current, [field]: fingerprint }),
    );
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
const SPEED_MAX = 1.5;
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
export function needsAudioGraph(remix: RemixSettings, eq: EqSettings): boolean {
  if (remix.reverb !== 0 || remix.bass !== 0) return true;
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

export interface RemixChain {
  input: AudioNode;
  output: AudioNode;
  apply(settings: RemixSettings): void;
  applyEq(eq: EqSettings): void;
  dispose(): void;
}

/**
 * Builds the realtime effect chain. Takes a `BaseAudioContext`, so it can
 * also run on an `OfflineAudioContext` to measure clipping.
 *
 * Graph (effect mode):
 * input -> bass filter -> dry path + (convolver -> wet filters) -> limiter -> output
 */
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
    filter.frequency.value = frequency;
    if (filter.type === "peaking") filter.Q.value = 1.1;
    filter.gain.value = 0;
    return filter;
  });
  // Junction node: the single point the EQ output feeds; the bypass/effect
  // switch manages everything after it.
  const preFx = ctx.createGain();
  const eqHead = eqFilters[0];
  const eqTail = eqFilters[eqFilters.length - 1];
  if (eqHead && eqTail) {
    input.connect(eqHead);
    for (let i = 0; i < eqFilters.length - 1; i += 1) {
      const current = eqFilters[i];
      const next = eqFilters[i + 1];
      if (current && next) current.connect(next);
    }
    eqTail.connect(preFx);
  } else {
    input.connect(preFx);
  }

  const bassFilter = ctx.createBiquadFilter();
  bassFilter.type = "lowshelf";
  bassFilter.frequency.value = 120;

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

  const convolver = ctx.createConvolver();
  convolver.normalize = false;
  convolver.buffer = buildImpulseResponse(ctx);
  wetHighPass.type = "highpass";
  wetHighPass.frequency.value = 180;
  wetHighPass.Q.value = 0.7;
  wetLowPass.type = "lowpass";
  wetLowPass.frequency.value = 7_600;
  wetLowPass.Q.value = 0.7;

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
  masterGain.connect(limiter);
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

  function apply(settings: RemixSettings): void {
    const next = sanitizeRemix(settings);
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
    const shouldBypass = isDefaultRemix(next);
    const bypassTarget = shouldBypass ? 1 : 0;
    const effectTarget = shouldBypass ? 0 : 1;
    const wantEffect = !shouldBypass;
    const wantWet = wantEffect && next.reverb > 0;
    if (unlinkTimer !== undefined) {
      clearTimeout(unlinkTimer);
      unlinkTimer = undefined;
    }
    // Branches that must carry sound are linked before their gains rise.
    if (wantEffect) linkEffect(true);
    if (wantWet) linkWet(true);
    if (firstApply) {
      bassFilter.gain.setValueAtTime(bassDb, now);
      dryGain.gain.setValueAtTime(dry, now);
      wetGain.gain.setValueAtTime(wet, now);
      masterGain.gain.setValueAtTime(master, now);
      bypassGain.gain.setValueAtTime(bypassTarget, now);
      effectGain.gain.setValueAtTime(effectTarget, now);
      firstApply = false;
      // Gains jump, so the idle branches can go right away.
      linkEffect(wantEffect);
      linkWet(wantWet);
    } else {
      bassFilter.gain.setTargetAtTime(bassDb, now, SMOOTHING_TIME);
      dryGain.gain.setTargetAtTime(dry, now, SMOOTHING_TIME);
      wetGain.gain.setTargetAtTime(wet, now, SMOOTHING_TIME);
      masterGain.gain.setTargetAtTime(master, now, SMOOTHING_TIME);
      bypassGain.gain.setTargetAtTime(bypassTarget, now, SMOOTHING_TIME);
      effectGain.gain.setTargetAtTime(effectTarget, now, SMOOTHING_TIME);
      if (realtime && (!wantEffect || !wantWet)) {
        // setTargetAtTime is within 1% after five time constants.
        unlinkTimer = setTimeout(() => {
          unlinkTimer = undefined;
          if (!wantEffect) linkEffect(false);
          if (!wantWet) linkWet(false);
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
      if (filter) filter.gain.setTargetAtTime(next[i] ?? 0, now, SMOOTHING_TIME);
    }
  }

  function dispose(): void {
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
      bypassGain.disconnect();
      effectGain.disconnect();
      limiter.disconnect();
      safetyClipper.disconnect();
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

  return { input, output, apply, applyEq, dispose };
}
