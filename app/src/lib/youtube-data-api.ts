import type { YoutubeTrack } from "./types";
import { decodeHtmlEntities } from "./html-entities";
import { searchYoutube, lookupYoutubeVideo, trendingYoutube, tagYoutubePageToken, parseYoutubePageToken, MAX_TRACK_SECONDS, MAX_PODCAST_SECONDS } from "./youtube-web";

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
 * When quota is exhausted (403 Quota Exceeded), calls automatically fall back to InnerTube.
 *
 * Server side only.
 */

const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
const YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";
/** A hung Google endpoint must not hold the search route (and its spinner) open. */
const YOUTUBE_TIMEOUT_MS = 10_000;
const FALLBACK_COVER = "/covers/demo-01.svg";

export class YoutubeDataApiError extends Error {}

export class YoutubeQuotaExceededError extends YoutubeDataApiError {
  constructor(message = "YouTube Data API kotası aşıldı.") {
    super(message);
    this.name = "YoutubeQuotaExceededError";
  }
}

export function isQuotaExceeded(err: unknown): boolean {
  if (err instanceof YoutubeQuotaExceededError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  // Only a quota marker counts. A bare "403" is not enough: it can be a video
  // id, a URL or an unrelated refusal, and mistaking it for quota would hide
  // the real error behind a keyless retry.
  return (
    /quota\s*exceeded|exceeded.*quota|dailyLimitExceeded|rateLimitExceeded/i.test(msg) ||
    /403.*quota/i.test(msg) ||
    /quota.*403/i.test(msg)
  );
}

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
    liveBroadcastContent?: string;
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

/** A refused key is a real error; keep the status and Google's reason visible. */
function describeHttpFailure(action: string, status: number, body: string): string {
  let detail = "";
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string; errors?: Array<{ reason?: string }> };
    };
    const reasons = (parsed.error?.errors ?? [])
      .map((entry) => entry.reason)
      .filter(Boolean)
      .join(", ");
    detail = reasons || parsed.error?.message || "";
  } catch {
    // A non-JSON body leaves the status as the useful part.
  }
  return `YouTube Data API ${action} (${status})${detail ? `: ${detail.slice(0, 160)}` : ""}.`;
}

/**
 * The key really is out of quota, but the keyless retry failed too. Keep the
 * quota classification so the route can still show the reset band instead of
 * reporting a generic provider failure.
 */
function quotaFallbackFailure(cause: unknown): YoutubeQuotaExceededError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new YoutubeQuotaExceededError(
    `YouTube Data API kotası aşıldı; anahtarsız yol da başarısız (${reason.slice(0, 120)}).`,
  );
}

function mapSearchItem(item: YoutubeSearchItem, duration: number, podcast: boolean): YoutubeTrack | null {
  const videoId = item.id?.videoId;
  const title = decodeHtmlEntities(item.snippet?.title ?? "").trim();
  if (!videoId || !title) return null;
  // A live broadcast has no fixed length and does not play back like a song.
  if (item.snippet?.liveBroadcastContent === "live") return null;
  const maxSeconds = podcast ? MAX_PODCAST_SECONDS : MAX_TRACK_SECONDS;
  if (duration > 0 && duration > maxSeconds) return null;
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
    const text = await res.text().catch(() => "");
    if (!text || !text.trim()) return durations;
    let data: {
      items?: { id?: string; contentDetails?: { duration?: string } }[];
    };
    try {
      data = JSON.parse(text);
    } catch {
      return durations;
    }
    const items = Array.isArray(data?.items) ? data.items : [];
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
  /**
   * The Data API's own cursor, tagged `key:`; undefined on the last page. When
   * the keyless road answered instead (`fellBackToWeb`), it is that road's
   * `web:`-tagged cursor, so the search route can round-trip one field safely.
   */
  nextToken?: string;
  fellBackToWeb?: boolean;
  /** True when the key's quota was the reason the keyless road answered. */
  quotaExceeded?: boolean;
}

/**
 * One page of search through the Data API.
 *
 * If the quota is exceeded (HTTP 403 / quotaExceeded), automatically falls back
 * to InnerTube's keyless search so search keeps answering.
 *
 * The two roads issue different cursors, so only a `key:`-tagged `pageToken`
 * continues this search; a `web:` cursor (the keyless road answered the last
 * page) starts this road from the top instead of being replayed.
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
  const cursor = parseYoutubePageToken(pageToken);
  const keyCursor = cursor?.owner === "key" ? cursor.token : undefined;
  // Only a keyless cursor may continue the keyless fallback; a Data API cursor
  // must never be handed to InnerTube (and vice versa).
  const webCursor = cursor?.owner === "web" ? pageToken : undefined;
  const url = new URL(YOUTUBE_SEARCH_URL);
  url.searchParams.set("part", "snippet");
  url.searchParams.set("q", query);
  url.searchParams.set("type", "video");
  url.searchParams.set("maxResults", String(limit));
  // The music road restricts to the Music category; the podcast road must
  // not, or talk shows and interviews would never surface.
  if (!podcast) url.searchParams.set("videoCategoryId", "10");
  url.searchParams.set("key", apiKey);
  if (keyCursor) url.searchParams.set("pageToken", keyCursor);

  let res: Response;
  try {
    res = await fetch(url.toString(), { cache: "no-store", signal: timeoutSignal(signal) });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new YoutubeDataApiError(`YouTube Data API'ye ulaşılamadı (${reason.slice(0, 120)}).`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (isQuotaExceeded(text)) {
      console.warn("YouTube Data API v3 quota exceeded. Falling back to InnerTube.");
      try {
        const webPage = await searchYoutube(query, webCursor, signal, options);
        return { tracks: webPage.tracks, nextToken: webPage.nextToken, fellBackToWeb: true, quotaExceeded: true };
      } catch (err) {
        throw quotaFallbackFailure(err);
      }
    }
    // A refused key (keyInvalid, accessNotConfigured, ipRefererBlocked, 5xx)
    // must stay an error. Retrying keyless here used to hide it behind an
    // empty successful page and a false "backup key answered" state.
    throw new YoutubeDataApiError(describeHttpFailure("araması reddedildi", res.status, text));
  }

  const text = await res.text().catch(() => "");
  if (!text || !text.trim()) {
    try {
      const webPage = await searchYoutube(query, webCursor, signal, options);
      return { tracks: webPage.tracks, nextToken: webPage.nextToken, fellBackToWeb: true };
    } catch {
      return { tracks: [] };
    }
  }

  let data: {
    items?: YoutubeSearchItem[];
    error?: { message?: string; errors?: Array<{ reason?: string }> };
    nextPageToken?: string;
  };
  try {
    data = JSON.parse(text);
  } catch {
    return { tracks: [] };
  }
  if (data.error) {
    const reasons = (data.error.errors ?? []).map((e) => e.reason).join(" ");
    const quotaText = `${data.error.message ?? ""} ${reasons}`;
    if (isQuotaExceeded(quotaText)) {
      console.warn("YouTube Data API quotaExceeded in payload. Falling back to InnerTube.");
      try {
        const webPage = await searchYoutube(query, webCursor, signal, options);
        return { tracks: webPage.tracks, nextToken: webPage.nextToken, fellBackToWeb: true, quotaExceeded: true };
      } catch (err) {
        throw quotaFallbackFailure(err);
      }
    }
    throw new YoutubeDataApiError(data.error.message ?? "YouTube Data API hatası.");
  }

  const items = Array.isArray(data?.items) ? data.items : [];
  const ids = items.map((item) => item.id?.videoId).filter((id): id is string => Boolean(id));
  const durations = await durationsOf(ids, apiKey, signal);

  const tracks: YoutubeTrack[] = [];
  for (const item of items) {
    const track = mapSearchItem(item, durations.get(item.id?.videoId ?? "") ?? 0, podcast);
    if (track) tracks.push(track);
  }
  return { tracks, nextToken: data.nextPageToken ? tagYoutubePageToken("key", data.nextPageToken) : undefined };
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
    if (isQuotaExceeded(text)) {
      console.warn("YouTube Data API quota exceeded on lookup. Falling back to InnerTube.");
      return await lookupYoutubeVideo(videoId, signal);
    }
    // A 403 is not automatically quota: accessNotConfigured, ipRefererBlocked
    // and forbidden are key problems and must not be hidden behind a keyless
    // retry (or a misleading 404 in the link route).
    throw new YoutubeDataApiError(describeHttpFailure("video sorgusu reddedildi", res.status, text));
  }

  const text = await res.text().catch(() => "");
  if (!text || !text.trim()) {
    return await lookupYoutubeVideo(videoId, signal);
  }

  let data: {
    items?: {
      id?: string;
      snippet?: {
        title?: string;
        channelTitle?: string;
        thumbnails?: YoutubeThumbnails;
      };
      contentDetails?: { duration?: string };
    }[];
    error?: { message?: string; errors?: Array<{ reason?: string }> };
  };
  try {
    data = JSON.parse(text);
  } catch {
    return await lookupYoutubeVideo(videoId, signal);
  }
  if (data.error) {
    const reasons = (data.error.errors ?? []).map((e) => e.reason).join(" ");
    const quotaText = `${data.error.message ?? ""} ${reasons}`;
    if (isQuotaExceeded(quotaText)) {
      console.warn("YouTube Data API quotaExceeded in lookup payload. Falling back to InnerTube.");
      return await lookupYoutubeVideo(videoId, signal);
    }
    throw new YoutubeDataApiError(data.error.message ?? "YouTube Data API hatası.");
  }

  const item = Array.isArray(data?.items) ? data.items[0] : undefined;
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
 * Discover sprinkles through its feed. One unit of quota a call.
 *
 * A refused key is shown rather than hidden, except for quota: a 403/quota
 * answer falls back to the keyless InnerTube trending road, so a spent key
 * never blanks the feed.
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

  let res: Response;
  try {
    res = await fetch(url.toString(), { cache: "no-store", signal: timeoutSignal(signal) });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new YoutubeDataApiError(`YouTube trend listesine ulaşılamadı (${reason.slice(0, 120)}).`);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    if (isQuotaExceeded(body)) {
      // Quota exceeded: the chart needs a key, so fall back to the keyless
      // trending road rather than failing the feed.
      console.warn("YouTube Data API v3 trend quota exceeded. Falling back to InnerTube.");
      return await trendingYoutube(music, signal);
    }
    throw new YoutubeDataApiError(`YouTube trend listesi reddedildi (${res.status}).`);
  }

  const text = await res.text().catch(() => "");
  if (!text || !text.trim()) return [];

  let data: {
    items?: {
      id?: string;
      snippet?: {
        title?: string;
        channelTitle?: string;
        liveBroadcastContent?: string;
        thumbnails?: YoutubeThumbnails;
      };
      contentDetails?: { duration?: string };
    }[];
    error?: { message?: string; errors?: Array<{ reason?: string }> };
  };
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (data.error) {
    const reasons = (data.error.errors ?? []).map((e) => e.reason).join(" ");
    const quotaText = `${data.error.message ?? ""} ${reasons}`;
    if (isQuotaExceeded(quotaText)) {
      console.warn("YouTube Data API trend quotaExceeded in payload. Falling back to InnerTube.");
      return await trendingYoutube(music, signal);
    }
    throw new YoutubeDataApiError(data.error.message ?? "YouTube Data API hatası.");
  }

  const items = Array.isArray(data?.items) ? data.items : [];
  const tracks: YoutubeTrack[] = [];
  for (const item of items) {
    // The chart answers `id` as a plain string, not the search shape's object.
    const videoId = typeof item.id === "string" ? item.id : "";
    const title = decodeHtmlEntities(item.snippet?.title ?? "").trim();
    if (!videoId || !title) continue;
    // Keep the same invariant as the keyless trending road and Data API
    // search: no live broadcasts and no uploads longer than a song.
    if (item.snippet?.liveBroadcastContent === "live") continue;
    const duration = item.contentDetails?.duration ? parseIsoDuration(item.contentDetails.duration) : 0;
    if (duration > 0 && duration > MAX_TRACK_SECONDS) continue;
    tracks.push({
      id: `youtube-${videoId}`,
      title,
      artist: decodeHtmlEntities(item.snippet?.channelTitle ?? "").trim() || "YouTube",
      album: "YouTube",
      duration,
      cover: coverOf(item.snippet?.thumbnails),
      source: "youtube",
      videoId,
      externalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    });
  }
  return tracks;
}
