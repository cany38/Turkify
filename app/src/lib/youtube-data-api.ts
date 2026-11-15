import type { YoutubeTrack } from "./types";
import { decodeHtmlEntities } from "./html-entities";

/**
 * YouTube through the official Data API v3: the backup road.
 *
 * The app searches YouTube without a key (see `youtube-web.ts`). That road is
 * undocumented and can stop answering without warning, so a key kept in
 * Settings buys a second, documented road: this file. The search route only
 * reaches for it when the keyless road fails, so a key costs nothing while
 * everything works.
 *
 * Quota is the reason it stays a backup: one search is 100 units of the 10,000
 * a day a project gets, so a key cannot be the default road for a busy library.
 *
 * Server side only.
 */

const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
const YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";
/** A hung Google endpoint must not hold the search route (and its spinner) open. */
const YOUTUBE_TIMEOUT_MS = 10_000;
const FALLBACK_COVER = "/covers/demo-01.svg";

export class YoutubeDataApiError extends Error {}

interface YoutubeThumbnails {
  high?: { url?: string };
  medium?: { url?: string };
  default?: { url?: string };
}

interface YoutubeSearchItem {
  id?: { videoId?: string };
  snippet?: {
    title?: string;
    channelTitle?: string;
    thumbnails?: YoutubeThumbnails;
  };
}

function timeoutSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(YOUTUBE_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** `PT1H2M3S` to seconds; 0 when unreadable. */
function parseIsoDuration(iso: string): number {
  const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return 0;
  const hours = Number.parseInt(match[1] ?? "0", 10);
  const minutes = Number.parseInt(match[2] ?? "0", 10);
  const seconds = Number.parseInt(match[3] ?? "0", 10);
  return hours * 3600 + minutes * 60 + seconds;
}

function coverOf(thumbnails: YoutubeThumbnails | undefined): string {
  return thumbnails?.high?.url ?? thumbnails?.medium?.url ?? thumbnails?.default?.url ?? FALLBACK_COVER;
}

function mapSearchItem(item: YoutubeSearchItem, duration: number, podcast: boolean): YoutubeTrack | null {
  const videoId = item.id?.videoId;
  const title = decodeHtmlEntities(item.snippet?.title ?? "").trim();
  if (!videoId || !title) return null;
  return {
    id: `youtube-${videoId}`,
    title,
    artist: decodeHtmlEntities(item.snippet?.channelTitle ?? "").trim() || "YouTube",
    album: "YouTube",
    duration,
    cover: coverOf(item.snippet?.thumbnails),
    source: "youtube",
    videoId,
    externalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    ...(podcast ? { podcast: true } : {}),
  };
}

/** Durations for a batch of ids; a failed lookup leaves the map short, not broken. */
async function durationsOf(ids: string[], apiKey: string, signal?: AbortSignal): Promise<Map<string, number>> {
  const durations = new Map<string, number>();
  if (!ids.length) return durations;
  const url = new URL(YOUTUBE_VIDEOS_URL);
  url.searchParams.set("part", "contentDetails");
  url.searchParams.set("id", ids.join(","));
  url.searchParams.set("key", apiKey);
  try {
    const res = await fetch(url.toString(), { cache: "no-store", signal: timeoutSignal(signal) });
    if (!res.ok) return durations;
    const raw = (await res.json().catch(() => null)) as unknown;
    const data = (raw && typeof raw === "object" ? raw : {}) as {
      items?: { id?: string; contentDetails?: { duration?: string } }[];
    };
    const items = Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      if (item.id && item.contentDetails?.duration) {
        durations.set(item.id, parseIsoDuration(item.contentDetails.duration));
      }
    }
  } catch {
    // Duration is optional; unreadable stays 0.
  }
  return durations;
}

export interface YoutubeKeySearchPage {
  tracks: YoutubeTrack[];
  nextToken?: string;
}

/**
 * One page of search through the Data API.
 *
 * Throws `YoutubeDataApiError` on anything that is not a usable answer, so the
 * caller can tell "the backup is also down" from "the query found nothing".
 */
export async function searchYoutubeWithKey(
  query: string,
  apiKey: string,
  pageToken: string | undefined,
  limit: number,
  signal?: AbortSignal,
  options?: { podcast?: boolean },
): Promise<YoutubeKeySearchPage> {
  const podcast = options?.podcast === true;
  const url = new URL(YOUTUBE_SEARCH_URL);
  url.searchParams.set("part", "snippet");
  url.searchParams.set("q", query);
  url.searchParams.set("type", "video");
  url.searchParams.set("maxResults", String(limit));
  // The music road restricts to the Music category; the podcast road must
  // not, or talk shows and interviews would never surface.
  if (!podcast) url.searchParams.set("videoCategoryId", "10");
  url.searchParams.set("key", apiKey);
  if (pageToken) url.searchParams.set("pageToken", pageToken);

  let res: Response;
  try {
    res = await fetch(url.toString(), { cache: "no-store", signal: timeoutSignal(signal) });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new YoutubeDataApiError(`YouTube Data API'ye ulaşılamadı (${reason.slice(0, 120)}).`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new YoutubeDataApiError(`YouTube Data API hatası (${res.status}): ${text.slice(0, 200)}`);
  }

  const raw = (await res.json().catch(() => null)) as unknown;
  const data = (raw && typeof raw === "object" ? raw : {}) as {
    items?: YoutubeSearchItem[];
    error?: { message?: string };
    nextPageToken?: string;
  };
  if (data.error) throw new YoutubeDataApiError(data.error.message ?? "YouTube Data API hatası.");

  const items = Array.isArray(data.items) ? data.items : [];
  const ids = items.map((item) => item.id?.videoId).filter((id): id is string => Boolean(id));
  const durations = await durationsOf(ids, apiKey, signal);

  const tracks: YoutubeTrack[] = [];
  for (const item of items) {
    const track = mapSearchItem(item, durations.get(item.id?.videoId ?? "") ?? 0, podcast);
    if (track) tracks.push(track);
  }
  return { tracks, nextToken: data.nextPageToken };
}

/** One video's metadata through `videos.list`; null when the id is unknown. */
export async function lookupYoutubeVideoWithKey(
  videoId: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<YoutubeTrack | null> {
  const url = new URL(YOUTUBE_VIDEOS_URL);
  url.searchParams.set("part", "snippet,contentDetails");
  url.searchParams.set("id", videoId);
  url.searchParams.set("key", apiKey);

  let res: Response;
  try {
    res = await fetch(url.toString(), { cache: "no-store", signal: timeoutSignal(signal) });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new YoutubeDataApiError(`YouTube Data API'ye ulaşılamadı (${reason.slice(0, 120)}).`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new YoutubeDataApiError(`YouTube Data API hatası (${res.status}): ${text.slice(0, 200)}`);
  }

  const raw = (await res.json().catch(() => null)) as unknown;
  const data = (raw && typeof raw === "object" ? raw : {}) as {
    items?: {
      id?: string;
      snippet?: {
        title?: string;
        channelTitle?: string;
        thumbnails?: YoutubeThumbnails;
      };
      contentDetails?: { duration?: string };
    }[];
    error?: { message?: string };
  };
  if (data.error) throw new YoutubeDataApiError(data.error.message ?? "YouTube Data API hatası.");

  const item = Array.isArray(data.items) ? data.items[0] : undefined;
  const title = decodeHtmlEntities(item?.snippet?.title ?? "").trim();
  if (!item?.id || !title) return null;

  return {
    id: `youtube-${item.id}`,
    title,
    artist: decodeHtmlEntities(item.snippet?.channelTitle ?? "").trim() || "YouTube",
    album: "YouTube",
    duration: item.contentDetails?.duration ? parseIsoDuration(item.contentDetails.duration) : 0,
    cover: coverOf(item.snippet?.thumbnails),
    source: "youtube",
    videoId: item.id,
    externalUrl: `https://www.youtube.com/watch?v=${item.id}`,
  };
}

/**
 * Turkey's most-popular chart, music category optional: the trending items
 * Discover sprinkles through its feed. One unit of quota a call. Throws with
 * the real reason, so a refused key is shown rather than hidden.
 */
export async function trendingYoutubeWithKey(
  apiKey: string,
  music: boolean,
  signal?: AbortSignal,
): Promise<YoutubeTrack[]> {
  const url = new URL(YOUTUBE_VIDEOS_URL);
  url.searchParams.set("part", "snippet,contentDetails");
  url.searchParams.set("chart", "mostPopular");
  url.searchParams.set("regionCode", "TR");
  url.searchParams.set("maxResults", "24");
  if (music) url.searchParams.set("videoCategoryId", "10");
  url.searchParams.set("key", apiKey);

  const res = await fetch(url.toString(), { cache: "no-store", signal: timeoutSignal(signal) });
  if (!res.ok) throw new Error(`YouTube trend listesi reddedildi (${res.status}).`);
  const data = (await res.json()) as {
    items?: {
      id?: string;
      snippet?: { title?: string; channelTitle?: string; thumbnails?: YoutubeThumbnails };
      contentDetails?: { duration?: string };
    }[];
  };

  const items = Array.isArray(data?.items) ? data.items : [];
  const tracks: YoutubeTrack[] = [];
  for (const item of items) {
    // The chart answers `id` as a plain string, not the search shape's object.
    const videoId = typeof item.id === "string" ? item.id : "";
    const title = decodeHtmlEntities(item.snippet?.title ?? "").trim();
    if (!videoId || !title) continue;
    tracks.push({
      id: `youtube-${videoId}`,
      title,
      artist: decodeHtmlEntities(item.snippet?.channelTitle ?? "").trim() || "YouTube",
      album: "YouTube",
      duration: item.contentDetails?.duration ? parseIsoDuration(item.contentDetails.duration) : 0,
      cover: coverOf(item.snippet?.thumbnails),
      source: "youtube",
      videoId,
      externalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    });
  }
  return tracks;
}
