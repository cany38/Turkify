/**
 * Turkify remix ses motoru: hiz / reverb / bass boost.
 *
 * UI yok; bu dosya yalnizca veri + Web Audio zinciri kurar.
 * - Yeniden kodlama / yeniden orneklemeleme yok: her sey gercek zamanli grafikte.
 * - Varsayilan ayarlarda zincir gercek bypass'tir (giris dogrudan cikisa bagli).
 * - Hiz bu grafikte degil, HTMLAudioElement.playbackRate ile uygulanir.
 */

export interface RemixSettings {
  speed: number;
  reverb: number;
  bass: number;
}

export const DEFAULT_REMIX: RemixSettings = { speed: 1, reverb: 0, bass: 0 };

export const REMIX_STORAGE_KEY = "turkify:remix:v1";

const SPEED_MIN = 0.5;
const SPEED_MAX = 1.5;
const AMOUNT_MIN = 0;
const AMOUNT_MAX = 1;
/** bass = 1 iken lowshelf kazanci; uzerine cikilmaz. */
const BASS_MAX_DB = 9;
/** Kod icinde uretilen impulse response suresi (sn). */
const IR_SECONDS = 1.8;
/** Islak yol trimi (lineer kazanc): IR kanal basina birim enerjiye normalize
 * edildigi ve `convolver.normalize = false` oldugu icin islak yol zaten kuru
 * yolla ayni seviyededir; ek telafiye gerek yoktur. */
const WET_MAKEUP = 1.0;
/** Parametre gecislerini tik/pat'siz yapan yumusatma suresi (sn). */
const SMOOTHING_TIME = 0.02;

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Gelen degerleri sinirlarina kirpar; NaN/Infinity/yanlis tipe dayaniklidir. */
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

/** Ayarlar varsayilanla ayni mi (bypass kosulu). */
export function isDefaultRemix(settings: RemixSettings): boolean {
  return (
    settings.speed === DEFAULT_REMIX.speed &&
    settings.reverb === DEFAULT_REMIX.reverb &&
    settings.bass === DEFAULT_REMIX.bass
  );
}

/** Gecersiz/eksik alanda null doner; bozuk degeri sessizce kabul etmez. */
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
    // Bozuk kayit / erisim engeli uygulamayi cokertmesin; yok say.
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
    // Kota dolmasi / erisim engeli sessizce yok sayilir.
    return false;
  }
}

/** Kod icinde uretilen stereo impulse response: ustel sonumlenen gurultu. */
function buildImpulseResponse(ctx: BaseAudioContext): AudioBuffer {
  const rate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(rate * IR_SECONDS));
  const buffer = ctx.createBuffer(2, length, rate);
  const energies: number[] = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
    const data = buffer.getChannelData(ch);
    let channelEnergy = 0;
    for (let i = 0; i < length; i += 1) {
      const t = i / length;
      const decay = Math.exp(-3.5 * t);
      const sample = (Math.random() * 2 - 1) * decay;
      data[i] = sample;
      channelEnergy += sample * sample;
    }
    energies.push(channelEnergy);
  }
  // Kanal basina enerji normalizasyonu: her kanal kendi enerjisine gore birim
  // enerjiye (1.0) olceklenir; boylece konvolusyon genis bantli sinyal icin
  // yaklasik RMS-koruyucu olur. Kanallarin enerjisi toplanmaz.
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
  dispose(): void;
}

/**
 * Gercek zamanli efekt zinciri kurar. `BaseAudioContext` alir, boylece
 * `OfflineAudioContext` ile de kurulup kirpma olculebilir.
 *
 * Grafik (efekt modunda):
 * input -> bass filtresi -> kuru yol + (convolver -> islak yol) -> master -> output
 */
export function createRemixChain(ctx: BaseAudioContext): RemixChain {
  const input = ctx.createGain();
  const output = ctx.createGain();

  const bassFilter = ctx.createBiquadFilter();
  bassFilter.type = "lowshelf";
  bassFilter.frequency.value = 120;

  const dryGain = ctx.createGain();
  const wetGain = ctx.createGain();
  const masterGain = ctx.createGain();

  const convolver = ctx.createConvolver();
  convolver.normalize = false;
  convolver.buffer = buildImpulseResponse(ctx);

  dryGain.gain.value = 1;
  wetGain.gain.value = 0;
  masterGain.gain.value = 1;

  // Baslangic: gercek bypass — giris dogrudan cikisa bagli, efekt yolu kopuk.
  input.connect(output);
  let bypassed = true;

  function connectEffectPath(): void {
    input.connect(bassFilter);
    bassFilter.connect(dryGain);
    dryGain.connect(masterGain);
    bassFilter.connect(convolver);
    convolver.connect(wetGain);
    wetGain.connect(masterGain);
    masterGain.connect(output);
  }

  function disconnectEffectPath(): void {
    try {
      input.disconnect(bassFilter);
    } catch {
      // yok say
    }
    try {
      bassFilter.disconnect(dryGain);
    } catch {
      // yok say
    }
    try {
      dryGain.disconnect(masterGain);
    } catch {
      // yok say
    }
    try {
      bassFilter.disconnect(convolver);
    } catch {
      // yok say
    }
    try {
      convolver.disconnect(wetGain);
    } catch {
      // yok say
    }
    try {
      wetGain.disconnect(masterGain);
    } catch {
      // yok say
    }
    try {
      masterGain.disconnect(output);
    } catch {
      // yok say
    }
  }

  function apply(settings: RemixSettings): void {
    const next = sanitizeRemix(settings);
    const now = ctx.currentTime;
    const bassDb = next.bass * BASS_MAX_DB;
    // Esit guclu kuru/islak karisim: toplam seviye reverb ile sismesin. IR
    // kanal basina birim enerjiye normalize edildigi icin islak yol zaten
    // kuru yolla ayni seviyededir; WET_MAKEUP yalnizca kucuk trim icindir.
    const dry = Math.cos(next.reverb * (Math.PI / 2));
    const wet = Math.sin(next.reverb * (Math.PI / 2)) * WET_MAKEUP;
    // Bass telafisi: shelf kazancinin ucde ikisini (dB) geri alir; net +3 dB
    // bas artisi kalir.
    const master = Math.pow(10, -bassDb / 30);
    bassFilter.gain.setTargetAtTime(bassDb, now, SMOOTHING_TIME);
    dryGain.gain.setTargetAtTime(dry, now, SMOOTHING_TIME);
    wetGain.gain.setTargetAtTime(wet, now, SMOOTHING_TIME);
    masterGain.gain.setTargetAtTime(master, now, SMOOTHING_TIME);

    const shouldBypass = isDefaultRemix(next);
    if (shouldBypass && !bypassed) {
      // Once dogrudan yolu bagla, sonra efekt yolunu kopar: bosluk tik'i olmasin.
      try {
        input.connect(output);
      } catch {
        // yok say
      }
      disconnectEffectPath();
      bypassed = true;
    } else if (!shouldBypass && bypassed) {
      // Once efekt yolunu bagla, sonra dogrudan yolu kopar.
      try {
        connectEffectPath();
      } catch {
        // yok say
      }
      try {
        input.disconnect(output);
      } catch {
        // yok say
      }
      bypassed = false;
    }
  }

  function dispose(): void {
    try {
      input.disconnect();
    } catch {
      // yok say
    }
    try {
      bassFilter.disconnect();
    } catch {
      // yok say
    }
    try {
      dryGain.disconnect();
    } catch {
      // yok say
    }
    try {
      wetGain.disconnect();
    } catch {
      // yok say
    }
    try {
      convolver.disconnect();
    } catch {
      // yok say
    }
    try {
      masterGain.disconnect();
    } catch {
      // yok say
    }
    try {
      output.disconnect();
    } catch {
      // yok say
    }
  }

  return { input, output, apply, dispose };
}
