/**
 * Keyless iTunes Search enrichment for Wrapped.
 *
 * Search only, no account, no API key. A 90-day local cache keeps the second
 * open offline; every failure falls back silently to the local statistics.
 */

import { WRAPPED_META_CACHE_KEY, type WrappedSourceTrack } from "./wrapped";
import { readWrappedMetaEnabled } from "./wrapped-meta-settings";

export * from "./wrapped-meta-settings";

export const WRAPPED_META_TTL_MS = 90 * 24 * 60 * 60 * 1_000;
const ITUNES_ENDPOINT = "https://itunes.apple.com/search";
const REQUEST_TIMEOUT_MS = 4_000;

export interface WrappedMeta {
  genre?: string;
  releaseYear?: number;
  album?: string;
  cover?: string;
}

interface WrappedMetaEntry {
  /** null is a definitive, successful search with no matching song. */
  meta: WrappedMeta | null;
  fetchedAt: number;
}

export interface WrappedMetaCache {
  version: 1;
  entries: Record<string, WrappedMetaEntry>;
}

function emptyCache(): WrappedMetaCache {
  return { version: 1, entries: {} };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown, max = 240): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function cleanMeta(value: unknown): WrappedMeta | null {
  if (!isObject(value)) return null;
  const genre = cleanText(value.genre, 80);
  const album = cleanText(value.album, 240);
  const cover = cleanText(value.cover, 2_048);
  const releaseYear = typeof value.releaseYear === "number" && Number.isInteger(value.releaseYear)
    && value.releaseYear >= 1900 && value.releaseYear <= 2100
    ? value.releaseYear
    : undefined;
  if (!genre && !album && !cover && !releaseYear) return null;
  return {
    ...(genre ? { genre } : {}),
    ...(releaseYear ? { releaseYear } : {}),
    ...(album ? { album } : {}),
    ...(cover ? { cover } : {}),
  };
}

export function readMetaCache(raw: string | null, now = Date.now()): WrappedMetaCache {
  try {
    if (!raw) return emptyCache();
    const value: unknown = JSON.parse(raw);
    if (!isObject(value) || !isObject(value.entries)) return emptyCache();
    const entries: Record<string, WrappedMetaEntry> = {};
    for (const [key, entry] of Object.entries(value.entries)) {
      if (!key || key.length > 512 || !isObject(entry)) continue;
      const fetchedAt = entry.fetchedAt;
      if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt) || fetchedAt < 0) continue;
      // A clock far in the future would pin a stale entry forever; readMetaCache
      // is the gate, so the caller-supplied clock actually matters here.
      if (fetchedAt > now + 5 * 60 * 1_000) continue;
      if (entry.meta === null) {
        entries[key] = { meta: null, fetchedAt };
        continue;
      }
      const meta = cleanMeta(entry.meta);
      if (!meta) continue;
      entries[key] = { meta, fetchedAt };
    }
    return { version: 1, entries };
  } catch {
    return emptyCache();
  }
}

/** Fresh entries only; stale or future-dated records are ignored. */
function isFreshEntry(entry: WrappedMetaEntry, now: number, ttlMs: number): boolean {
  const age = now - entry.fetchedAt;
  return age >= -5 * 60 * 1_000 && age < ttlMs;
}

export function freshMetaEntries(
  cache: WrappedMetaCache,
  now = Date.now(),
  ttlMs = WRAPPED_META_TTL_MS,
): Record<string, WrappedMeta> {
  const fresh: Record<string, WrappedMeta> = {};
  for (const [key, entry] of Object.entries(cache.entries)) {
    if (entry.meta === null || !isFreshEntry(entry, now, ttlMs)) continue;
    fresh[key] = entry.meta;
  }
  return fresh;
}

function setCacheEntry(
  cache: WrappedMetaCache,
  key: string,
  entry: WrappedMetaEntry,
): WrappedMetaCache {
  // Re-insert refreshed keys so the 500-entry cap evicts the least recently
  // used record, rather than evicting a just-renewed record or the new key.
  const entries = Object.fromEntries(
    Object.entries(cache.entries).filter(([existingKey]) => existingKey !== key),
  );
  entries[key] = entry;
  const keys = Object.keys(entries);
  if (keys.length > 500) {
    for (const oldest of keys.slice(0, keys.length - 500)) delete entries[oldest];
  }
  return { version: 1, entries };
}

export function setMetaCacheEntry(
  cache: WrappedMetaCache,
  key: string,
  meta: WrappedMeta,
  now = Date.now(),
): WrappedMetaCache {
  const clean = cleanMeta(meta);
  if (!clean) return cache;
  return setCacheEntry(cache, key, { meta: clean, fetchedAt: now });
}

function setMetaCacheMiss(
  cache: WrappedMetaCache,
  key: string,
  now: number,
): WrappedMetaCache {
  return setCacheEntry(cache, key, { meta: null, fetchedAt: now });
}

export function loadMetaCache(): WrappedMetaCache {
  try {
    if (typeof window === "undefined") return emptyCache();
    return readMetaCache(window.localStorage.getItem(WRAPPED_META_CACHE_KEY));
  } catch {
    return emptyCache();
  }
}

export function saveMetaCache(cache: WrappedMetaCache): boolean {
  try {
    if (typeof window === "undefined") return false;
    window.localStorage.setItem(WRAPPED_META_CACHE_KEY, JSON.stringify(cache));
    return true;
  } catch {
    return false;
  }
}

/** Artist + title, normalised: a re-downloaded id still hits this entry. */
export function wrappedMetaKey(artist: string, title: string): string {
  return `${artist.toLocaleLowerCase("en-US").trim()}\u0000${title.toLocaleLowerCase("en-US").trim()}`;
}

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("en-US")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function titleVariants(value: string): Set<string> {
  const withoutVersion = value
    .replace(/\s*\([^)]*\b(?:feat|ft|featuring|remaster(?:ed)?|live|radio edit)\b\.?[^)]*\)/gi, "")
    .replace(/\s*\[[^\]]*\b(?:feat|ft|featuring|remaster(?:ed)?|live|radio edit)\b\.?[^\]]*\]/gi, "")
    .replace(/\s+-\s+(?=[^-]*\b(?:remaster(?:ed)?|live|radio edit)\b).*$/i, "");
  return new Set([normalizeSearchText(value), normalizeSearchText(withoutVersion)].filter(Boolean));
}

function titlesMatch(expected: string, actual: string): boolean {
  const expectedVariants = titleVariants(expected);
  if (expectedVariants.size === 0) return false;
  for (const variant of titleVariants(actual)) {
    if (expectedVariants.has(variant)) return true;
  }
  return false;
}

function artistParts(value: string): string[] {
  const primaryCredits = value
    .replace(/\s*\(\b(?:feat|ft|featuring)\b\.?[^)]*\)/gi, "")
    .replace(/\s+\b(?:feat|ft|featuring)\b\.?\s+.*$/i, "");
  return primaryCredits
    .split(/\s*(?:,|;|&|\s+\/\s+|\s+and\s+|\s+ve\s+|\s+x\s+)\s*/i)
    .map(normalizeSearchText)
    .map((part) => part.replace(/^the\s+/, ""))
    .filter(Boolean);
}

function artistsMatch(expected: string, actual: string): boolean {
  if (!expected.trim()) return false;
  const expectedName = normalizeSearchText(expected).replace(/^the\s+/, "");
  const actualName = normalizeSearchText(actual).replace(/^the\s+/, "");
  if (!expectedName || !actualName) return false;
  if (expectedName === actualName) return true;

  const expectedParts = artistParts(expected);
  const actualParts = artistParts(actual);
  if (expectedParts[0] && expectedParts[0] === actualParts[0]) return true;
  return expectedParts.length === actualParts.length
    && expectedParts.length > 1
    && expectedParts.every((part) => actualParts.includes(part));
}

function resultMatchesTrack(
  result: Record<string, unknown>,
  track: Pick<WrappedSourceTrack, "title" | "artist">,
): boolean {
  return typeof result.trackName === "string"
    && typeof result.artistName === "string"
    && titlesMatch(track.title, result.trackName)
    && artistsMatch(track.artist, result.artistName);
}

/** Picks the first usable matching result. The optional track keeps the old parser API intact. */
export function parseItunesSearch(
  payload: unknown,
  track?: Pick<WrappedSourceTrack, "title" | "artist">,
): WrappedMeta | null {
  if (!isObject(payload) || !Array.isArray(payload.results)) return null;
  for (const result of payload.results) {
    if (!isObject(result) || (track && !resultMatchesTrack(result, track))) continue;
    const genre = cleanText(result.primaryGenreName, 80);
    const album = cleanText(result.collectionName, 240);
    const rawCover = cleanText(result.artworkUrl100, 2_048);
    const cover = rawCover?.replace(/\/\d+x\d+bb/, "/600x600bb");
    let releaseYear: number | undefined;
    if (typeof result.releaseDate === "string") {
      const match = /^(\d{4})-/.exec(result.releaseDate);
      if (match) {
        const year = Number(match[1]);
        if (year >= 1900 && year <= 2100) releaseYear = year;
      }
    }
    if (!genre && !album && !cover && !releaseYear) continue;
    return {
      ...(genre ? { genre } : {}),
      ...(releaseYear ? { releaseYear } : {}),
      ...(album ? { album } : {}),
      ...(cover ? { cover } : {}),
    };
  }
  return null;
}

type ItunesLookup =
  | { kind: "found"; meta: WrappedMeta }
  | { kind: "miss" }
  | { kind: "retry" }
  | { kind: "abort" }
  | { kind: "disabled" };

interface ItunesRequestOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Test/tooling override; production reads the persisted privacy switch. */
  enabled?: boolean;
}

async function requestItunesMeta(
  track: Pick<WrappedSourceTrack, "title" | "artist">,
  options: ItunesRequestOptions,
): Promise<ItunesLookup> {
  // The privacy gate is the last thing before a request: no artist or title
  // leaves the device while enrichment is disabled.
  if (!(options.enabled ?? readWrappedMetaEnabled())) return { kind: "disabled" };
  if (options.signal?.aborted) return { kind: "abort" };
  const fetcher = options.fetcher ?? fetch;
  const controller = typeof AbortController === "undefined" ? null : new AbortController();
  const timer = controller
    ? setTimeout(() => controller.abort(), options.timeoutMs ?? REQUEST_TIMEOUT_MS)
    : null;
  const aborted = Symbol("aborted");
  let abortPromise: Promise<typeof aborted> | null = null;
  let onExternalAbort: (() => void) | null = null;
  if (options.signal) {
    abortPromise = new Promise((resolve) => {
      onExternalAbort = () => {
        controller?.abort();
        resolve(aborted);
      };
      options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    });
  }
  try {
    const query = Array.from(`${track.artist} ${track.title}`.trim()).slice(0, 180).join("");
    const url = `${ITUNES_ENDPOINT}?term=${encodeURIComponent(query)}&entity=song&limit=10`;
    const request = fetcher(url, {
      signal: controller?.signal,
      headers: { Accept: "application/json" },
    });
    const response = await (abortPromise ? Promise.race([request, abortPromise]) : request);
    if (response === aborted) return { kind: "abort" };
    if (!response.ok) return { kind: "retry" };
    const payload: unknown = await response.json();
    if (!isObject(payload) || !Array.isArray(payload.results)) return { kind: "retry" };
    const meta = parseItunesSearch(payload, track);
    return meta ? { kind: "found", meta } : { kind: "miss" };
  } catch {
    return { kind: options.signal?.aborted ? "abort" : "retry" };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (options.signal && onExternalAbort) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function fetchItunesMeta(
  track: Pick<WrappedSourceTrack, "title" | "artist">,
  options: ItunesRequestOptions = {},
): Promise<WrappedMeta | null> {
  const result = await requestItunesMeta(track, options);
  return result.kind === "found" ? result.meta : null;
}

interface EnrichOptions extends ItunesRequestOptions {
  now?: number;
  cache?: WrappedMetaCache;
  concurrency?: number;
}

/**
 * Enriches up to three songs at a time. Fresh positive and negative entries
 * never touch the network; transport failures stay retryable.
 */
export async function enrichWrappedMeta(
  tracks: WrappedSourceTrack[],
  options: EnrichOptions = {},
): Promise<{ meta: Record<string, WrappedMeta>; cache: WrappedMetaCache }> {
  const now = options.now ?? Date.now();
  const cache = options.cache ?? loadMetaCache();
  const enabled = options.enabled ?? readWrappedMetaEnabled();
  const fresh = freshMetaEntries(cache, now);
  const result: Record<string, WrappedMeta> = {};
  const jobs = new Map<string, { key: string; tracks: WrappedSourceTrack[] }>();
  for (const track of tracks) {
    const key = wrappedMetaKey(track.artist, track.title);
    if (fresh[key]) {
      result[track.id] = fresh[key];
      continue;
    }
    const cached = cache.entries[key];
    if (cached?.meta === null && isFreshEntry(cached, now, WRAPPED_META_TTL_MS)) continue;
    const job = jobs.get(key);
    if (job) job.tracks.push(track);
    else jobs.set(key, { key, tracks: [track] });
  }
  const queue = Array.from(jobs.values());
  if (!enabled) return { meta: result, cache };

  let nextCache = cache;
  const worker = async () => {
    while (queue.length > 0 && !options.signal?.aborted) {
      const job = queue.shift();
      if (!job) return;
      const lookup = await requestItunesMeta(job.tracks[0], {
        fetcher: options.fetcher,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        enabled,
      });
      if (lookup.kind === "abort" || lookup.kind === "disabled") return;
      if (lookup.kind === "retry") continue;
      if (lookup.kind === "miss") {
        nextCache = setMetaCacheMiss(nextCache, job.key, now);
        continue;
      }
      for (const track of job.tracks) result[track.id] = lookup.meta;
      nextCache = setMetaCacheEntry(nextCache, job.key, lookup.meta, now);
    }
  };
  const workers = Math.max(1, Math.min(3, options.concurrency ?? 3));
  try {
    await Promise.all(Array.from({ length: workers }, worker));
  } finally {
    // Completed lookups remain useful even when the caller aborts or unmounts.
    saveMetaCache(nextCache);
  }
  return { meta: result, cache: nextCache };
}
