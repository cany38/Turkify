import fs from "fs";
import os from "os";
import path from "path";
import { getYtDlpSelector, parseAudioFormat } from "./audio-format";
import { resolveYoutubeVideoId, runCommand } from "./external-audio";
import { isSignInRequired, friendlyYoutubeError, pushCookies, pushFallbackClients } from "./yt-dlp-auth";
import type { AudioFormat } from "./audio-format";

/** Resolving the audio stream address: yt-dlp runs on its own endpoint, so `<audio>` only attaches a ready address. */

const CACHE_TTL_MS = 30 * 60 * 1000;
/** A failed resolve is remembered briefly: a second tap on a broken track should not wait from scratch. */
const NEGATIVE_TTL_MS = 10 * 1000;
const RESOLVE_TIMEOUT_MS = 25_000;
/**
 * The alternate-upload search opens up to five videos instead of one, so it
 * needs more room than a single resolve.
 */
const ALTERNATE_TIMEOUT_MS = 40_000;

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
};
const urlCache = (cacheGlobal.__turkifyStreamUrlCache ??= new Map<string, CacheEntry>());
const failCache = (cacheGlobal.__turkifyStreamFailCache ??= new Map<string, FailureEntry>());

export interface StreamTarget {
  cacheKey: string;
  target: string;
  format: AudioFormat;
  title: string;
  artist: string;
  expectedDuration: number;
  /** Fallback matching only makes sense for query-based (Spotify) requests. */
  query: string;
}

export type StreamTargetResult =
  | { ok: true; value: StreamTarget }
  | { ok: false; error: string; status: number };

/** Interprets request parameters; shared by the resolve and stream endpoints so the cache key always matches. */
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

  if (videoId) {
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
      return { ok: false, error: "Geçersiz video kimliği.", status: 400 };
    }
    return {
      ok: true,
      value: {
        cacheKey: `${format}:v:${videoId}`,
        target: `https://www.youtube.com/watch?v=${videoId}`,
        format,
        title,
        artist,
        expectedDuration,
        query: "",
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
        // The length is part of the key: it picks the video.
        cacheKey: `${format}:q:${query.toLowerCase()}${expectedDuration > 0 ? `:${expectedDuration}` : ""}`,
        target: `ytsearch1:${query}`,
        format,
        title,
        artist,
        expectedDuration,
        query,
      },
    };
  }

  return { ok: false, error: "Çalınacak kaynak belirtilmedi.", status: 400 };
}

/** One yt-dlp run; `fallback` asks through the embedded player instead. */
async function runResolve(
  target: string,
  format: AudioFormat,
  signal: AbortSignal,
  fallback: boolean,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const args = ["-m", "yt_dlp", "-g", "-f", getYtDlpSelector(format)];
  pushCookies(args);
  if (fallback) pushFallbackClients(args);

  // Same JS runtime resolution as the download endpoint; some formats drop without it.
  try {
    const denoPath = path.join(os.homedir(), ".spotdl", "deno.exe");
    // Deno only on the fallback: with a JS runtime attached the default
    // client returns addresses that answer 403 (measured 2026-11-08), while
    // the embedded player cannot solve YouTube's challenge without one.
    if (fallback && fs.existsSync(denoPath)) args.push("--js-runtimes", `deno:${denoPath}`);
  } catch {
      // ignore
  }
  args.push(target);

  const result = await runCommand(
    "python",
    args,
    RESOLVE_TIMEOUT_MS,
    signal,
    "playback",
  );
  if (result.aborted) return { url: null, error: "İstek iptal edildi.", aborted: true };
  if (result.timedOut) {
    return { url: null, error: "Ses adresi çözülürken zaman aşımı.", aborted: false };
  }
  // -g can return several lines; the first valid http address is enough.
  const line = result.stdout
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("http"));
  // Warnings come first and the ERROR line that explains the failure comes
  // last, so a plain head slice showed only warnings.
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
 *
 * Some uploads are age-gated and some are not, and the gate cannot be
 * answered without a session. The same song usually exists several times, so
 * the next road is the next upload: ask for five results, let yt-dlp skip the
 * ones it cannot open (`--ignore-errors`), and take the first address back.
 * Measured 2026-11-08: the age-gated first hit of "aphex twin windowlicker"
 * is skipped and the second upload streams.
 */
async function runResolveAlternates(
  query: string,
  format: AudioFormat,
  signal: AbortSignal,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const cleaned = query.trim();
  if (cleaned.length < 2) return { url: null, error: "", aborted: false };

  const args = [
    "-m",
    "yt_dlp",
    "-g",
    "-f",
    getYtDlpSelector(format),
    // One locked upload must not stop the search at the first entry.
    "--ignore-errors",
  ];
  pushCookies(args);
  args.push(`ytsearch5:${cleaned}`);

  const result = await runCommand("python", args, ALTERNATE_TIMEOUT_MS, signal, "playback");
  if (result.aborted) return { url: null, error: "İstek iptal edildi.", aborted: true };
  if (result.timedOut) {
    return { url: null, error: "Ses adresi çözülürken zaman aşımı.", aborted: false };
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
 *
 * YouTube answers a growing share of videos with "Please sign in" while the
 * very same video plays through its embedded player. The second run is only
 * paid for when the first came back with that wall, so ordinary videos keep
 * the cheaper default client - and the videos that need the fallback still
 * get the native Opus stream instead of an error.
 */
async function resolveDirectUrl(
  target: string,
  format: AudioFormat,
  signal: AbortSignal,
  alternateQuery: string,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const first = await runResolve(target, format, signal, false);
  if (first.url || first.aborted || signal.aborted || !isSignInRequired(first.error)) {
    return first;
  }
  // The bot check is answered by the embedded player.
  const second = await runResolve(target, format, signal, true);
  if (second.url || second.aborted || signal.aborted) {
    return second.url ? second : first;
  }
  // The age gate is answered by nothing but a session, so the next road is
  // the next upload of the same song.
  const alternate = await runResolveAlternates(alternateQuery, format, signal);
  if (alternate.url || alternate.aborted) return alternate.url ? alternate : first;
  // The first error is the more informative one when every run failed.
  return first;
}

async function getDirectUrl(
  cacheKey: string,
  target: string,
  format: AudioFormat,
  signal: AbortSignal,
  alternateQuery: string,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const now = Date.now();
  const cached = urlCache.get(cacheKey);
  if (cached && now < cached.expiresAt) return { url: cached.url, error: "", aborted: false };

  const resolved = await resolveDirectUrl(target, format, signal, alternateQuery);
  if (resolved.url) {
    urlCache.set(cacheKey, { url: resolved.url, expiresAt: now + CACHE_TTL_MS });
  }
  return resolved;
}

/** Drops a resolved address from the cache; called when a stale address errors. */
export function forgetStreamUrl(cacheKey: string): void {
  const stale = urlCache.get(cacheKey)?.url;
  urlCache.delete(cacheKey);
  // A fresh resolve means fresh: a remembered failure would answer it with
  // the old error for up to a minute without trying again.
  failCache.delete(cacheKey);
  if (!stale) return;
  // A Spotify row shares its address with the matched video's own key. Left
  // behind, that copy made the retry resolve straight back to the dead address.
  for (const [key, entry] of urlCache) {
    if (entry.url === stale) urlCache.delete(key);
  }
}

/** First attempt: with a known length, the candidate whose duration matches is picked and streamed. */
async function resolveFirst(
  spec: StreamTarget,
  signal: AbortSignal,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  // What to search with when the video itself is walled: the query when there
  // is one, otherwise the title and artist the row carries.
  const alternateQuery =
    spec.query || [spec.title, spec.artist].filter(Boolean).join(" ");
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
        `${spec.format}:v:${matchedId}`,
        `https://www.youtube.com/watch?v=${matchedId}`,
        spec.format,
        signal,
        alternateQuery,
      );
      if (matched.url) {
        urlCache.set(spec.cacheKey, { url: matched.url, expiresAt: Date.now() + CACHE_TTL_MS });
      }
      if (matched.url || matched.aborted) return matched;
    }
  }
  return getDirectUrl(spec.cacheKey, spec.target, spec.format, signal, alternateQuery);
}

export interface ResolveOutcome {
  url: string | null;
  error: string;
  aborted: boolean;
  /** true when the result came from cache; yt-dlp never ran. */
  cached: boolean;
}

/** Resolves a target: cache first, then yt-dlp, then a title-based fallback. */
export async function resolveStream(
  spec: StreamTarget,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  const now = Date.now();
  const cachedUrl = urlCache.get(spec.cacheKey);
  if (cachedUrl && now < cachedUrl.expiresAt) {
    return { url: cachedUrl.url, error: "", aborted: false, cached: true };
  }
  const cachedFail = failCache.get(spec.cacheKey);
  if (cachedFail && now < cachedFail.expiresAt) {
    return { url: null, error: cachedFail.error, aborted: false, cached: true };
  }

  const first = await resolveFirst(spec, signal);
  if (first.aborted || signal.aborted) {
    return { url: null, error: first.error, aborted: true, cached: false };
  }

  let url = first.url;
  let error = first.error;

  if (!url && spec.query && spec.title) {
    // A zero-result full query falls back to the title to find a video.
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
        `${spec.format}:v:${fallbackId}`,
        `https://www.youtube.com/watch?v=${fallbackId}`,
        spec.format,
        signal,
        spec.title || spec.query,
      );
      if (fallback.aborted || signal.aborted) {
        return { url: null, error: fallback.error, aborted: true, cached: false };
      }
      if (fallback.url) {
        // Also write the fallback address under the real key.
        urlCache.set(spec.cacheKey, {
          url: fallback.url,
          expiresAt: Date.now() + CACHE_TTL_MS,
        });
      }
      url = fallback.url;
      error = fallback.error;
    }
  }

  // The raw yt-dlp text stays inside the resolve chain (the fallback steps
  // read it); what leaves the module is the app's own wording.
  const message = friendlyYoutubeError(error) ?? error;
  if (!url && !signal.aborted) {
    failCache.set(spec.cacheKey, {
      error: message || "Ses akışı bulunamadı.",
      expiresAt: Date.now() + NEGATIVE_TTL_MS,
    });
  }
  return { url, error: message, aborted: false, cached: false };
}
