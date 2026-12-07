import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { registerChild, killChildTree, type ChildPurpose } from "./child-processes";
import { pythonBin } from "./python-bin";
import { pushJsRuntimeArgs } from "./js-runtime";

import {
  audioFormatExtension,
  getSpotDlFormat,
  getYtDlpSelector,
  type AudioFormat,
} from "./audio-format";
import { isYoutubeEnforcementSignal, YoutubeEnforcementError } from "./server-download-queue";
import { noteYoutubeFailure } from "./youtube-cooldown";
import { isSignInRequired, isAgeRestricted, alternateSearchArgs, firstVideoId, pushCookies, pushFallbackClients } from "./yt-dlp-auth";

import { sniffContainerCodec } from "./container-codec";

const AUDIO_EXTENSIONS = [".m4a", ".opus", ".webm", ".ogg", ".oga", ".aac", ".mp3", ".flac"];
const SPOTIFY_RESOLUTION_TTL_MS = 10 * 60 * 1000;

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
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "open.spotify.com" ||
    !/^\/track\/[A-Za-z0-9]{10,30}\/?$/.test(parsed.pathname)
  ) {
    return null;
  }

  // Spotify track ids are base62 and case-sensitive: lower-casing the cache
  // key made two different tracks share one resolved media URL.
  const cacheKey = parsed.pathname;
  const cached = spotifyResolutionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.url;

  const result = await runCommand(
    pythonBin(),
    ["-m", "spotdl", "url", parsed.toString()],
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
    spotifyResolutionCache.set(cacheKey, {
      url: mediaUrl,
      expiresAt: Date.now() + SPOTIFY_RESOLUTION_TTL_MS,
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
  signal?: AbortSignal;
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
    // Termux names carry no `.exe`; TURKIFY_TOOLS_DIR points elsewhere.
    const toolsDir = process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl");
    const ffmpegPath = path.join(toolsDir, "ffmpeg");
    if (fsSync.existsSync(ffmpegPath)) args.push("--ffmpeg-location", toolsDir);
    args.push(url);
    result = await runCommand(pythonBin(), args, 120_000, input.signal);
    // The same sign-in wall playback meets: the embedded player answers it,
    // and a replacement download is far too expensive to give up on first try.
    if (
      !input.signal?.aborted &&
      (result.timedOut || result.code !== 0) &&
      isSignInRequired(`${result.stdout}\n${result.stderr}`)
    ) {
      const retryArgs = [...args];
      pushFallbackClients(retryArgs);
      // The JS runtime rides the fallback only: with one attached the default
      // client hands back addresses that answer 403 (measured 2026-11-08),
      // while the embedded player cannot solve YouTube's challenge without it.
      pushJsRuntimeArgs(retryArgs);
      result = await runCommand(pythonBin(), retryArgs, 120_000, input.signal);
    }
    // The age gate is answered by nothing but a session, so the next road is
    // the next upload of the same song.
    if (
      !input.signal?.aborted &&
      (result.timedOut || result.code !== 0) &&
      isAgeRestricted(`${result.stdout}\n${result.stderr}`)
    ) {
      const alternateArgs = alternateSearchArgs(input.title);
      if (alternateArgs) {
        const probe = await runCommand(
          pythonBin(),
          ["-m", "yt_dlp", "-f", getYtDlpSelector(input.format), ...alternateArgs],
          60_000,
          input.signal,
        );
        const alternateId = firstVideoId(probe.stdout);
        if (alternateId && !input.signal?.aborted) {
          result = await runCommand(
            pythonBin(),
            [...args.slice(0, -1), `https://www.youtube.com/watch?v=${alternateId}`],
            120_000,
            input.signal,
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
        url,
      ],
      120_000,
      input.signal,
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

  const bundled = path.join(process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl"), "ffmpeg");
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
  const bundled = path.join(process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl"), "ffmpeg");
  const command = fsSync.existsSync(bundled) ? bundled : "ffmpeg";
  const nullTarget = process.platform === "win32" ? "NUL" : "/dev/null";
  const result = await runCommand(
    command,
    ["-hide_banner", "-i", filePath, "-map", "0:a:0", "-t", "0.1", "-f", "null", nullTarget],
    20_000,
  );
  if (result.timedOut || result.code !== 0) {
    // A missing ffmpeg binary must not fail the caller: fall back to the
    // extension's default codec. A file ffmpeg did inspect and reject still
    // throws, so corrupt audio is not waved through.
    const missing = !result.timedOut && /spawn .*ENOENT/.test(result.stderr);
    const fallbackCodec = missing
      ? (await sniffContainerCodec(filePath)) ?? EXTENSION_DEFAULT_CODEC[ext]
      : undefined;
    if (fallbackCodec) return { codec: fallbackCodec, ext };
    throw new Error("audio validation failed");
  }
  const probedCodec = /Audio:\s*([^,\s]+)/i.exec(result.stderr)?.[1]?.toLowerCase();
  const codec = probedCodec ?? (await sniffContainerCodec(filePath));
  if (!codec) throw new Error("audio codec unavailable");
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(result.stderr);
  const duration = match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : 0;
  return { codec, ext, ...(duration > 0 ? { duration } : {}) };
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
}

/** Allowed drift (seconds) for a candidate to count as the right version. */
export const DURATION_TOLERANCE_SECONDS = 3;

/** Turns `id|duration` lines into candidates; broken lines are skipped. */
export function parseYoutubeCandidates(output: string): YoutubeCandidate[] {
  const candidates: YoutubeCandidate[] = [];
  for (const line of output.split("\n")) {
    const [rawId, rawDuration] = line.trim().split("|");
    const id = (rawId ?? "").trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) continue;
    const seconds = Number.parseFloat((rawDuration ?? "").trim());
    candidates.push({
      id,
      duration: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null,
    });
  }
  return candidates;
}

/**
 * Picks the right version among candidates.
 *
 * One song has many YouTube uploads: remixes, live recordings, extended
 * edits. Titles look alike across all of them, so grabbing the first result
 * can download the wrong version. Spotify gives us the duration, so we pick
 * the closest candidate. Duration unknown keeps the old behavior: first one.
 */
export function pickBestCandidate(
  candidates: YoutubeCandidate[],
  expectedDuration?: number,
): YoutubeCandidate | null {
  if (candidates.length === 0) return null;
  const first = candidates[0] ?? null;
  if (!expectedDuration || expectedDuration <= 0) return first;

  const timed = candidates.filter((c) => c.duration !== null);
  if (timed.length === 0) return first;

  const within = timed.find(
    (c) => Math.abs((c.duration as number) - expectedDuration) <= DURATION_TOLERANCE_SECONDS,
  );
  if (within) return within;

  // Nothing matched: take the closest. A wrong version beats no download.
  let closest = timed[0] as YoutubeCandidate;
  for (const candidate of timed) {
    const diff = Math.abs((candidate.duration as number) - expectedDuration);
    const bestDiff = Math.abs((closest.duration as number) - expectedDuration);
    if (diff < bestDiff) closest = candidate;
  }
  console.warn(
    `YouTube match missed the duration: expected ${expectedDuration}s, picked ${closest.duration}s (${closest.id}).`,
  );
  return closest;
}

export async function resolveYoutubeVideoId(
  title: string,
  artist: string,
  expectedDuration?: number,
  signal?: AbortSignal,
  purpose: ChildPurpose = "download",
): Promise<string | null> {
  const queries = [`${title} ${artist}`.trim(), title.trim()].filter((q, i, all) => q.length >= 2 && all.indexOf(q) === i);
  // Duration unknown: one result is enough. Known: pull a few candidates
  // to choose from.
  const useDuration = typeof expectedDuration === "number" && expectedDuration > 0;
  for (const query of queries) {
    // --flat-playlist reads the result list without opening every video:
    // five candidates in ~1.5 s instead of ~8 s, durations included.
    const args = ["-m", "yt_dlp", "--no-playlist", "--flat-playlist", "--no-warnings", "--print"];
    args.push(useDuration ? "%(id)s|%(duration)s" : "id");
    pushCookies(args);
    pushJsRuntimeArgs(args);
    args.push(`${useDuration ? "ytsearch5" : "ytsearch1"}:${query}`);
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
    const best = pickBestCandidate(parseYoutubeCandidates(result.stdout), expectedDuration);
    if (best) return best.id;
  }
  return null;
}
