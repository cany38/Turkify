import fs from "fs";
import os from "os";
import path from "path";
import { getYtDlpSelector, parseAudioFormat } from "./audio-format";
import { resolveYoutubeVideoId, runCommand } from "./external-audio";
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
 * should not wait 25 seconds from scratch. Not permanent, because the
 * failure may be transient (network drop, momentary YouTube trouble).
 */
const NEGATIVE_TTL_MS = 60 * 1000;
const RESOLVE_TIMEOUT_MS = 25_000;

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
        // The length is part of the key: it picks the video, so an older
        // match made without it never answers a request that has it.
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

async function resolveDirectUrl(
  target: string,
  format: AudioFormat,
  signal: AbortSignal,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const args = ["-m", "yt_dlp", "-g", "-f", getYtDlpSelector(format)];

  // Same JS runtime resolution as the download endpoint; some formats drop without it.
  try {
    const denoPath = path.join(process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl"), "deno");
    if (fs.existsSync(denoPath)) args.push("--js-runtimes", `deno:${denoPath}`);
  } catch {
    // yok say
  }
  args.push(target);

  const result = await runCommand(
    process.env.TURKIFY_PYTHON || "python3",
    args,
    RESOLVE_TIMEOUT_MS,
    signal,
    "playback",
  );
  if (result.aborted) return { url: null, error: "İstek iptal edildi.", aborted: true };
  if (result.timedOut) {
    return { url: null, error: "Ses adresi çözülürken zaman aşımı.", aborted: false };
  }
  // -g birden fazla satir dondurebilir; ilk gecerli http adresi bize yeter.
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

async function getDirectUrl(
  cacheKey: string,
  target: string,
  format: AudioFormat,
  signal: AbortSignal,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
  const now = Date.now();
  const cached = urlCache.get(cacheKey);
  if (cached && now < cached.expiresAt) return { url: cached.url, error: "", aborted: false };

  const resolved = await resolveDirectUrl(target, format, signal);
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

/**
 * First attempt. A Spotify row knows its length, and the top search hit is
 * often the music video (long intro/outro) or a live cut. With a length, the
 * candidate whose duration matches is picked and that exact video streams;
 * its address is also stored under the row's key. Unknown length, or no
 * usable match, keeps the plain first-hit search.
 */
async function resolveFirst(
  spec: StreamTarget,
  signal: AbortSignal,
): Promise<{ url: string | null; error: string; aborted: boolean }> {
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
      );
      if (matched.url) {
        urlCache.set(spec.cacheKey, { url: matched.url, expiresAt: Date.now() + CACHE_TTL_MS });
      }
      if (matched.url || matched.aborted) return matched;
    }
  }
  return getDirectUrl(spec.cacheKey, spec.target, spec.format, signal);
}

export interface ResolveOutcome {
  url: string | null;
  error: string;
  aborted: boolean;
  /** true when the result came from cache; yt-dlp never ran. */
  cached: boolean;
}

/**
 * Resolves a target: cache first, then yt-dlp, then a title-based fallback
 * match when needed.
 */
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
    // A zero-result full query (long-tail/parenthesized titles) falls back
    // to the title to find a video, and the stream resolves from there.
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
      );
      if (fallback.aborted || signal.aborted) {
        return { url: null, error: fallback.error, aborted: true, cached: false };
      }
      if (fallback.url) {
        // Also write the fallback address under the real key: when the
        // stream endpoint repeats the same request, yt-dlp stays idle.
        urlCache.set(spec.cacheKey, {
          url: fallback.url,
          expiresAt: Date.now() + CACHE_TTL_MS,
        });
      }
      url = fallback.url;
      error = fallback.error;
    }
  }

  if (!url && !signal.aborted) {
    failCache.set(spec.cacheKey, {
      error: error || "Ses akışı bulunamadı.",
      expiresAt: Date.now() + NEGATIVE_TTL_MS,
    });
  }
  return { url, error, aborted: false, cached: false };
}
