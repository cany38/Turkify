import type { YoutubeTrack } from "./types.ts";

/**
 * YouTube search and video lookup without the Data API.
 *
 * The calls go to InnerTube, the endpoint youtube.com's own web player uses,
 * with the public web client key that ships inside that player's JavaScript.
 * The key is not a secret, is not tied to an account, and carries no daily
 * quota, so Turkify needs no YouTube key at all.
 *
 * The response shape is undocumented and changes without notice, so every
 * field is read defensively: a row whose id or title is missing is dropped
 * instead of throwing, and a changed shape degrades to fewer results rather
 * than a broken page. A network or HTTP failure is a different thing and is
 * thrown, so callers can tell "YouTube is unreachable" from "nothing matched".
 *
 * Server side only.
 */

const INNERTUBE_BASE = "https://www.youtube.com/youtubei/v1";
/** Public web client key; the same one youtube.com sends from the browser. */
const WEB_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const CLIENT_VERSION = "2.20240701.00.00";
const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";
const REQUEST_TIMEOUT_MS = 12_000;
const FALLBACK_COVER = "/covers/demo-01.svg";
/** InnerTube answers about twenty rows a page; a longer video is not a song. */
const MAX_PAGE_TRACKS = 20;
export const MAX_TRACK_SECONDS = 1800;
/** Podcast episodes run long; the podcast road accepts up to six hours. */
export const MAX_PODCAST_SECONDS = 6 * 3600;
/**
 * InnerTube search filter (base64url protobuf) for "uploaded this week" +
 * "sort by view count": the closest keyless stand-in for a trending chart.
 */
const TRENDING_SEARCH_PARAMS = "CAMSBAgDEAE=";
/**
 * InnerTube browse params for the Trending tab's "most popular" view
 * (`44 { 3: "most_popular" }`). Only the forward-compatibility probe in
 * `trendingYoutube` uses it; YouTube currently refuses that feed with HTTP 400.
 */
const TRENDING_BROWSE_PARAMS = "4gIOGgxtb3N0X3BvcHVsYXI=";
/**
 * Broad seeds for the keyless trending search. The view-count sort, not the
 * topic, decides the list, so a few generic words are enough; several are tried
 * so one refused or empty query cannot blank the feed.
 */
const MUSIC_TRENDING_SEEDS = ["müzik", "şarkı", "türkçe müzik"];
const GENERAL_TRENDING_SEEDS = ["gündem", "haber", "trend"];

export class YoutubeWebError extends Error {
  /** HTTP status when the failure was an HTTP answer; undefined for a network fault. */
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "YoutubeWebError";
    this.status = status;
  }
}

type Json = Record<string, unknown>;

/** Which road issued a page cursor. */
export type YoutubePageTokenOwner = "web" | "key";

const WEB_TOKEN_PREFIX = "web:";
const KEY_TOKEN_PREFIX = "key:";

/**
 * Tags a page cursor with the road that issued it.
 *
 * InnerTube's continuation and the Data API's pageToken are different formats
 * and neither accepts the other, yet the search route round-trips a single
 * `youtubePageToken` to whichever road answers next. Tagging the cursor keeps
 * each road to its own: a road handed a foreign cursor starts from the top
 * instead of replaying it.
 */
export function tagYoutubePageToken(owner: YoutubePageTokenOwner, token: string): string {
  return `${owner === "key" ? KEY_TOKEN_PREFIX : WEB_TOKEN_PREFIX}${token}`;
}

/**
 * Reads a tagged cursor. An untagged value counts as InnerTube's own, the shape
 * every cursor had before the tag existed, so old cursors keep working.
 */
export function parseYoutubePageToken(
  value: string | undefined,
): { owner: YoutubePageTokenOwner; token: string } | null {
  if (!value) return null;
  if (value.startsWith(KEY_TOKEN_PREFIX)) {
    return { owner: "key", token: value.slice(KEY_TOKEN_PREFIX.length) };
  }
  if (value.startsWith(WEB_TOKEN_PREFIX)) {
    return { owner: "web", token: value.slice(WEB_TOKEN_PREFIX.length) };
  }
  return { owner: "web", token: value };
}

/**
 * A 400 from a retired or refused InnerTube feed. It is the one failure a
 * trending probe may fall through; every other failure is real and is thrown.
 */
function isRefusedFeed(err: unknown): boolean {
  return err instanceof YoutubeWebError && err.status === 400;
}

/** The market the request is pinned to; both default to Turkey's. */
function clientContext(locale?: { hl?: string; gl?: string }) {
  return {
    client: {
      clientName: "WEB",
      clientVersion: CLIENT_VERSION,
      hl: locale?.hl ?? "tr",
      gl: locale?.gl ?? "TR",
    },
  };
}

async function postJson(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const abort = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const res = await fetch(`${INNERTUBE_BASE}/${path}?key=${WEB_KEY}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": DESKTOP_USER_AGENT,
        "Accept-Language": "tr-TR,tr;q=0.9,en;q=0.6",
      },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: abort,
    });
    if (!res.ok) throw new YoutubeWebError(`YouTube ${res.status} döndürdü.`, res.status);
    const text = await res.text();
    if (!text || !text.trim()) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  } catch (err) {
    if (err instanceof YoutubeWebError) throw err;
    const reason = controller.signal.aborted
      ? "zaman aşımı"
      : err instanceof Error
        ? err.message
        : String(err);
    throw new YoutubeWebError(`YouTube'a ulaşılamadı (${reason.slice(0, 120)}).`);
  } finally {
    clearTimeout(timer);
  }
}

function asObject(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** `simpleText`, or the concatenated `runs`; YouTube alternates between them. */
function textOf(node: unknown): string {
  const obj = asObject(node);
  if (!obj) return "";
  if (typeof obj.simpleText === "string") return obj.simpleText.trim();
  return asArray(obj.runs)
    .map((run) => {
      const item = asObject(run);
      return item && typeof item.text === "string" ? item.text : "";
    })
    .join("")
    .trim();
}

/** "3:45" or "1:02:33" to seconds; 0 when unreadable. */
function durationOf(node: unknown): number {
  const text = textOf(node);
  if (!text) return 0;
  let total = 0;
  for (const part of text.split(":")) {
    const value = Number.parseInt(part.trim(), 10);
    if (!Number.isFinite(value) || value < 0) return 0;
    total = total * 60 + value;
  }
  return total;
}

/**
 * Extracts video duration across evolving YouTube DOM representations:
 * 1. video.lengthText
 * 2. thumbnailOverlays -> thumbnailOverlayTimeStatusRenderer.text
 * 3. video.lengthSeconds
 */
function extractVideoDuration(video: Json): number {
  // 1. Direct lengthText
  let dur = durationOf(video.lengthText);
  if (dur > 0) return dur;

  // 2. thumbnailOverlays
  const overlays = asArray(video.thumbnailOverlays);
  for (const overlay of overlays) {
    const o = asObject(overlay);
    const timeStatus = asObject(o?.thumbnailOverlayTimeStatusRenderer);
    if (timeStatus) {
      dur = durationOf(timeStatus.text);
      if (dur > 0) return dur;
    }
  }

  // 3. lengthSeconds field
  if (video.lengthSeconds !== undefined) {
    const sec = Number.parseInt(String(video.lengthSeconds), 10);
    if (Number.isFinite(sec) && sec > 0) return sec;
  }

  return 0;
}

/** Every `videoRenderer` (or grid row) in the tree, in document order. */
function collectVideos(node: unknown, out: Json[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectVideos(item, out);
    return;
  }
  const obj = asObject(node);
  if (!obj) return;
  const video = asObject(obj.videoRenderer) ?? asObject(obj.gridVideoRenderer);
  if (video) out.push(video);
  for (const value of Object.values(obj)) collectVideos(value, out);
}

/** The first continuation token in the tree; the last page carries none. */
function firstContinuation(node: unknown): string | undefined {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = firstContinuation(item);
      if (found) return found;
    }
    return undefined;
  }
  const obj = asObject(node);
  if (!obj) return undefined;
  const command = asObject(obj.continuationCommand);
  if (command && typeof command.token === "string" && command.token) return command.token;
  for (const value of Object.values(obj)) {
    const found = firstContinuation(value);
    if (found) return found;
  }
  return undefined;
}

/** Cover URLs, smallest first, as the renderer lists them. */
function thumbnailsOf(node: unknown): string[] {
  const list = asArray(asObject(node)?.thumbnails);
  return list
    .map((item) => {
      const entry = asObject(item);
      return entry && typeof entry.url === "string" ? entry.url : "";
    })
    .filter(Boolean);
}

/** Live broadcasts carry a live badge or LIVE thumbnail overlay and never play cleanly as tracks. */
function isLiveVideo(video: Json): boolean {
  for (const badge of asArray(video.badges)) {
    const renderer = asObject(asObject(badge)?.metadataBadgeRenderer);
    if (renderer?.style === "BADGE_STYLE_TYPE_LIVE_NOW") return true;
  }
  for (const overlay of asArray(video.thumbnailOverlays)) {
    const renderer = asObject(asObject(overlay)?.thumbnailOverlayTimeStatusRenderer);
    if (!renderer) continue;
    if (renderer.style === "LIVE") return true;
    const text = textOf(renderer.text).toUpperCase();
    if (text === "LIVE" || text === "CANLI") return true;
  }
  return false;
}

/** A `videoRenderer` to the search-result shape; null for anything unusable. */
function mapVideo(video: Json, podcast: boolean): YoutubeTrack | null {
  const videoId = typeof video.videoId === "string" ? video.videoId : "";
  const title = textOf(video.title);
  if (!videoId || !title || isLiveVideo(video)) return null;

  const duration = extractVideoDuration(video);
  // The music road skips long uploads; the podcast road keeps them.
  // Tracks with duration 0 are not dropped, only excessively long tracks are skipped.
  const maxSeconds = podcast ? MAX_PODCAST_SECONDS : MAX_TRACK_SECONDS;
  if (duration > 0 && duration > maxSeconds) return null;

  const artist =
    textOf(video.ownerText) || textOf(video.longBylineText) || textOf(video.shortBylineText) || "YouTube";
  const covers = thumbnailsOf(video.thumbnail);

  return {
    id: `youtube-${videoId}`,
    title,
    artist,
    album: "YouTube",
    duration,
    cover: covers.at(-1) ?? FALLBACK_COVER,
    source: "youtube",
    videoId,
    externalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    ...(podcast ? { podcast: true } : {}),
  };
}

/** Maps every usable `videoRenderer` in a payload, de-duplicated, capped. */
function tracksFromPayload(payload: unknown, podcast: boolean): YoutubeTrack[] {
  if (!payload || typeof payload !== "object") return [];
  const videos: Json[] = [];
  collectVideos(payload, videos);

  const tracks: YoutubeTrack[] = [];
  const seen = new Set<string>();
  for (const video of videos) {
    const track = mapVideo(video, podcast);
    if (!track || seen.has(track.id)) continue;
    seen.add(track.id);
    tracks.push(track);
    if (tracks.length >= MAX_PAGE_TRACKS) break;
  }
  return tracks;
}

export interface YoutubeWebSearchPage {
  tracks: YoutubeTrack[];
  /** InnerTube's own cursor, tagged `web:`; undefined once the results run out. */
  nextToken?: string;
}

/**
 * One page of YouTube search, ranked as youtube.com ranks it.
 *
 * `continuation` carries InnerTube's cursor for the next page; without it the
 * query starts from the top. A page that yields no usable row also yields no
 * cursor, so a shape change cannot loop the client forever.
 *
 * A cursor tagged for another road (the Data API's `key:`) cannot continue an
 * InnerTube search, so it answers empty instead of replaying it; the search
 * route then hands that cursor to the key road.
 *
 * A network or HTTP failure is thrown, not swallowed: the routes show it as a
 * warning instead of pretending the query found nothing.
 */
export async function searchYoutube(
  query: string,
  continuation?: string,
  signal?: AbortSignal,
  options?: { podcast?: boolean },
): Promise<YoutubeWebSearchPage> {
  const term = query.trim();
  const cursor = parseYoutubePageToken(continuation);
  if (cursor && cursor.owner !== "web") return { tracks: [] };
  const webCursor = cursor?.token;
  if (!term && !webCursor) return { tracks: [] };
  const podcast = options?.podcast === true;

  const payload = await postJson(
    "search",
    webCursor ? { context: clientContext(), continuation: webCursor } : { context: clientContext(), query: term },
    signal,
  );

  const tracks = tracksFromPayload(payload, podcast);
  const next = tracks.length > 0 ? firstContinuation(payload) : undefined;
  return { tracks, nextToken: next ? tagYoutubePageToken("web", next) : undefined };
}

/**
 * Turkey's trending videos without a key.
 *
 * YouTube retired its dedicated Trending feed (`browseId: FEtrending`) in 2025:
 * the WEB, MWEB and TVHTML5 clients all answer HTTP 400 for it now, with or
 * without the "most popular" params, so that road is a forward-compatibility
 * probe only. The source that still works is InnerTube's own search sorted by
 * view count and limited to the last week — the filter the site's "This week" +
 * "Sort by view count" chips apply — pinned to Turkey with `gl: TR` / `hl: tr`.
 * Each seed is broad, so the sort rather than the topic decides the list.
 *
 * Only the retired feed's 400 is treated as expected; a real network or HTTP
 * failure is thrown, never silently turned into an empty feed.
 */
export async function trendingYoutube(music: boolean, signal?: AbortSignal): Promise<YoutubeTrack[]> {
  // 1) The dedicated Trending feed, kept for forward compatibility. It is
  //    retired today (verified HTTP 400), so this step normally falls straight
  //    through; any other failure is real and is reported.
  try {
    const chart = await postJson(
      "browse",
      { context: clientContext(), browseId: "FEtrending", params: TRENDING_BROWSE_PARAMS },
      signal,
    );
    const chartTracks = tracksFromPayload(chart, false);
    if (chartTracks.length > 0) return chartTracks;
  } catch (err) {
    if (signal?.aborted) throw err;
    if (!isRefusedFeed(err)) throw err;
  }

  // 2) The source that works today: "most viewed this week" search. The sort,
  //    not the topic, decides the list, so each seed is a generic word and the
  //    seeds are tried in turn until one answers.
  const seeds = music ? MUSIC_TRENDING_SEEDS : GENERAL_TRENDING_SEEDS;
  for (const seed of seeds) {
    try {
      const payload = await postJson(
        "search",
        { context: clientContext({ hl: "tr", gl: "TR" }), query: seed, params: TRENDING_SEARCH_PARAMS },
        signal,
      );
      const tracks = tracksFromPayload(payload, false);
      if (tracks.length > 0) return tracks;
    } catch (err) {
      if (signal?.aborted) throw err;
      // A refused filter (400) is expected; anything else is a real failure.
      if (!isRefusedFeed(err)) throw err;
    }
  }

  // 3) Last resort: the same broad seeds with no filter, in case the params
  //    blob is ever refused. A failure here is thrown, not swallowed.
  for (const seed of seeds) {
    const page = await searchYoutube(seed, undefined, signal);
    if (page.tracks.length > 0) return page.tracks;
  }
  return [];
}

/** One video's metadata through the player endpoint; null when unplayable. */
export async function lookupYoutubeVideo(
  videoId: string,
  signal?: AbortSignal,
): Promise<YoutubeTrack | null> {
  const id = videoId.trim();
  if (!id) return null;

  // As in searchYoutube, a network or HTTP failure is thrown; only a missing
  // video or a changed shape comes back as null.
  const payload = await postJson(
    "player",
    { context: clientContext(), videoId: id, contentCheckOk: true, racyCheckOk: true },
    signal,
  );
  const root = asObject(payload);
  // The player endpoint reports UNPLAYABLE for many videos that still carry
  // full metadata: it wants a signature and a PO token for the stream itself,
  // which yt-dlp supplies at playback time. Only a missing videoDetails means
  // "no such video", so playabilityStatus is not a reason to drop the row.
  const details = asObject(root?.videoDetails);
  if (!details) return null;

  const title = typeof details.title === "string" ? details.title.trim() : "";
  if (!title) return null;

  const artist = typeof details.author === "string" && details.author.trim() ? details.author.trim() : "YouTube";
  const seconds = Number.parseInt(String(details.lengthSeconds ?? "0"), 10);
  const duration = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const covers = thumbnailsOf(details.thumbnail);

  return {
    id: `youtube-${id}`,
    title,
    artist,
    album: "YouTube",
    duration,
    cover: covers.at(-1) ?? FALLBACK_COVER,
    source: "youtube",
    videoId: id,
    externalUrl: `https://www.youtube.com/watch?v=${id}`,
  };
}
