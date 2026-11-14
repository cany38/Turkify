import type { YoutubeTrack } from "./types";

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
 * than a broken page.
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
const MAX_TRACK_SECONDS = 3600;
/** Podcast episodes run long; the podcast road accepts up to six hours. */
const MAX_PODCAST_SECONDS = 6 * 3600;

export class YoutubeWebError extends Error {}

type Json = Record<string, unknown>;

function clientContext() {
  return {
    client: {
      clientName: "WEB",
      clientVersion: CLIENT_VERSION,
      hl: "tr",
      gl: "TR",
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
    if (!res.ok) throw new YoutubeWebError(`YouTube ${res.status} döndürdü.`);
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

/** Every `videoRenderer` in the tree, in document order. */
function collectVideos(node: unknown, out: Json[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectVideos(item, out);
    return;
  }
  const obj = asObject(node);
  if (!obj) return;
  const video = asObject(obj.videoRenderer);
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

/** A `videoRenderer` to the search-result shape; null for anything unusable. */
function mapVideo(video: Json, podcast: boolean): YoutubeTrack | null {
  const videoId = typeof video.videoId === "string" ? video.videoId : "";
  const title = textOf(video.title);
  if (!videoId || !title) return null;

  const duration = extractVideoDuration(video);
  // The music road skips long uploads; the podcast road keeps them.
  // Tracks with duration 0 are not dropped, only excessively long tracks are skipped.
  const maxSeconds = podcast ? MAX_PODCAST_SECONDS : MAX_TRACK_SECONDS;
  if (duration > 0 && duration > maxSeconds) return null;

  const artist = textOf(video.ownerText) || textOf(video.longBylineText) || "YouTube";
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

export interface YoutubeSearchPage {
  tracks: YoutubeTrack[];
  /** InnerTube's own cursor; undefined once the results run out. */
  nextToken?: string;
}

/**
 * One page of YouTube search, ranked as youtube.com ranks it.
 *
 * `continuation` carries InnerTube's cursor for the next page; without it the
 * query starts from the top. A page that yields no usable row also yields no
 * cursor, so a shape change cannot loop the client forever.
 */
export async function searchYoutube(
  query: string,
  continuation?: string,
  signal?: AbortSignal,
  options?: { podcast?: boolean },
): Promise<YoutubeSearchPage> {
  const term = query.trim();
  if (!term && !continuation) return { tracks: [] };
  const podcast = options?.podcast === true;

  try {
    const payload = await postJson(
      "search",
      continuation ? { context: clientContext(), continuation } : { context: clientContext(), query: term },
      signal,
    );

    if (!payload || typeof payload !== "object") {
      return { tracks: [] };
    }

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

    return { tracks, nextToken: tracks.length > 0 ? firstContinuation(payload) : undefined };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { tracks: [] };
  }
}

/** One video's metadata through the player endpoint; null when unplayable. */
export async function lookupYoutubeVideo(
  videoId: string,
  signal?: AbortSignal,
): Promise<YoutubeTrack | null> {
  const id = videoId.trim();
  if (!id) return null;

  try {
    const payload = await postJson(
      "player",
      { context: clientContext(), videoId: id, contentCheckOk: true, racyCheckOk: true },
      signal,
    );
    if (!payload || typeof payload !== "object") return null;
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
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}
