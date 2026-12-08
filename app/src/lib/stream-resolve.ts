import fs from "fs";
import os from "os";
import path from "path";
import { parseAudioFormat } from "./audio-format";
import { pythonBin } from "./python-bin";
import { getYtDlpVideoStreamSelector } from "./podcast";
import {
  isStreamUrlExpired,
  parseStreamUrlExpiry,
  resolveYoutubeVideoId,
  runCommand,
  sanitizeSearchTitle,
} from "./external-audio";
import {
  isCookieError,
  isSignInRequired,
  friendlyYoutubeError,
  pushCookies,
  pushFallbackClients,
} from "./yt-dlp-auth";
import { parseInstagramUrl } from "./instagram-link";
import type { AudioFormat } from "./audio-format";

/**
 * Resolving the audio stream address.
 *
 * This runs yt-dlp and takes 2-25 seconds. It used to happen inside the
 * `<audio>` element's own request: the element held a half-open download for
 * seconds, and switching tracks forced the browser to tear that download
 * down first. Resolution now runs on a separate endpoint, and the element
 * only attaches to a ready address.
 *
 * Caches live on `globalThis` so HMR does not lose them.
 */

const CACHE_TTL_MS = 30 * 60 * 1000;
/**
 * A failed resolve is remembered briefly: tapping a broken track twice
 * should not wait 25 seconds from scratch. Kept short on purpose - a
 * failure is usually one video's sign-in wall, and a minute of "try again
 * shortly" for a track that would now resolve reads as a broken app.
 */
const NEGATIVE_TTL_MS = 10 * 1000;
const RESOLVE_TIMEOUT_MS = 25_000;
/**
 * The alternate-upload search opens up to five videos instead of one, so it
 * needs more room than a single resolve.
 */
const ALTERNATE_TIMEOUT_MS = 40_000;

const CACHE_MAX_ENTRIES = 500;

interface CacheEntry {
  url: string;
  expiresAt: number;
}

interface FailureEntry {
  error: string;
  expiresAt: number;
}

const cacheGlobal = globalThis as typeof globalThis & {
  __turkifyStreamUrlCache?: Map<string, CacheEntry>;
  __turkifyStreamFailCache?: Map<string, FailureEntry>;
  __turkifyInFlightResolutions?: Map<string, SharedResolution>;
};
const urlCache = (cacheGlobal.__turkifyStreamUrlCache ??= new Map<string, CacheEntry>());
const failCache = (cacheGlobal.__turkifyStreamFailCache ??= new Map<string, FailureEntry>());

function rememberUrl(key: string, url: string, expiresAt = Date.now() + CACHE_TTL_MS): void {
  const now = Date.now();
  urlCache.delete(key);
  urlCache.set(key, { url, expiresAt });
  for (const [k, entry] of urlCache) {
    if (entry.expiresAt <= now) urlCache.delete(k);
  }
  while (urlCache.size > CACHE_MAX_ENTRIES) {
    const oldest = urlCache.keys().next();
    if (oldest.done) break;
    urlCache.delete(oldest.value);
  }
}

function rememberFailure(key: string, error: string): void {
  const now = Date.now();
  failCache.delete(key);
  failCache.set(key, { error, expiresAt: now + NEGATIVE_TTL_MS });
  for (const [k, entry] of failCache) {
    if (entry.expiresAt <= now) failCache.delete(k);
  }
  while (failCache.size > CACHE_MAX_ENTRIES) {
    const oldest = failCache.keys().next();
    if (oldest.done) break;
    failCache.delete(oldest.value);
  }
}
const inFlightResolutions = (cacheGlobal.__turkifyInFlightResolutions ??=
  new Map<string, SharedResolution>());

export interface StreamTarget {
  cacheKey: string;
  target: string;
  format: AudioFormat;
  title: string;
  artist: string;
  expectedDuration: number;
  /** Fallback matching only makes sense for query-based (Spotify) requests. */
  query: string;
  /** Instagram target: media URL must stay on the Instagram/Facebook CDN allowlist. */
  source?: "instagram";
  /**
   * Set for a video stream (an undownloaded podcast's picture): the height in
   * pixels the video-only flavour is capped at. Absent for audio.
   */
  videoHeight?: number;
}

export type StreamTargetResult =
  | { ok: true; value: StreamTarget }
  | { ok: false; error: string; status: number };

/**
 * Interprets request parameters in one place.
 *
 * Both the resolve endpoint and the stream endpoint use it, so both produce
 * the same cache key and the stream endpoint always finds the resolve result.
 */
export function readStreamTarget(params: URLSearchParams): StreamTargetResult {
  const videoId = params.get("v")?.trim() ?? "";
  const query = params.get("q")?.trim() ?? "";
  const title = params.get("title")?.trim() ?? "";
  const artist = params.get("artist")?.trim() ?? "";
  const rawDuration = Number.parseFloat(params.get("duration") ?? "");
  const expectedDuration =
    Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : 0;

  const parsedFormat = parseAudioFormat(params.get("format"));
  if (!parsedFormat.ok) {
    return { ok: false, error: "Geçersiz ses formatı.", status: 400 };
  }
  const format = parsedFormat.value;

  // A video stream (undownloaded podcast picture): the height caps the
  // video-only flavour. 0 means a plain audio stream.
  const rawVideo = params.get("video")?.trim() ?? "";
  const parsedVideo = rawVideo ? Number.parseInt(rawVideo, 10) : 0;
  const videoHeight =
    Number.isFinite(parsedVideo) && parsedVideo >= 144 && parsedVideo <= 2160
      ? Math.round(parsedVideo)
      : 0;
  const prefix = videoHeight > 0 ? `video${videoHeight}` : format;

  const instagramUrl = params.get("instagramUrl")?.trim() ?? "";
  if (instagramUrl) {
    const parsed = parseInstagramUrl(instagramUrl);
    if (!parsed) {
      return { ok: false, error: "Geçersiz Instagram bağlantısı.", status: 400 };
    }
    return {
      ok: true,
      value: {
        cacheKey: `${prefix}:ig:${parsed.shortcode}`,
        target: parsed.canonicalUrl,
        format,
        title,
        artist,
        expectedDuration,
        query: "",
        source: "instagram",
        ...(videoHeight > 0 ? { videoHeight } : {}),
      },
    };
  }

  if (videoId) {
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
      return { ok: false, error: "Geçersiz video kimliği.", status: 400 };
    }
    return {
      ok: true,
      value: {
        cacheKey: `${prefix}:v:${videoId}`,
        target: `https://www.youtube.com/watch?v=${videoId}`,
        format,
        title,
        artist,
        expectedDuration,
        query: "",
        ...(videoHeight > 0 ? { videoHeight } : {}),
      },
    };
  }

  if (query) {
    if (query.length < 2 || query.length > 200) {
      return { ok: false, error: "Sorgu çok kısa veya çok uzun.", status: 400 };
    }
    // Spotify rows carry no playable audio; search YouTube for the match.
    return {
      ok: true,
      value: {
        cacheKey: `${prefix}:q:${query.toLowerCase()}:${title.toLowerCase()}:${artist.toLowerCase()}${expectedDuration > 0 ? `:${expectedDuration}` : ""}`,
        target: `ytsearch1:${query}`,
        format,
        title,
        artist,
        expectedDuration,
        query,
        ...(videoHeight > 0 ? { videoHeight } : {}),
      },
    };
  }

  return { ok: false, error: "Çalınacak kaynak belirtilmedi.", status: 400 };
}

/** One yt-dlp run; `fallback` asks through the embedded player instead; `skipCookies` enables anonymous fallback. */
async function runResolve(
  target: string,
  selector: string,
  signal: AbortSignal,
  fallback: boolean,
  skipCookies = false,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const args = ["-m", "yt_dlp", "-g", "-f", selector];
  if (!skipCookies) {
    pushCookies(args);
  }
  if (fallback) {
    pushFallbackClients(args);
    try {
      const denoPath = path.join(os.homedir(), ".spotdl", "deno.exe");
      if (fs.existsSync(denoPath)) args.push("--js-runtimes", `deno:${denoPath}`);
    } catch {
      // ignore
    }
  }
  // "--" separator prevents target from being parsed as CLI options (BUG #102)
  args.push("--", target);

  const result = await runCommand(
    pythonBin(),
    args,
    RESOLVE_TIMEOUT_MS,
    signal,
    "playback",
  );
  if (result.aborted) return { url: null, error: "İstek iptal edildi.", aborted: true };
  if (result.timedOut) {
    return { url: null, error: "Ses adresi çözülürken zaman aşımı.", aborted: false };
  }

  // BUG #086: If cookies are corrupt/unreadable, retry anonymously
  if (!skipCookies && result.code !== 0 && isCookieError(`${result.stdout}\n${result.stderr}`)) {
    console.warn("Cookies unreadable/corrupted in runResolve. Retrying anonymously.");
    return runResolve(target, selector, signal, fallback, true);
  }

  // BUG #103: Format unavailable fallback to general bestaudio
  if (result.code !== 0 && /requested format is not available/i.test(`${result.stdout}\n${result.stderr}`) && selector !== "bestaudio") {
    console.warn(`Format selector "${selector}" unavailable. Retrying with "bestaudio".`);
    return runResolve(target, "bestaudio", signal, fallback, skipCookies);
  }

  // -g can return several lines; the first valid http address is enough.
  const line = result.stdout
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("http"));
  const errorLines = result.stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("ERROR:"));
  const error = errorLines.length
    ? errorLines.join(" ").slice(0, 400)
    : result.stderr.trim().slice(-400);
  return { url: line ?? null, error, aborted: false };
}

/**
 * The next upload of the same song.
 */
async function runResolveAlternates(
  query: string,
  selector: string,
  signal: AbortSignal,
  skipCookies = false,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const cleaned = query.trim();
  if (cleaned.length < 2) return { url: null, error: "", aborted: false };

  const args = [
    "-m",
    "yt_dlp",
    "-g",
    "-f",
    selector,
    "--ignore-errors",
  ];
  if (!skipCookies) {
    pushCookies(args);
  }
  // "--" separator prevents query from being parsed as CLI options (BUG #102)
  args.push("--", `ytsearch5:${cleaned}`);

  const result = await runCommand(pythonBin(), args, ALTERNATE_TIMEOUT_MS, signal, "playback");
  if (result.aborted) return { url: null, error: "İstek iptal edildi.", aborted: true };
  if (result.timedOut) {
    return { url: null, error: "Ses adresi çözülürken zaman aşımı.", aborted: false };
  }

  // BUG #086: Anonymous fallback for alternates
  if (!skipCookies && result.code !== 0 && isCookieError(`${result.stdout}\n${result.stderr}`)) {
    return runResolveAlternates(query, selector, signal, true);
  }

  const line = result.stdout
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("http"));
  return { url: line ?? null, error: "", aborted: false };
}

/**
 * Resolves the address, falling back to the embedded player and then to the
 * next upload of the same song.
 */
async function resolveDirectUrl(
  target: string,
  selector: string,
  signal: AbortSignal,
  alternateQuery: string,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const first = await runResolve(target, selector, signal, false);
  if (first.url || first.aborted || signal.aborted || !isSignInRequired(first.error)) {
    return first;
  }
  // The bot check is answered by the embedded player.
  const second = await runResolve(target, selector, signal, true);
  if (second.url || second.aborted || signal.aborted) {
    return second.url ? second : first;
  }
  // The age gate is answered by nothing but a session, so the next road is
  // the next upload of the same song.
  const alternate = await runResolveAlternates(alternateQuery, selector, signal);
  if (alternate.url || alternate.aborted) return alternate.url ? alternate : first;
  return first;
}

async function getDirectUrl(
  cacheKey: string,
  target: string,
  selector: string,
  signal: AbortSignal,
  alternateQuery: string,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const now = Date.now();
  const cached = urlCache.get(cacheKey);
  // BUG #090: Re-resolve expired URLs
  if (cached && now < cached.expiresAt && !isStreamUrlExpired(cached.url)) {
    return { url: cached.url, error: "", aborted: false };
  }
  if (cached && isStreamUrlExpired(cached.url)) {
    forgetStreamUrl(cacheKey);
  }

  const resolved = await resolveDirectUrl(target, selector, signal, alternateQuery);
  if (resolved.url) {
    const expiry = parseStreamUrlExpiry(resolved.url);
    const resolvedAt = Date.now();
    const ttl = expiry
      ? Math.max(10_000, Math.min(resolvedAt + CACHE_TTL_MS, expiry - 30_000))
      : resolvedAt + CACHE_TTL_MS;
    rememberUrl(cacheKey, resolved.url, ttl);
  }
  return resolved;
}

/** Drops a resolved address from the cache; called when a stale address errors. */
export function forgetStreamUrl(cacheKey: string): void {
  const stale = urlCache.get(cacheKey)?.url;
  urlCache.delete(cacheKey);
  failCache.delete(cacheKey);
  if (!stale) return;
  for (const [key, entry] of urlCache) {
    if (entry.url === stale) urlCache.delete(key);
  }
}

/** The yt-dlp format expression a target resolves with. */
function selectorFor(spec: StreamTarget): string {
  if (spec.videoHeight) {
    return getYtDlpVideoStreamSelector(spec.videoHeight);
  }
  // BUG #103: Strengthen format selectors with Opus vs M4A quality preference and fallbacks
  return spec.format === "opus"
    ? "bestaudio[acodec=opus]/bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio"
    : "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[acodec=opus]/bestaudio";
}

/** Cache-key prefix that keeps audio and each video height apart. */
function keyPrefixFor(spec: StreamTarget): string {
  return spec.videoHeight ? `video${spec.videoHeight}` : spec.format;
}

/**
 * First attempt. A Spotify row knows its length, and the top search hit is
 * often the music video (long intro/outro) or a live cut.
 */
async function resolveFirst(
  spec: StreamTarget,
  signal: AbortSignal,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const alternateQuery =
    spec.query || [sanitizeSearchTitle(spec.title) || spec.title, spec.artist].filter(Boolean).join(" ");
  const selector = selectorFor(spec);
  if (spec.query && spec.expectedDuration > 0) {
    const matchedId = await resolveYoutubeVideoId(
      spec.title || spec.query,
      spec.title ? spec.artist : "",
      spec.expectedDuration,
      signal,
      "playback",
    );
    if (signal.aborted) return { url: null, error: "İstek iptal edildi.", aborted: true };
    if (matchedId) {
      const matched = await getDirectUrl(
        `${keyPrefixFor(spec)}:v:${matchedId}`,
        `https://www.youtube.com/watch?v=${matchedId}`,
        selector,
        signal,
        alternateQuery,
      );
      if (matched.url) {
        const expiry = parseStreamUrlExpiry(matched.url);
        const ttl = expiry
          ? Math.max(10_000, Math.min(Date.now() + CACHE_TTL_MS, expiry - 30_000))
          : Date.now() + CACHE_TTL_MS;
        rememberUrl(spec.cacheKey, matched.url, ttl);
      }
      if (matched.url || matched.aborted) return matched;
    }
  }
  return getDirectUrl(spec.cacheKey, spec.target, selector, signal, alternateQuery);
}

export interface ResolveOutcome {
  url: string | null;
  error: string;
  aborted: boolean;
  /** true when the result came from cache; yt-dlp never ran. */
  cached: boolean;
}

interface SharedResolution {
  promise: Promise<ResolveOutcome>;
  controller: AbortController;
  waiters: Map<symbol, { signal: AbortSignal; onAbort: () => void }>;
}

/**
 * Internal resolver without in-flight deduplication wrapper.
 */
async function doResolveStream(
  spec: StreamTarget,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  const first = await resolveFirst(spec, signal);
  if (first.aborted || signal.aborted) {
    return { url: null, error: first.error, aborted: true, cached: false };
  }

  let url = first.url;
  let error = first.error;

  if (!url && spec.query && spec.title) {
    const fallbackId = await resolveYoutubeVideoId(
      spec.title,
      spec.artist,
      spec.expectedDuration,
      signal,
      "playback",
    );
    if (signal.aborted) return { url: null, error, aborted: true, cached: false };
    if (fallbackId) {
      const fallback = await getDirectUrl(
        `${keyPrefixFor(spec)}:v:${fallbackId}`,
        `https://www.youtube.com/watch?v=${fallbackId}`,
        selectorFor(spec),
        signal,
        spec.title || spec.query,
      );
      if (fallback.aborted || signal.aborted) {
        return { url: null, error: fallback.error, aborted: true, cached: false };
      }
      if (fallback.url) {
        const expiry = parseStreamUrlExpiry(fallback.url);
        const ttl = expiry
          ? Math.max(10_000, Math.min(Date.now() + CACHE_TTL_MS, expiry - 30_000))
          : Date.now() + CACHE_TTL_MS;
        rememberUrl(spec.cacheKey, fallback.url, ttl);
      }
      url = fallback.url;
      error = fallback.error;
    }
  }

  const message = friendlyYoutubeError(error) ?? "Ses akışı çözülemedi.";
  if (!url && !signal.aborted) {
    rememberFailure(spec.cacheKey, message || "Ses akışı bulunamadı.");
  }
  return { url, error: message, aborted: false, cached: false };
}

/**
 * Resolves a target: cache first, then in-flight single-flight deduplication,
 * then yt-dlp with automatic format fallbacks and expiry management.
 */
export async function resolveStream(
  spec: StreamTarget,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  const now = Date.now();
  const cachedUrl = urlCache.get(spec.cacheKey);
  // BUG #090: Check expiration of cached stream URL
  if (cachedUrl && now < cachedUrl.expiresAt && !isStreamUrlExpired(cachedUrl.url)) {
    return { url: cachedUrl.url, error: "", aborted: false, cached: true };
  }
  if (cachedUrl && isStreamUrlExpired(cachedUrl.url)) {
    forgetStreamUrl(spec.cacheKey);
  }

  const cachedFail = failCache.get(spec.cacheKey);
  if (cachedFail && now < cachedFail.expiresAt) {
    return { url: null, error: cachedFail.error, aborted: false, cached: true };
  }

  if (signal.aborted) {
    return { url: null, error: "İstek iptal edildi.", aborted: true, cached: false };
  }

  // The shared run gets its own controller. Each caller registers a waiter;
  // one caller leaving keeps the process alive for the others, and the last
  // abort finally reaches yt-dlp through the shared controller.
  let entry = inFlightResolutions.get(spec.cacheKey);
  if (!entry) {
    const controller = new AbortController();
    const created: SharedResolution = {
      controller,
      waiters: new Map(),
      promise: Promise.resolve({ url: null, error: "", aborted: false, cached: false }),
    };
    created.promise = doResolveStream(spec, controller.signal).finally(() => {
      for (const waiter of created.waiters.values()) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      created.waiters.clear();
      if (inFlightResolutions.get(spec.cacheKey) === created) {
        inFlightResolutions.delete(spec.cacheKey);
      }
    });
    inFlightResolutions.set(spec.cacheKey, created);
    entry = created;
  }

  const shared = entry;
  return new Promise((resolve) => {
    let settled = false;
    const token = Symbol(spec.cacheKey);
    const cleanup = () => {
      shared.waiters.delete(token);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (result: ResolveOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (shared.waiters.size === 0) {
        shared.controller.abort();
        if (inFlightResolutions.get(spec.cacheKey) === shared) {
          inFlightResolutions.delete(spec.cacheKey);
        }
      }
      resolve({ url: null, error: "İstek iptal edildi.", aborted: true, cached: false });
    };
    shared.waiters.set(token, { signal, onAbort });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    void shared.promise.then(
      (res) => finish(res),
      (err) => finish({
        url: null,
        error: err instanceof Error ? err.message : String(err),
        aborted: false,
        cached: false,
      }),
    );
  });
}
