export interface FormatInfo {
  codec: string;
  bitrate: number | null;
  ext: string;
  sampleRate: number | null;
}

const DOWNLOADED_CODEC_BY_EXTENSION: Record<string, string> = {
  "3ga": "aac",
  aac: "aac",
  ac3: "ac3",
  aif: "aiff",
  aiff: "aiff",
  alac: "alac",
  amr: "amr",
  ape: "ape",
  awb: "amr-wb",
  caf: "caf",
  dts: "dts",
  flac: "flac",
  m4a: "aac",
  mka: "mka",
  mp2: "mp2",
  mp3: "mp3",
  mpc: "mpc",
  opus: "opus",
  spx: "speex",
  wav: "wav",
  wma: "wma",
  wv: "wavpack",
};

/**
 * Ogg and WebM are containers, not codecs: the same extension can hold Opus
 * or Vorbis. Do not guess from the name; the server probe (ffmpeg or the
 * container sniffer) supplies the real codec, and the UI keeps its probe
 * result instead of an extension-derived fallback.
 */
const AMBIGUOUS_CONTAINER_EXTENSIONS = new Set(["oga", "ogg", "ogv", "webm"]);

/** Containers that only ever hold video; their size never estimates audio. */
const VIDEO_ONLY_EXTS = new Set([
  "mp4",
  "m4v",
  "mov",
  "mkv",
  "3gp",
  "3g2",
  "ogv",
  "avi",
  "wmv",
  "flv",
  "f4v",
  "ts",
  "mts",
  "m2ts",
  "mpg",
  "mpeg",
  "m2v",
  "vob",
  "divx",
]);

/**
 * In a file the app downloaded, the codec is known from the extension.
 *
 * Average bitrate is computed from the local file size and real duration.
 * A video file's size also holds the video stream, so its estimate would read
 * far too high (the "opus 1536k" bug) and the audio bitrate is not stored in
 * the container anyway; there only the codec shows.
 */
export function inferDownloadedFormatInfo(
  fileName: string,
  fileSize: number | undefined,
  duration: number,
  videoFile = false,
): FormatInfo | null {
  const match = /\.([A-Za-z0-9]+)$/.exec(fileName.trim());
  const ext = match?.[1]?.toLowerCase() ?? "";
  // Ogg/WebM do not identify their audio codec; let the probe answer.
  if (AMBIGUOUS_CONTAINER_EXTENSIONS.has(ext)) return null;
  const codec = DOWNLOADED_CODEC_BY_EXTENSION[ext] ?? VIDEO_CONTAINER_AUDIO_CODEC[ext];
  if (!codec) return null;
  const bitrate =
    !videoFile &&
    !VIDEO_ONLY_EXTS.has(ext) &&
    typeof fileSize === "number" &&
    Number.isFinite(fileSize) &&
    fileSize > 0 &&
    Number.isFinite(duration) &&
    duration > 0
      ? Math.max(1, Math.round((fileSize * 8) / duration / 1000))
      : null;
  return { codec, bitrate, ext, sampleRate: null };
}

/** Audio codec inside a downloaded video container; the bitrate is not derivable. */
const VIDEO_CONTAINER_AUDIO_CODEC: Record<string, string> = {
  mp4: "aac",
  m4v: "aac",
  mov: "aac",
  mkv: "aac",
  "3gp": "aac",
  "3g2": "aac",
  avi: "mp3",
  wmv: "wma",
  flv: "aac",
  f4v: "aac",
  ts: "aac",
  mts: "aac",
  m2ts: "aac",
  mpg: "mp2",
  mpeg: "mp2",
  m2v: "mp2",
  vob: "ac3",
  divx: "mp3",
};

export function inferVideoAudioCodec(fileName: string): string | null {
  const match = /\.([A-Za-z0-9]+)$/.exec(fileName.trim());
  const ext = match?.[1]?.toLowerCase() ?? "";
  return VIDEO_CONTAINER_AUDIO_CODEC[ext] ?? null;
}

export const FORMAT_INFO_STORAGE_KEY = "turkify:format-info:v1";
const FORMAT_INFO_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_FORMAT_INFO_ENTRIES = 5000;

interface StoredFormatInfo {
  info: FormatInfo;
  savedAt: number;
}

function isFormatInfo(value: unknown): value is FormatInfo {
  if (!value || typeof value !== "object") return false;
  const info = value as Partial<FormatInfo>;
  return (
    typeof info.codec === "string" &&
    info.codec.length > 0 &&
    info.codec.length <= 40 &&
    typeof info.ext === "string" &&
    info.ext.length <= 20 &&
    (info.bitrate === null || (typeof info.bitrate === "number" && Number.isFinite(info.bitrate))) &&
    (info.sampleRate === null || (typeof info.sampleRate === "number" && Number.isFinite(info.sampleRate)))
  );
}

/**
 * A cached badge must match the format its key asked for. The phone app up
 * to 1.1.11 answered "mp4a" to every probe, Opus ones included; those
 * entries are dropped so the row probes again.
 */
function matchesKeyFormat(key: string, info: FormatInfo): boolean {
  const codec = info.codec.toLowerCase();
  if (key.startsWith("opus:")) return codec === "opus";
  if (key.startsWith("aac:")) return codec.startsWith("mp4a") || codec === "aac";
  return true;
}

/**
 * Parsed cache kept in memory. Writing the whole key on every probe meant a
 * full parse, sort and stringify per badge; reads now come from here and the
 * storage write is batched.
 */
let cachedEntries: Record<string, StoredFormatInfo> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const FLUSH_DELAY_MS = 250;

function readEntries(now: number): Record<string, StoredFormatInfo> {
  if (cachedEntries) return cachedEntries;
  if (typeof window === "undefined" || !("localStorage" in window)) return {};
  cachedEntries = readEntriesFromStorage(now);
  return cachedEntries;
}

function readEntriesFromStorage(now: number): Record<string, StoredFormatInfo> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(FORMAT_INFO_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const valid: Record<string, StoredFormatInfo> = {};
    for (const [key, raw] of Object.entries(parsed)) {
      if (!raw || typeof raw !== "object" || key.length > 240) continue;
      const entry = raw as Partial<StoredFormatInfo>;
      if (
        typeof entry.savedAt !== "number" ||
        !Number.isFinite(entry.savedAt) ||
        now - entry.savedAt > FORMAT_INFO_TTL_MS ||
        !isFormatInfo(entry.info) ||
        !matchesKeyFormat(key, entry.info)
      ) continue;
      valid[key] = { info: entry.info, savedAt: entry.savedAt };
    }
    return valid;
  } catch {
    return {};
  }
}

/** One storage write per burst, trimmed to the newest entries. */
function flushEntries(): void {
  flushTimer = null;
  if (!cachedEntries) return;
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return;
    const limited = Object.fromEntries(
      Object.entries(cachedEntries)
        .sort(([, a], [, b]) => b.savedAt - a.savedAt)
        .slice(0, MAX_FORMAT_INFO_ENTRIES),
    );
    cachedEntries = limited;
    window.localStorage.setItem(FORMAT_INFO_STORAGE_KEY, JSON.stringify(limited));
  } catch {
    // Quota full / access blocked: the in-memory cache still answers.
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(flushEntries, FLUSH_DELAY_MS);
}

// Another tab writes the shared cache; without this the parsed copy here stays
// stale until the page reloads.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === FORMAT_INFO_STORAGE_KEY || event.key === null) {
      cachedEntries = null;
    }
  });
}

export function readStoredFormatInfo(now = Date.now()): Record<string, FormatInfo> {
  return Object.fromEntries(
    Object.entries(readEntries(now)).map(([key, entry]) => [key, entry.info]),
  );
}

export function storeFormatInfo(key: string, info: FormatInfo, now = Date.now()): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window) || info.bitrate === null || !isFormatInfo(info)) return false;
    const entries = readEntries(now);
    entries[key] = { info, savedAt: now };
    // Batched: one write per burst instead of a full parse/sort/stringify per
    // probe. The queue's per-key subscribers already carry the result, so no
    // global event is broadcast here.
    scheduleFlush();
    return true;
  } catch {
    return false;
  }
}

export function knownFormatKeys(infoByKey: Record<string, FormatInfo | null>): string[] {
  return Object.entries(infoByKey)
    .filter(([, info]) => info !== null && info.bitrate !== null)
    .map(([key]) => key);
}

export function shouldProbeFormatKey(
  key: string,
  knownKeys: ReadonlySet<string>,
  remembered: FormatInfo | null | undefined,
): boolean {
  return !knownKeys.has(key) && (remembered === undefined || remembered === null || remembered.bitrate === null);
}

export function mergeFormatInfo(
  previous: Record<string, FormatInfo | null>,
  key: string,
  info: FormatInfo | null,
): Record<string, FormatInfo | null> {
  if ((info === null || info.bitrate === null) && key in previous) return previous;
  return { ...previous, [key]: info };
}
