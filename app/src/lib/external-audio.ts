import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { registerChild, killChildTree, type ChildPurpose } from "./child-processes";

import {
  audioFormatExtension,
  getSpotDlFormat,
  getYtDlpSelector,
  type AudioFormat,
} from "./audio-format";
import { isYoutubeEnforcementSignal, YoutubeEnforcementError } from "./server-download-queue";
import { noteYoutubeFailure } from "./youtube-cooldown";
import { pythonBin } from "./python-bin";
import { isSignInRequired, isAgeRestricted, alternateSearchArgs, firstVideoId, pushCookies, pushFallbackClients } from "./yt-dlp-auth";
import { getAudioDurationFallback } from "./track-meta";

import { sniffContainerCodec } from "./container-codec";

const AUDIO_EXTENSIONS = [".m4a", ".opus", ".webm", ".ogg", ".oga", ".aac", ".mp3", ".flac"];
const SPOTIFY_RESOLUTION_TTL_MS = 10 * 60 * 1000;

/** Parses the expiration timestamp (in milliseconds) from a signed media URL's `expire` parameter. */
export function parseStreamUrlExpiry(streamUrl: string): number | null {
  try {
    const parsed = new URL(streamUrl);
    const expireParam = parsed.searchParams.get("expire");
    if (expireParam) {
      const expireSec = Number.parseInt(expireParam, 10);
      if (Number.isFinite(expireSec) && expireSec > 0) {
        return expireSec * 1000;
      }
    }
  } catch {
    const match = streamUrl.match(/[?&]expire=(\d+)/);
    if (match?.[1]) {
      const sec = Number.parseInt(match[1], 10);
      if (Number.isFinite(sec) && sec > 0) return sec * 1000;
    }
  }
  return null;
}

/** Checks whether a signed media URL has expired or is about to expire within marginMs. */
export function isStreamUrlExpired(streamUrl: string, marginMs = 30_000): boolean {
  const expiry = parseStreamUrlExpiry(streamUrl);
  if (!expiry) return false;
  return Date.now() >= expiry - marginMs;
}

const spotifyResolutionGlobal = globalThis as typeof globalThis & {
  __turkifySpotifyResolutionCache?: Map<string, { url: string; expiresAt: number }>;
};
const spotifyResolutionCache =
  spotifyResolutionGlobal.__turkifySpotifyResolutionCache ??=
    new Map<string, { url: string; expiresAt: number }>();

export function runCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  /** Registry purpose: lets the caller bulk-cancel its own work. */
  purpose: ChildPurpose = "download",
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}> {
  if (signal?.aborted) {
    return Promise.resolve({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
    });
  }
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, detached: process.platform !== "win32" });
    const unregister = registerChild(child, purpose);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let abortFallback: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      unregister();
      clearTimeout(timer);
      if (abortFallback) clearTimeout(abortFallback);
      signal?.removeEventListener("abort", handleAbort);
      resolve({ code, stdout, stderr, timedOut, aborted });
    };
    const handleAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      // The whole tree, not just the shim: a helper spawned through a
      // wrapper survives the wrapper. A failure is not fatal here, the short
      // fallback promise below completes the request either way.
      killChildTree(child);
      abortFallback = setTimeout(() => finish(null), 750);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
    }, timeoutMs);
    signal?.addEventListener("abort", handleAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      stderr += String(error);
      finish(1);
    });
    child.on("close", (code) => {
      // Every yt-dlp run passes here - badges, playback, search, migration -
      // so a bot check seen by any of them switches the badges off.
      if (code !== 0) noteYoutubeFailure(`${stdout}\n${stderr}`);
      finish(code);
    });
  });
}

async function findAudio(dir: string): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const extension of AUDIO_EXTENSIONS) {
    const file = entries.find(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith(extension),
    );
    if (file) return path.join(dir, file.name);
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const nested = await findAudio(path.join(dir, entry.name));
    if (nested) return nested;
  }
  return null;
}

function sourceUrl(origin: "spotify" | "youtube", externalId: string): string {
  if (origin === "youtube") {
    const videoId = externalId.replace(/^youtube-/, "");
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) throw new Error("invalid youtube id");
    return `https://www.youtube.com/watch?v=${videoId}`;
  }
  const spotifyId = externalId.replace(/^spotify-/, "");
  if (!/^[A-Za-z0-9]{10,30}$/.test(spotifyId)) throw new Error("invalid spotify id");
  return `https://open.spotify.com/track/${spotifyId}`;
}

/** Takes the last YouTube address from `spotdl url` output. */
export function extractMediaUrl(output: string): string | null {
  const urls = output.match(/https?:\/\/\S+/g) ?? [];
  const media = urls
    .map((url) => url.replace(/["'.,;)]+$/, ""))
    .filter((url) =>
      /^(https?:\/\/)?(www\.|music\.)?(youtube\.com\/watch|youtu\.be\/)/.test(url),
    );
  return media.length > 0 ? (media[media.length - 1] ?? null) : null;
}

/**
 * Resolves a Spotify metadata record to the same YouTube media address both
 * the format probe and the download use. The short cache keeps both requests
 * on one match; expired signed addresses are never kept long.
 */
export async function resolveSpotifyMediaUrl(
  spotifyUrl: string,
  title: string,
  artist: string,
  expectedDuration?: number,
  /** Cancels the spotDL match (and the search fallback) with the download. */
  signal?: AbortSignal,
): Promise<string | null> {
  let parsed: URL;
  try {
    parsed = new URL(spotifyUrl);
  } catch {
    return null;
  }
  const trackMatch = /(?:^|\/)(?:intl-[a-z-]+\/)?track\/([A-Za-z0-9]{10,30})(?:\/|$)/.exec(parsed.pathname);
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "open.spotify.com" ||
    !trackMatch?.[1]
  ) {
    return null;
  }

  const trackId = trackMatch[1];
  const canonicalUrl = `https://open.spotify.com/track/${trackId}`;
  // Spotify ids are base62 and case-sensitive: lower-casing the key made two
  // different tracks share one resolved media URL.
  const cacheKey = `/track/${trackId}`;
  const cached = spotifyResolutionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && !isStreamUrlExpired(cached.url)) return cached.url;
  if (cached && isStreamUrlExpired(cached.url)) spotifyResolutionCache.delete(cacheKey);

  const result = await runCommand(
    pythonBin(),
    ["-m", "spotdl", "url", canonicalUrl],
    45_000,
    signal,
  );
  let mediaUrl = result.timedOut || result.code !== 0
    ? null
    : extractMediaUrl(`${result.stdout}\n${result.stderr}`);
  if (!mediaUrl) {
    const videoId = await resolveYoutubeVideoId(title, artist, expectedDuration, signal);
    if (videoId) mediaUrl = `https://www.youtube.com/watch?v=${videoId}`;
  }
  if (mediaUrl) {
    const expiry = parseStreamUrlExpiry(mediaUrl);
    const ttl = expiry
      ? Math.max(10_000, Math.min(Date.now() + SPOTIFY_RESOLUTION_TTL_MS, expiry - 30_000))
      : Date.now() + SPOTIFY_RESOLUTION_TTL_MS;
    spotifyResolutionCache.set(cacheKey, {
      url: mediaUrl,
      expiresAt: ttl,
    });
  }
  return mediaUrl;
}

export function providerDownloadFailure(output: string): Error {
  return isYoutubeEnforcementSignal(output)
    ? new YoutubeEnforcementError()
    : new Error("provider download failed");
}

export async function downloadTrackedAudio(input: {
  origin: "spotify" | "youtube";
  externalId: string;
  title: string;
  format: AudioFormat;
  outputDir: string;
}): Promise<string> {
  await fs.mkdir(input.outputDir, { recursive: true });
  const url = sourceUrl(input.origin, input.externalId);
  let result: Awaited<ReturnType<typeof runCommand>>;

  if (input.origin === "youtube") {
    const args = [
      "-m",
      "yt_dlp",
      "-f",
      getYtDlpSelector(input.format),
      "--no-playlist",
      "-o",
      path.join(input.outputDir, "replacement.%(ext)s"),
    ];
    pushCookies(args);
    const toolsDir = path.join(os.homedir(), ".spotdl");
    const ffmpegPath = path.join(toolsDir, "ffmpeg.exe");
    const denoPath = path.join(toolsDir, "deno.exe");
    if (fsSync.existsSync(ffmpegPath)) args.push("--ffmpeg-location", toolsDir);
    args.push("--", url);
    result = await runCommand(pythonBin(), args, 120_000);
    // The same sign-in wall playback meets: the embedded player answers it,
    // and a replacement download is far too expensive to give up on first try.
    if (
      (result.timedOut || result.code !== 0) &&
      isSignInRequired(`${result.stdout}\n${result.stderr}`)
    ) {
      const retryArgs = args.slice(0, -2);
      pushFallbackClients(retryArgs);
      // Deno only here: a JS runtime makes the default client hand back
      // addresses that answer 403 (measured 2026-11-08), and the embedded
      // player cannot solve YouTube's challenge without one.
      if (fsSync.existsSync(denoPath)) retryArgs.push("--js-runtimes", `deno:${denoPath}`);
      retryArgs.push("--", url);
      result = await runCommand(pythonBin(), retryArgs, 120_000);
    }
    // The age gate is answered by nothing but a session, so the next road is
    // the next upload of the same song.
    if (
      (result.timedOut || result.code !== 0) &&
      isAgeRestricted(`${result.stdout}\n${result.stderr}`)
    ) {
      const alternateArgs = alternateSearchArgs(input.title);
      if (alternateArgs) {
        const probe = await runCommand(
          pythonBin(),
          ["-m", "yt_dlp", "-f", getYtDlpSelector(input.format), ...alternateArgs],
          60_000,
        );
        const alternateId = firstVideoId(probe.stdout);
        if (alternateId) {
          result = await runCommand(
            pythonBin(),
            [...args.slice(0, -2), "--", `https://www.youtube.com/watch?v=${alternateId}`],
            120_000,
          );
        }
      }
    }
  } else {
    const output = path.join(input.outputDir, `replacement${audioFormatExtension(input.format)}`);
    result = await runCommand(
      pythonBin(),
      [
        "-m",
        "spotdl",
        "--output",
        output,
        "--format",
        getSpotDlFormat(input.format),
        "--bitrate",
        "disable",
        "download",
        "--",
        url,
      ],
      120_000,
    );
  }

  if (result.timedOut || result.code !== 0) {
    throw providerDownloadFailure(`${result.stdout}\n${result.stderr}`);
  }
  const audioPath = await findAudio(input.outputDir);
  if (!audioPath) throw new Error("provider returned no audio");
  return audioPath;
}

/**
 * Embeds the cover into an M4A file as a single-frame `attached_pic` stream.
 * The audio stream is `copy`ied; no second lossy encode runs. The source
 * file is never modified, the caller owns only the successful output.
 */
export async function embedCoverInM4a(
  audioPath: string,
  coverPath: string,
): Promise<string> {
  if (path.extname(audioPath).toLowerCase() !== ".m4a") {
    throw new Error("cover embedding requires M4A");
  }
  if (!new Set([".jpg", ".jpeg", ".png", ".webp"]).has(path.extname(coverPath).toLowerCase())) {
    throw new Error("unsupported cover image");
  }

  const bundled = path.join(os.homedir(), ".spotdl", "ffmpeg.exe");
  const command = fsSync.existsSync(bundled) ? bundled : "ffmpeg";
  const output = path.join(
    path.dirname(audioPath),
    `${path.basename(audioPath, ".m4a")}.cover-${randomUUID()}.m4a`,
  );
  try {
    const result = await runCommand(
      command,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        audioPath,
        "-i",
        coverPath,
        "-map",
        "0:a:0",
        "-map",
        "1:v:0",
        "-c:a",
        "copy",
        "-c:v",
        "mjpeg",
        "-disposition:v:0",
        "attached_pic",
        "-metadata:s:v:0",
        "title=Cover",
        "-metadata:s:v:0",
        "comment=Cover (front)",
        "-movflags",
        "+faststart",
        output,
      ],
      30_000,
    );
    if (result.timedOut || result.code !== 0) throw new Error("cover mux failed");
    const stat = await fs.stat(output);
    if (!stat.isFile() || stat.size < 1_024) throw new Error("cover mux output invalid");
    return output;
  } catch {
    await fs.unlink(output).catch(() => undefined);
    throw new Error("cover mux failed");
  }
}

const EXTENSION_DEFAULT_CODEC: Record<string, string> = {
  ".m4a": "aac",
  ".aac": "aac",
  ".mp3": "mp3",
  ".flac": "flac",
  ".wav": "pcm_s16le",
  ".opus": "opus",
};

export async function inspectAudioFile(
  filePath: string,
): Promise<{ codec: string; ext: string; duration?: number }> {
  const ext = path.extname(filePath).toLowerCase();
  const bundled = path.join(os.homedir(), ".spotdl", "ffmpeg.exe");
  const command = fsSync.existsSync(bundled) ? bundled : "ffmpeg";
  const nullTarget = process.platform === "win32" ? "NUL" : "/dev/null";

  let ffmpegCodec: string | undefined;
  let ffmpegDuration: number | undefined;

  try {
    const result = await runCommand(
      command,
      ["-hide_banner", "-i", filePath, "-map", "0:a:0", "-t", "0.1", "-f", "null", nullTarget],
      20_000,
    );
    if (!result.timedOut && result.code === 0) {
      ffmpegCodec = /Audio:\s*([^,\s]+)/i.exec(result.stderr)?.[1]?.toLowerCase();
      const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(result.stderr);
      if (match) {
        ffmpegDuration = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      }
    }
  } catch {
    // ffmpeg failed or not found, fall back to native header inspection
  }

  // Duration fallback if ffmpeg failed or duration was not found/zero
  let duration = ffmpegDuration && ffmpegDuration > 0 ? ffmpegDuration : undefined;
  if (!duration) {
    try {
      duration = await getAudioDurationFallback(filePath);
    } catch {
      // ignore
    }
  }

  const codec = ffmpegCodec || (await sniffContainerCodec(filePath));
  if (!codec) {
    throw new Error("audio validation failed: codec unavailable");
  }

  return { codec, ext, ...(duration && duration > 0 ? { duration } : {}) };
}

/** First valid video id in yt-dlp `--print id` output. */
export function extractFirstVideoId(output: string): string | null {
  for (const line of output.split("\n")) {
    const candidate = line.trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves a video id via YouTube search: "title artist" first, bare
 * "title" when that comes back empty. Long-tail queries (parens, exclusion
 * marks, many terms) sometimes return zero; the title alone usually matches.
 */
export interface YoutubeCandidate {
  id: string;
  /** Seconds; null when yt-dlp returned "NA". */
  duration: number | null;
  title?: string;
  channel?: string;
}

/** Base allowed drift (seconds) for short candidates. */
export const DURATION_TOLERANCE_SECONDS = 3;

/**
 * Calculates adaptive, flexible duration tolerance based on expected song duration.
 *
 * Rather than a rigid static threshold (e.g. 3s), music videos, official uploads,
 * and track remasters frequently differ by a few seconds of silence, intro logos,
 * or outro credits. This algorithm scales tolerance proportionally:
 * - Short tracks (< 90s): minimum 4 seconds tolerance.
 * - Standard tracks (90s - 300s): ~4% duration tolerance (4s - 12s).
 * - Extended tracks / podcasts (> 300s): capped up to 18 seconds.
 */
export function getFlexibleDurationTolerance(expectedSeconds: number): number {
  if (!Number.isFinite(expectedSeconds) || expectedSeconds <= 0) {
    return DURATION_TOLERANCE_SECONDS;
  }
  const proportional = Math.round(expectedSeconds * 0.04);
  return Math.max(4, Math.min(18, proportional));
}

/** Turns `id|duration|title|channel` lines into candidates; broken lines are skipped. */
export function parseYoutubeCandidates(output: string): YoutubeCandidate[] {
  const candidates: YoutubeCandidate[] = [];
  for (const line of output.split("\n")) {
    const parts = line.trim().split("|");
    const id = (parts[0] ?? "").trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) continue;
    const seconds = Number.parseFloat((parts[1] ?? "").trim());
    const title = parts[2]?.trim() || undefined;
    const channel = parts[3]?.trim() || undefined;
    candidates.push({
      id,
      duration: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null,
      ...(title ? { title } : {}),
      ...(channel ? { channel } : {}),
    });
  }
  return candidates;
}

const UNWANTED_MATCH_RE = /\b(karaoke|cover|instrumental|enstr[uü]mantal|backing\s+track|playback|tribute|tutorial)\b/i;

function isUnwantedCandidate(candidate: YoutubeCandidate, targetQuery?: string): boolean {
  const text = `${candidate.title ?? ""} ${candidate.channel ?? ""}`.trim();
  if (!text) return false;
  const match = text.match(UNWANTED_MATCH_RE);
  if (!match) return false;
  const targetLower = (targetQuery ?? "").toLowerCase();
  for (const matchedWord of match) {
    if (!targetLower.includes(matchedWord.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Picks the right version among candidates using an adaptive duration tolerance algorithm.
 *
 * One song has many YouTube uploads: remixes, live recordings, extended
 * edits, karaoke, instrumental or cover tracks. Titles and channels are
 * checked to avoid karaoke/cover/instrumental mismatches, and Spotify's
 * expected duration is matched within an adaptive, flexible tolerance window.
 */
export function pickBestCandidate(
  candidates: YoutubeCandidate[],
  expectedDuration?: number,
  targetQuery?: string,
): YoutubeCandidate | null {
  if (candidates.length === 0) return null;

  // Filter out candidates with unwanted terms (karaoke, cover, instrumental) in title or channel
  const clean = candidates.filter((c) => !isUnwantedCandidate(c, targetQuery));
  const pool = clean.length > 0 ? clean : candidates;

  const first = pool[0] ?? candidates[0] ?? null;
  if (!expectedDuration || expectedDuration <= 0) return first;

  const timed = pool.filter((c) => c.duration !== null);
  if (timed.length === 0) return first;

  const tolerance = getFlexibleDurationTolerance(expectedDuration);

  // Collect all candidates falling within flexible duration tolerance
  const withinTolerance = timed.filter(
    (c) => Math.abs((c.duration as number) - expectedDuration) <= tolerance,
  );

  if (withinTolerance.length > 0) {
    // Select candidate with minimum drift from expected duration.
    // In case of equal duration drift, prefer official / audio tracks over video clips.
    let best = withinTolerance[0];
    let minDiff = Math.abs((best.duration as number) - expectedDuration);

    for (let i = 1; i < withinTolerance.length; i++) {
      const c = withinTolerance[i];
      const diff = Math.abs((c.duration as number) - expectedDuration);
      if (diff < minDiff) {
        best = c;
        minDiff = diff;
      } else if (diff === minDiff) {
        const cText = `${c.title ?? ""} ${c.channel ?? ""}`.toLowerCase();
        const bestText = `${best.title ?? ""} ${best.channel ?? ""}`.toLowerCase();
        const cIsAudio = cText.includes("audio") || cText.includes("official");
        const bestIsAudio = bestText.includes("audio") || bestText.includes("official");
        if (cIsAudio && !bestIsAudio) {
          best = c;
        }
      }
    }
    return best;
  }

  // Nothing within flexible tolerance: take the closest from the pool.
  let closest = timed[0] as YoutubeCandidate;
  for (const candidate of timed) {
    const diff = Math.abs((candidate.duration as number) - expectedDuration);
    const bestDiff = Math.abs((closest.duration as number) - expectedDuration);
    if (diff < bestDiff) closest = candidate;
  }
  console.warn(
    `YouTube match missed the duration: expected ${expectedDuration}s (tolerance ±${tolerance}s), picked ${closest.duration}s (${closest.id}).`,
  );
  return closest;
}

/**
 * Cleans noise and metadata decorations from song titles before generating YouTube search queries.
 * Strips "Remastered", "Live at...", "feat.", "ft.", bracketed album/version info, etc.,
 * and sanitizes colons (':') that disrupt yt-dlp `ytsearch` syntax.
 */
export function sanitizeSearchTitle(title: string): string {
  if (!title) return "";
  let clean = title.trim();

  // 1. Remove bracketed or parenthesized segments that contain metadata noise:
  // e.g. (Remastered 2011), (Live at Wembley), (feat. DaBaby), [Deluxe Edition], (Official Audio), (2009 Remaster)
  clean = clean.replace(
    /\s*[([][^)\]]*(?:feat\.?|ft\.?|featuring|remaster(?:ed)?|live(?:\s+(?:at|from|in))?|deluxe|edition|anniversary|version|bonus|official|acoustic|session|mono|stereo)[^)\]]*[)\]]/gi,
    " ",
  );

  // 2. Remove "feat. Y" / "ft. Y" / "featuring Y" outside brackets
  clean = clean.replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, "");

  // 3. Remove trailing " - Remastered...", " - Live at...", " - Acoustic...", " - Single Version", etc.
  clean = clean.replace(
    /\s*[-–\u2014|]\s*(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|live(?:\s+(?:at|from|in)\b[^-–\u2014|]*)?|deluxe(?:\s+edition)?|anniversary(?:\s+edition)?|expanded(?:\s+edition)?|single\s+version|album\s+version|acoustic(?:\s+version)?|radio\s+edit|original\s+mix|instrumental|karaoke|official\s+video|official\s+audio)\s*$/i,
    "",
  );

  // 4. Remove colon (':') because yt-dlp uses ':' as a delimiter in `ytsearch5:${query}`
  clean = clean.replace(/:/g, " ");

  // 5. Collapse extra whitespace
  clean = clean.replace(/\s+/g, " ").trim();

  // If sanitization stripped everything (e.g. title was literally "Remastered"), fall back to original
  return clean || title.trim();
}

export async function resolveYoutubeVideoId(
  title: string,
  artist: string,
  expectedDuration?: number,
  signal?: AbortSignal,
  purpose: ChildPurpose = "download",
): Promise<string | null> {
  const cleanTitle = sanitizeSearchTitle(title);
  const cleanArtist = artist.replace(/:/g, " ").trim();
  const rawTitle = title.replace(/:/g, " ").trim();

  const queries = [
    `${cleanTitle} ${cleanArtist}`.trim(),
    cleanTitle.trim(),
    `${rawTitle} ${cleanArtist}`.trim(),
    rawTitle.trim(),
  ].filter((q, i, all) => q.length >= 2 && all.indexOf(q) === i);
  // Duration unknown: one result is enough. Known: pull a few candidates
  // to choose from.
  const useDuration = typeof expectedDuration === "number" && expectedDuration > 0;
  for (const query of queries) {
    // --flat-playlist reads the result list without opening every video:
    // five candidates in ~1.5 s instead of ~8 s, durations included.
    const args = ["-m", "yt_dlp", "--no-playlist", "--flat-playlist", "--no-warnings", "--print"];
    args.push(useDuration ? "%(id)s|%(duration)s|%(title)s|%(uploader)s" : "id");
    pushCookies(args);
    const denoPath = path.join(os.homedir(), ".spotdl", "deno.exe");
    if (fsSync.existsSync(denoPath)) args.push("--js-runtimes", `deno:${denoPath}`);
    args.push("--", `${useDuration ? "ytsearch5" : "ytsearch1"}:${query}`);
    const result = await runCommand(
      pythonBin(),
      args,
      useDuration ? 40_000 : 25_000,
      signal,
      purpose,
    );
    if (result.aborted) return null;
    if (result.timedOut || result.code !== 0) continue;
    if (!useDuration) {
      const id = extractFirstVideoId(result.stdout);
      if (id) return id;
      continue;
    }
    const best = pickBestCandidate(parseYoutubeCandidates(result.stdout), expectedDuration, query);
    if (best) return best.id;
  }
  return null;
}
