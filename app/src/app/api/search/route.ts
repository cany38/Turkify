import { NextRequest, NextResponse } from "next/server";
import type { ExternalTrack, SearchApiResponse, SpotifyTrack, YoutubeTrack } from "../../../lib/types";
import { decodeHtmlEntities } from "../../../lib/html-entities";
import { searchSpotifyTracks } from "../../../lib/spotify-web";

export const dynamic = "force-dynamic";

const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
const YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";
/** A hung Google endpoint must not hold the search route (and its spinner) open. */
const YOUTUBE_TIMEOUT_MS = 10_000;

/** Network-level failure text for a provider; shown as a warning, not a 500. */
function providerUnreachable(name: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return `${name} aramasına ulaşılamadı (${msg.slice(0, 120)}). İnternet bağlantını kontrol edip tekrar dene.`;
}

interface YoutubeSearchItem {
  id: { videoId: string };
  snippet: {
    title: string;
    channelTitle: string;
    thumbnails: { high?: { url: string }; medium?: { url: string }; default?: { url: string } };
  };
}

function mapYoutubeTrack(item: YoutubeSearchItem, durationSec: number): YoutubeTrack {
  const videoId = item.id.videoId;
  return {
    id: `youtube-${videoId}`,
    title: decodeHtmlEntities(item.snippet.title),
    artist: decodeHtmlEntities(item.snippet.channelTitle) || "YouTube",
    album: "YouTube",
    duration: durationSec,
    cover:
      item.snippet.thumbnails.high?.url ??
      item.snippet.thumbnails.medium?.url ??
      item.snippet.thumbnails.default?.url ??
      "/covers/demo-01.svg",
    source: "youtube",
    videoId,
    externalUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

function parseIsoDurationToSeconds(iso: string): number {
  const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return 0;
  const h = parseInt(match[1] ?? "0", 10);
  const m = parseInt(match[2] ?? "0", 10);
  const s = parseInt(match[3] ?? "0", 10);
  return h * 3600 + m * 60 + s;
}

/** Spotify through the web player's own search: no key, nothing to configure. */
async function fetchSpotify(
  query: string,
  offset: number,
  limit: number,
): Promise<{ results: SpotifyTrack[]; error?: string; nextOffset?: number }> {
  try {
    const page = await searchSpotifyTracks(query, offset, limit);
    return { results: page.tracks, nextOffset: page.nextOffset };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { results: [], error: `Spotify araması başarısız: ${msg.slice(0, 200)}` };
  }
}

async function fetchYoutube(query: string, apiKey: string, pageToken: string, limit: number, signal: AbortSignal): Promise<{ results: YoutubeTrack[]; error?: string; authFailed: boolean; quotaExceeded?: boolean; nextPageToken?: string }> {
  if (!apiKey) {
    return { results: [], error: "YouTube API anahtarı yapılandırılmadı.", authFailed: true };
  }
  const searchUrl = new URL(YOUTUBE_SEARCH_URL);
  searchUrl.searchParams.set("part", "snippet");
  searchUrl.searchParams.set("q", query);
  searchUrl.searchParams.set("type", "video");
  searchUrl.searchParams.set("maxResults", String(limit));
  searchUrl.searchParams.set("videoCategoryId", "10");
  searchUrl.searchParams.set("key", apiKey);
  if (pageToken) searchUrl.searchParams.set("pageToken", pageToken);
  let searchRes: Response;
  try {
    searchRes = await fetch(searchUrl.toString(), { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(YOUTUBE_TIMEOUT_MS)]) });
  } catch (err) {
    return { results: [], error: providerUnreachable("YouTube", err), authFailed: false };
  }
  if (!searchRes.ok) {
    // A spent quota (429) never shows the raw JSON dump; the UI warns short.
    if (searchRes.status === 429) {
      return { results: [], authFailed: false, quotaExceeded: true };
    }
    const text = await searchRes.text().catch(() => "");
    const authFailed = searchRes.status === 403 || searchRes.status === 400;
    return { results: [], error: `YouTube hatası (${searchRes.status}): ${text.slice(0, 400)}`, authFailed };
  }
  const searchData = (await searchRes.json()) as {
    items?: YoutubeSearchItem[];
    error?: { message?: string };
    nextPageToken?: string;
  };
  if (searchData.error) {
    return { results: [], error: searchData.error.message ?? "YouTube API hatası.", authFailed: false };
  }
  const items = searchData.items ?? [];
  if (items.length === 0) return { results: [], authFailed: false, nextPageToken: searchData.nextPageToken };
  const videoIds = items.map((i) => i.id.videoId).join(",");
  const videosUrl = new URL(YOUTUBE_VIDEOS_URL);
  videosUrl.searchParams.set("part", "contentDetails");
  videosUrl.searchParams.set("id", videoIds);
  videosUrl.searchParams.set("key", apiKey);
  const durationMap = new Map<string, number>();
  try {
    const videosRes = await fetch(videosUrl.toString(), { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(YOUTUBE_TIMEOUT_MS)]) });
    if (videosRes.ok) {
      const videosData = (await videosRes.json()) as {
        items?: { id: string; contentDetails: { duration: string } }[];
      };
      for (const v of videosData.items ?? []) {
        durationMap.set(v.id, parseIsoDurationToSeconds(v.contentDetails.duration));
      }
    }
  } catch {
    // Duration is optional; unreadable stays 0.
  }
  return {
    results: items.map((item) => mapYoutubeTrack(item, durationMap.get(item.id.videoId) ?? 0)),
    authFailed: false,
    nextPageToken: searchData.nextPageToken,
  };
}

function interleave(a: ExternalTrack[], b: ExternalTrack[]): ExternalTrack[] {
  const out: ExternalTrack[] = [];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    const fromA = a[i];
    if (fromA) out.push(fromA);
    const fromB = b[i];
    if (fromB) out.push(fromB);
  }
  return out;
}

export async function GET(request: NextRequest) {
  const sources = (request.nextUrl.searchParams.get("sources") ?? "spotify,youtube").split(",");
  const spotifySelected = sources.includes("spotify");
  const youtubeSelected = sources.includes("youtube");
  const limit = spotifySelected && youtubeSelected ? 5 : 10;
  const query = request.nextUrl.searchParams.get("q")?.trim() ?? "";
  if (query.length < 2 || (!spotifySelected && !youtubeSelected)) {
    const body: SearchApiResponse = { source: "mixed", query, results: [] };
    return NextResponse.json(body);
  }

  const headerYoutubeKey = request.headers.get("x-youtube-api-key")?.trim() ?? "";
  const youtubeApiKey = headerYoutubeKey || process.env.YOUTUBE_API_KEY || "";
  const hasYoutubeKey = youtubeApiKey.length > 0;

  // Paging: Spotify offset is a number, YouTube token is text; empty/broken resets to the top.
  const hasSpotifyParam = request.nextUrl.searchParams.has("spotifyOffset");
  const hasYoutubeParam = request.nextUrl.searchParams.has("youtubePageToken");
  const rawOffset = request.nextUrl.searchParams.get("spotifyOffset");
  const parsedOffset = rawOffset ? parseInt(rawOffset, 10) : 0;
  const spotifyOffset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
  const youtubePageToken = request.nextUrl.searchParams.get("youtubePageToken")?.trim() ?? "";

  // A pagination request never re-queries an exhausted provider: the first
  // page carries neither parameter, a page turn carries at least one. A
  // missing one means exhausted; otherwise the first page pulls again, burns
  // 100 YouTube quota units a turn, and the results hit dedup anyway.
  const isPaginationRequest = hasSpotifyParam || hasYoutubeParam;
  const spotifyPromise: Promise<Awaited<ReturnType<typeof fetchSpotify>>> =
    spotifySelected && (!isPaginationRequest || hasSpotifyParam)
      ? fetchSpotify(query, spotifyOffset, limit)
      : Promise.resolve({ results: [] });
  const youtubePromise: Promise<Awaited<ReturnType<typeof fetchYoutube>>> =
    youtubeSelected && (!isPaginationRequest || hasYoutubeParam)
      ? fetchYoutube(query, youtubeApiKey, youtubePageToken, limit, request.signal)
      : Promise.resolve({ results: [], authFailed: false });
  let spotify: Awaited<ReturnType<typeof fetchSpotify>>;
  let youtube: Awaited<ReturnType<typeof fetchYoutube>>;
  try {
    [spotify, youtube] = await Promise.all([spotifyPromise, youtubePromise]);
  } catch (err) {
    // Last net: a provider throwing past its own guards still answers JSON,
    // never an empty 500 that the client cannot parse.
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: `Arama yarıda kesildi (${msg.slice(0, 120)}). Tekrar dene.` },
      { status: 502 },
    );
  }

  // An unconfigured YouTube's "no key" message needs no warning display.
  // A quota error (429) travels on its own flag, raw text stays out of warnings.
  // Spotify needs no key, so its failures always show.
  const errors: string[] = [];
  if (spotify.error) errors.push(spotify.error);
  if (hasYoutubeKey && youtube.error && !youtube.quotaExceeded) errors.push(youtube.error);

  const results = interleave(spotify.results, youtube.results);

  // Spotify's own cursor ends at the last page; no YouTube token means last page.
  const nextSpotifyOffset = spotify.nextOffset;
  const nextYoutubePageToken = youtube.nextPageToken ? youtube.nextPageToken : undefined;

  const body: SearchApiResponse = {
    source: "mixed",
    query,
    results,
    errors: errors.length ? errors : undefined,
    needsYoutubeKey: !hasYoutubeKey || youtube.authFailed ? true : undefined,
    ...(youtube.quotaExceeded ? { youtubeQuotaExceeded: true as const } : {}),
    nextSpotifyOffset,
    nextYoutubePageToken,
  };
  return NextResponse.json(body);
}
