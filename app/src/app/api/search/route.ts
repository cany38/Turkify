import { NextRequest, NextResponse } from "next/server";
import type { ExternalTrack, SearchApiResponse, SpotifyTrack, YoutubeTrack } from "../../../lib/types";
import { searchSpotifyTracks } from "../../../lib/spotify-web";
import { searchYoutube } from "../../../lib/youtube-web";
import { isQuotaExceeded, searchYoutubeWithKey } from "../../../lib/youtube-data-api";

export const dynamic = "force-dynamic";

/** Same ceiling `suggest` and `format` use; a longer query is not a search. */
const MAX_QUERY_LENGTH = 200;

/** Network-level failure text for a provider; shown as a warning, not a 500. */
function providerUnreachable(name: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return `${name} aramasına ulaşılamadı (${msg.slice(0, 120)}). İnternet bağlantını kontrol edip tekrar dene.`;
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

interface YoutubeFetchResult {
  results: YoutubeTrack[];
  error?: string;
  nextPageToken?: string;
  /** True when the stored backup key answered instead of the keyless road. */
  usedBackupKey?: boolean;
  /** The keyless road failed and no backup key is stored; the UI offers to add one. */
  needsYoutubeKey?: boolean;
  /** The stored key's daily quota is spent; the UI shows the reset band. */
  youtubeQuotaExceeded?: boolean;
}

/**
 * YouTube, keyless first and key second.
 *
 * InnerTube is the road that needs no setup, so it always goes first. The key
 * stored in Settings is a backup: it is only dialled when the keyless road
 * throws or comes back empty, which is what a silent shape change looks like
 * from here. Without a key the failure is reported as-is.
 * If the key hits 403 / Quota Exceeded, it automatically falls back to InnerTube.
 */
async function fetchYoutube(
  query: string,
  pageToken: string,
  apiKey: string,
  limit: number,
  signal: AbortSignal,
  podcast: boolean,
): Promise<YoutubeFetchResult> {
  const key = apiKey.trim();
  let keylessFailure: string;

  try {
    const page = await searchYoutube(query, pageToken || undefined, signal, { podcast });
    if (page.tracks.length > 0 || !key) {
      return { results: page.tracks, nextPageToken: page.nextToken };
    }
    keylessFailure = "anahtarsız yol sonuç döndürmedi";
  } catch (err) {
    if (!key) {
      // No backup key is stored, so the keyless road is the only road: name it
      // and point at the way out, instead of leaving a bare network message.
      return {
        results: [],
        needsYoutubeKey: true,
        error: `${providerUnreachable("YouTube", err)} Kayıtlı yedek anahtar yok; Ayarlar'dan bir YouTube anahtarı ekleyebilirsin.`,
      };
    }
    keylessFailure = err instanceof Error ? err.message : String(err);
  }

  // The keyless road failed and a backup key is stored: take the second road.
  try {
    const page = await searchYoutubeWithKey(query, key, pageToken || undefined, limit, signal, { podcast });
    return {
      results: page.tracks,
      nextPageToken: page.nextToken,
      usedBackupKey: !page.fellBackToWeb,
      youtubeQuotaExceeded: page.quotaExceeded || undefined,
    };
  } catch (err) {
    const quota = isQuotaExceeded(err);
    if (quota) {
      try {
        const fallbackPage = await searchYoutube(query, pageToken || undefined, signal, { podcast });
        return {
          results: fallbackPage.tracks,
          nextPageToken: fallbackPage.nextToken,
          youtubeQuotaExceeded: true,
        };
      } catch {
        // Continue to error reporting below
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      results: [],
      youtubeQuotaExceeded: quota || undefined,
      error: `Anahtarsız YouTube yolu başarısız (${keylessFailure.slice(0, 120)}); yedek anahtar da başarısız (${msg.slice(0, 160)}).`,
    };
  }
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
  // Podcast search is a YouTube search that also keeps long videos; the
  // Podcast box turns it on, and it stands in for the music road when both
  // are ticked (a podcast search already returns short videos too).
  const podcastSelected = sources.includes("podcast");
  const youtubeSelected = sources.includes("youtube") || podcastSelected;
  // Pathfinder drops tracks when given low limits like 5, so ask for 20 regardless of mix.
  const limit = 20;
  const query = request.nextUrl.searchParams.get("q")?.trim() ?? "";
  if (query.length < 2 || (!spotifySelected && !youtubeSelected)) {
    const body: SearchApiResponse = { source: "mixed", query, results: [] };
    return NextResponse.json(body);
  }
  if (query.length > MAX_QUERY_LENGTH) {
    const body: SearchApiResponse = {
      source: "mixed",
      query: query.slice(0, MAX_QUERY_LENGTH),
      results: [],
      errors: [`Arama sorgusu çok uzun (en fazla ${MAX_QUERY_LENGTH} karakter).`],
    };
    return NextResponse.json(body);
  }

  // The backup key travels in a header; without one the keyless road stands alone.
  const youtubeApiKey = request.headers.get("x-youtube-api-key")?.trim() ?? "";

  // Paging: Spotify offset is a number, YouTube token is text; empty/broken resets to the top.
  const hasSpotifyParam = request.nextUrl.searchParams.has("spotifyOffset");
  const hasYoutubeParam = request.nextUrl.searchParams.has("youtubePageToken");
  const rawOffset = request.nextUrl.searchParams.get("spotifyOffset");
  const parsedOffset = rawOffset ? parseInt(rawOffset, 10) : 0;
  const spotifyOffset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
  const youtubePageToken = request.nextUrl.searchParams.get("youtubePageToken")?.trim() ?? "";

  // A pagination request never re-queries an exhausted provider: the first
  // page carries neither parameter, a page turn carries at least one. A
  // missing one means exhausted; otherwise the first page pulls again and the
  // results hit dedup anyway.
  const isPaginationRequest = hasSpotifyParam || hasYoutubeParam;
  const spotifyPromise: Promise<Awaited<ReturnType<typeof fetchSpotify>>> =
    spotifySelected && (!isPaginationRequest || hasSpotifyParam)
      ? fetchSpotify(query, spotifyOffset, limit)
      : Promise.resolve({ results: [] });
  const youtubePromise: Promise<YoutubeFetchResult> =
    youtubeSelected && (!isPaginationRequest || hasYoutubeParam)
      ? fetchYoutube(query, youtubePageToken, youtubeApiKey, limit, request.signal, podcastSelected)
      : Promise.resolve({ results: [] });
  let spotify: Awaited<ReturnType<typeof fetchSpotify>>;
  let youtube: YoutubeFetchResult;
  try {
    [spotify, youtube] = await Promise.all([spotifyPromise, youtubePromise]);
  } catch (err) {
    if (request.signal.aborted) {
      return new NextResponse(null, { status: 499 });
    }
    // Last net: a provider throwing past its own guards still answers JSON,
    // never an empty 500 that the client cannot parse.
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      {
        source: "mixed",
        query,
        results: [],
        errors: [`Arama yarıda kesildi (${msg.slice(0, 120)}). Tekrar dene.`],
      },
      { status: 200 },
    );
  }

  // Neither provider needs a key, so every failure is worth showing.
  const errors: string[] = [];
  if (spotify.error) errors.push(spotify.error);
  if (youtube.error) errors.push(youtube.error);

  const results = interleave(spotify.results, youtube.results);

  // Spotify's own cursor ends at the last page; no YouTube token means last page.
  const nextSpotifyOffset = spotify.nextOffset;
  const nextYoutubePageToken = youtube.nextPageToken ? youtube.nextPageToken : undefined;

  const body: SearchApiResponse = {
    source: "mixed",
    query,
    results,
    // The notice at the bottom of the page says so when this is set.
    usedBackupKey: youtube.usedBackupKey || undefined,
    needsYoutubeKey: youtube.needsYoutubeKey || undefined,
    youtubeQuotaExceeded: youtube.youtubeQuotaExceeded || undefined,
    errors: errors.length ? errors : undefined,
    nextSpotifyOffset,
    nextYoutubePageToken,
  };
  return NextResponse.json(body);
}
