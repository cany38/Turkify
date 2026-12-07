import { NextRequest, NextResponse } from "next/server";
import type { ExternalTrack, SpotifyTrack, YoutubeTrack } from "../../../../lib/types";
import { excludeLibrarySongs } from "../../../../lib/smart-queue";
import { SIMILAR_MIN_SPOTIFY_RESULTS, spotifySimilarTracks } from "../../../../lib/spotify-web";
import { runCommand } from "../../../../lib/external-audio";
import { pythonBin } from "../../../../lib/python-bin";
import { pushCookies } from "../../../../lib/yt-dlp-auth";

export const dynamic = "force-dynamic";

// Short-lived server cache: one artist lookup fans out into several Spotify
// calls, so repeats within the hour reuse the candidates instead of asking
// again. An empty answer (artist not found) is kept only briefly and a
// failure never, so a passing outage does not silence suggestions. The seed's
// own title is filtered per request, not cached.
const CACHE_TTL_MS = 60 * 60 * 1000;
const EMPTY_TTL_MS = 5 * 60 * 1000;
/** An artist lookup is never repeated for the same artist, so the cache is a
 *  fixed-size ring: the oldest entry leaves when a new one arrives, and a
 *  stale entry is dropped on the way past instead of piling up. */
const CACHE_MAX_ENTRIES = 200;
/** Query fields are capped so a huge input cannot reach the title matcher. */
const MAX_TEXT_LENGTH = 200;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

// YouTube Mix fallback: YouTube's own radio list for the playing upload,
// listed without a key through the bundled yt-dlp. One run takes a few
// seconds, so the answer is kept for an hour and a failed run never is.
const MIX_TIMEOUT_MS = 25_000;
const MIX_TRACK_LIMIT = 25;
const MIX_TTL_MS = 60 * 60 * 1000;
const MIX_EMPTY_TTL_MS = 5 * 60 * 1000;
const MIX_MAX_ENTRIES = 100;
/** A radio row longer than this is a full mix/live stream, not a song. */
const MIX_MAX_SECONDS = 30 * 60;

interface SimilarCacheEntry {
  expires: number;
  candidates: SpotifyTrack[];
  relatedArtists: string[];
}

const similarCache = new Map<string, SimilarCacheEntry>();

function rememberSimilar(artist: string, candidates: SpotifyTrack[], relatedArtists: string[]): void {
  similarCache.delete(artist);
  similarCache.set(artist, {
    expires: Date.now() + (candidates.length > 0 ? CACHE_TTL_MS : EMPTY_TTL_MS),
    candidates,
    relatedArtists,
  });
  for (const [key, entry] of similarCache) {
    if (entry.expires <= Date.now()) similarCache.delete(key);
  }
  while (similarCache.size > CACHE_MAX_ENTRIES) {
    const oldest = similarCache.keys().next();
    if (oldest.done) break;
    similarCache.delete(oldest.value);
  }
}

const mixCache = new Map<string, { expires: number; tracks: YoutubeTrack[] }>();

function rememberMix(videoId: string, tracks: YoutubeTrack[]): void {
  mixCache.delete(videoId);
  mixCache.set(videoId, {
    expires: Date.now() + (tracks.length > 0 ? MIX_TTL_MS : MIX_EMPTY_TTL_MS),
    tracks,
  });
  for (const [key, entry] of mixCache) {
    if (entry.expires <= Date.now()) mixCache.delete(key);
  }
  while (mixCache.size > MIX_MAX_ENTRIES) {
    const oldest = mixCache.keys().next();
    if (oldest.done) break;
    mixCache.delete(oldest.value);
  }
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Trims and caps a query field without splitting a surrogate pair. */
function capText(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : Array.from(trimmed).slice(0, max).join("");
}

/** YouTube's radio list for one upload; the same URL the watch page uses. */
function youtubeMixUrl(videoId: string): string {
  const id = encodeURIComponent(videoId);
  return `https://www.youtube.com/watch?v=${id}&list=RD${id}`;
}

/**
 * Turns `id|duration|title|channel` lines into YouTube tracks. The seed video,
 * repeats and full-length mixes are dropped; a missing title still maps.
 */
function parseYoutubeMixOutput(output: string, seedVideoId: string): YoutubeTrack[] {
  const tracks: YoutubeTrack[] = [];
  const seen = new Set<string>([seedVideoId]);
  for (const line of output.split("\n")) {
    // "%(id)s|%(duration)s|%(title)s|%(uploader)s": a title may hold its own
    // separators, so only the first two fields and the last one are fixed.
    const parts = line.split("|");
    const id = (parts[0] ?? "").trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
    const seconds = Number.parseFloat((parts[1] ?? "").trim());
    if (Number.isFinite(seconds) && seconds > MIX_MAX_SECONDS) continue;
    const hasChannel = parts.length >= 4;
    const rawChannel = (hasChannel ? parts[parts.length - 1] : "").trim();
    const channel = rawChannel === "NA" ? "" : rawChannel;
    const title = parts.slice(2, hasChannel ? -1 : undefined).join("|").trim();
    seen.add(id);
    tracks.push({
      id: `youtube-${id}`,
      title: title || "YouTube Mix",
      artist: channel || "YouTube",
      album: "YouTube Mix",
      duration: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0,
      cover: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      source: "youtube",
      videoId: id,
      externalUrl: `https://www.youtube.com/watch?v=${id}`,
    });
    if (tracks.length >= MIX_TRACK_LIMIT) break;
  }
  return tracks;
}

/** The cached YouTube Mix for a video, or an empty list when yt-dlp cannot list it. */
async function youtubeMixTracks(videoId: string): Promise<YoutubeTrack[]> {
  const cached = mixCache.get(videoId);
  if (cached && cached.expires > Date.now()) return cached.tracks;
  if (cached) mixCache.delete(videoId);

  const args = [
    "-m",
    "yt_dlp",
    "--flat-playlist",
    "--playlist-end",
    String(MIX_TRACK_LIMIT),
    "--no-warnings",
    "--print",
    "%(id)s|%(duration)s|%(title)s|%(uploader)s",
  ];
  pushCookies(args);
  args.push("--", youtubeMixUrl(videoId));
  const result = await runCommand(pythonBin(), args, MIX_TIMEOUT_MS, undefined, "playlist");
  const tracks =
    result.aborted || result.timedOut || result.code !== 0
      ? []
      : parseYoutubeMixOutput(result.stdout, videoId);
  rememberMix(videoId, tracks);
  return tracks;
}

/**
 * Similar tracks for a playing song, from the Spotify web player's artist
 * pages (no API key): the artist's own top tracks first, then those of its
 * five closest related artists. When Spotify knows too little — a phonk,
 * slowed or cover upload whose channel is not a Spotify artist — the playing
 * YouTube video's own Mix fills the list instead.
 *
 * The seed song itself is excluded. A Spotify failure (offline, a changed web
 * player) answers 502 with the real reason, which the player shows.
 */
export async function GET(request: NextRequest) {
  try {
    const artist = capText(request.nextUrl.searchParams.get("artist") ?? "", MAX_TEXT_LENGTH);
    const title = capText(request.nextUrl.searchParams.get("title") ?? "", MAX_TEXT_LENGTH);
    const rawVideoId = capText(request.nextUrl.searchParams.get("videoId") ?? "", 40);
    const videoId = VIDEO_ID_RE.test(rawVideoId) ? rawVideoId : "";
    const rawLimit = Number.parseInt(request.nextUrl.searchParams.get("limit") ?? "", 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 30) : 12;
    if (!artist) return NextResponse.json({ results: [], relatedArtists: [] });

    const cacheKey = normalizeText(artist);
    const cached = similarCache.get(cacheKey);
    let candidates: SpotifyTrack[];
    let relatedArtists: string[];
    if (cached && cached.expires > Date.now()) {
      candidates = cached.candidates;
      relatedArtists = cached.relatedArtists;
    } else {
      const answer = await spotifySimilarTracks(artist, title);
      candidates = answer.tracks;
      relatedArtists = answer.relatedArtists;
      rememberSimilar(cacheKey, candidates, relatedArtists);
    }

    // The seed and every other version of it (slowed, sped up, remix, live,
    // remaster...) are never suggested, whoever uploaded them: the seed's
    // artist may be a YouTube channel, so it matches by title alone. The
    // answer also keeps only one version of each song. Same-artist songs come
    // first: the closest possible match to the seed.
    const seed = title ? [{ title, artist, artistUnverified: true }] : [];
    let results: ExternalTrack[] = excludeLibrarySongs(candidates, seed);
    if (results.length < SIMILAR_MIN_SPOTIFY_RESULTS && videoId) {
      const mix = await youtubeMixTracks(videoId).catch(() => [] as YoutubeTrack[]);
      const seen = new Set(results.map((track) => track.id));
      for (const track of excludeLibrarySongs(mix, seed)) {
        if (seen.has(track.id)) continue;
        seen.add(track.id);
        results.push(track);
      }
    }
    return NextResponse.json({
      results: results.slice(0, limit),
      relatedArtists,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // The upstream wording stays in the log; the browser gets a sentence the
    // player can show, not another server's internals.
    console.error(`Spotify similar unavailable: ${reason}`);
    return NextResponse.json(
      { results: [], relatedArtists: [], error: "Benzer sarkilar simdilik alinamiyor." },
      { status: 502 },
    );
  }
}
