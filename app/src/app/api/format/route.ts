import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import os from "os";
import path from "path";
import {
  getYtDlpSelector,
  matchesAudioFormat,
  parseAudioFormat,
} from "../../../lib/audio-format";
import { resolveYoutubeVideoId, runCommand } from "../../../lib/external-audio";
import { takeBadgeSlot, youtubeCooldownRemaining } from "../../../lib/youtube-cooldown";
import { pushCookies } from "../../../lib/yt-dlp-auth";
import { pythonBin } from "../../../lib/python-bin";
import { parseProbeFormatLine } from "../../../lib/format-probe";
import { parseInstagramUrl } from "../../../lib/instagram-link";
import type { AudioFormat } from "../../../lib/audio-format";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Tells which audio codec a track really arrives with.
 *
 * Neither the Spotify nor the YouTube search API reports codec info; the
 * only way is probing the source with yt-dlp (~2-3s). Playable audio on
 * Spotify rows already comes from the YouTube match, so that format is
 * reported. What you see is what you actually get on listen.
 *
 * The probe registers as "badge" purpose: the moment the user taps a track,
 * the playback end kills all these processes. It used to run via spotDL
 * (~7 python processes per call, 45s timeout, uncancellable), hogging the
 * machine and stalling sound; now it uses playback's own `ytsearch1:` path,
 * one process and the same match.
 *
 * Each yt-dlp run here takes a badge slot first (see youtube-cooldown): runs
 * are spaced out and capped, and once anything met YouTube's bot check the
 * route answers 429 without asking YouTube at all.
 */

const PROBE_TIMEOUT_MS = 20_000;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;

interface FormatInfo {
  codec: string;
  bitrate: number | null;
  ext: string;
  sampleRate: number | null;
}

const cache = new Map<string, { info: FormatInfo; expiresAt: number }>();

/** No answer, or no asking: YouTube's bot check is fresh and badges are off. */
type ProbeOutcome = FormatInfo | null | "cooldown";

async function probe(
  target: string,
  format: AudioFormat,
  signal: AbortSignal,
): Promise<ProbeOutcome> {
  const slot = await takeBadgeSlot(signal);
  if (slot === "cooldown") return "cooldown";
  if (slot === "aborted") return null;
  const args = [
    "-m",
    "yt_dlp",
    "--print",
    "%(acodec)s|%(abr)s|%(tbr)s|%(ext)s|%(asr)s|%(filesize)s|%(filesize_approx)s|%(duration)s",
    "-f",
    getYtDlpSelector(format),
    "--no-warnings",
  ];
  pushCookies(args);
  try {
    const denoPath = path.join(process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl"), "deno");
    if (fs.existsSync(denoPath)) args.push("--js-runtimes", `deno:${denoPath}`);
  } catch {
    // ignore
  }
  args.push(target);

  const result = await runCommand(pythonBin(), args, PROBE_TIMEOUT_MS, signal, "badge");
  if (result.aborted || result.timedOut) return null;

  const line = result.stdout
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.includes("|"));
  if (!line) return null;
  const info = parseProbeFormatLine(line);
  if (!info || !matchesAudioFormat(format, info.codec, info.ext)) return null;
  return info;
}

/** Format of the video found by falling back to the title when the full query comes back empty. */
async function probeFallback(
  query: string,
  title: string,
  artist: string,
  format: AudioFormat,
  signal: AbortSignal,
): Promise<ProbeOutcome> {
  if (!query || !title || signal.aborted) return null;
  // The search is a YouTube request of its own, so it waits for a slot too.
  const slot = await takeBadgeSlot(signal);
  if (slot === "cooldown") return "cooldown";
  if (slot === "aborted") return null;
  // "badge" like probe(): the search fallback belongs to the same cosmetic
  // work, so the next tap on a track has to kill it as well.
  const videoId = await resolveYoutubeVideoId(title, artist, undefined, signal, "badge");
  if (!videoId || signal.aborted) return null;
  return probe(`https://www.youtube.com/watch?v=${videoId}`, format, signal);
}

export async function GET(request: NextRequest) {
  const videoId = request.nextUrl.searchParams.get("v")?.trim() ?? "";
  const instagramUrl = request.nextUrl.searchParams.get("instagramUrl")?.trim() ?? "";
  const query = request.nextUrl.searchParams.get("q")?.trim() ?? "";
  const title = request.nextUrl.searchParams.get("title")?.trim() ?? "";
  const artist = request.nextUrl.searchParams.get("artist")?.trim() ?? "";
  const parsedFormat = parseAudioFormat(request.nextUrl.searchParams.get("format"));
  if (!parsedFormat.ok) {
    return NextResponse.json({ error: "Geçersiz ses formatı." }, { status: 400 });
  }
  const format = parsedFormat.value;

  let cacheKey = "";
  let target = "";
  if (instagramUrl) {
    const parsed = parseInstagramUrl(instagramUrl);
    if (!parsed) {
      return NextResponse.json({ error: "Geçersiz Instagram bağlantısı." }, { status: 400 });
    }
    cacheKey = `${format}:ig:${parsed.shortcode}`;
    target = parsed.canonicalUrl;
  } else if (videoId) {
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
      return NextResponse.json({ error: "Geçersiz video kimliği." }, { status: 400 });
    }
    cacheKey = `${format}:v:${videoId}`;
    target = `https://www.youtube.com/watch?v=${videoId}`;
  } else if (query) {
    if (query.length < 2 || query.length > 200) {
      return NextResponse.json({ error: "Sorgu çok kısa veya çok uzun." }, { status: 400 });
    }
    cacheKey = `${format}:q:${query.toLowerCase()}`;
    target = `ytsearch1:${query}`;
  } else {
    return NextResponse.json({ error: "Kaynak belirtilmedi." }, { status: 400 });
  }

  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (cached) {
    if (now < cached.expiresAt) {
      return NextResponse.json(cached.info);
    }
    cache.delete(cacheKey);
  }

  const signal = request.signal;
  if (signal.aborted) {
    return new NextResponse(null, { status: 499 });
  }
  let info = await probe(target, format, signal);
  if (info === null && !signal.aborted) {
    info = await probeFallback(query, title, artist, format, signal);
  }
  if (signal.aborted) {
    // The user moved to another track; response and result are both moot.
    return new NextResponse(null, { status: 499 });
  }
  if (info === "cooldown") {
    const retryAfterMs = youtubeCooldownRemaining();
    return NextResponse.json(
      { code: "YOUTUBE_COOLDOWN", error: "YouTube doğrulama istedi; rozetler bir süre duraklatıldı.", retryAfterMs },
      { status: 429, headers: { "Retry-After": String(Math.ceil(retryAfterMs / 1000)) } },
    );
  }
  if (!info) {
    return NextResponse.json({ error: "Format bilgisi alınamadı." }, { status: 502 });
  }
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(cacheKey, { info, expiresAt: now + CACHE_TTL_MS });
  return NextResponse.json(info);
}
