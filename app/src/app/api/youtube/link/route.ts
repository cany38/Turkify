import { NextRequest, NextResponse } from "next/server";
import type { YoutubeTrack } from "../../../../lib/types";
import { decodeHtmlEntities } from "../../../../lib/html-entities";
import { parseYoutubeVideoId } from "../../../../lib/youtube-link";

/** A hung Google endpoint must not hold the link check open. */
const YOUTUBE_TIMEOUT_MS = 10_000;

export const dynamic = "force-dynamic";
const YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";
function parseIsoDurationToSeconds(iso: string): number { const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/); if (!match) return 0; return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0); }
interface YoutubeVideoItem { id: string; snippet?: { title?: string; channelTitle?: string; thumbnails?: { high?: { url?: string }; medium?: { url?: string }; default?: { url?: string } } }; contentDetails?: { duration?: string } }
function mapVideo(item: YoutubeVideoItem): YoutubeTrack { const snippet = item.snippet ?? {}; return { id: `youtube-${item.id}`, title: decodeHtmlEntities(snippet.title ?? "YouTube video"), artist: decodeHtmlEntities(snippet.channelTitle ?? "YouTube"), album: "YouTube", duration: parseIsoDurationToSeconds(item.contentDetails?.duration ?? ""), cover: snippet.thumbnails?.high?.url ?? snippet.thumbnails?.medium?.url ?? snippet.thumbnails?.default?.url ?? "/covers/demo-01.svg", source: "youtube", videoId: item.id, externalUrl: `https://www.youtube.com/watch?v=${item.id}` }; }
function error(status: number, code: string) { return NextResponse.json({ code }, { status }); }
export async function GET(request: NextRequest) { const videoId = parseYoutubeVideoId(request.nextUrl.searchParams.get("url") ?? ""); if (!videoId) return error(400, "YOUTUBE_LINK_INVALID"); const apiKey = request.headers.get("x-youtube-api-key")?.trim() || process.env.YOUTUBE_API_KEY || ""; if (!apiKey) return error(503, "YOUTUBE_API_KEY_MISSING"); const url = new URL(YOUTUBE_VIDEOS_URL); url.searchParams.set("part", "snippet,contentDetails"); url.searchParams.set("id", videoId); url.searchParams.set("key", apiKey); let response: Response; try { response = await fetch(url.toString(), { cache: "no-store", signal: AbortSignal.any([request.signal, AbortSignal.timeout(YOUTUBE_TIMEOUT_MS)]) }); } catch { return error(502, "YOUTUBE_LINK_UNAVAILABLE"); } if (!response.ok) { return error(response.status, response.status === 429 ? "YOUTUBE_LINK_QUOTA_EXCEEDED" : "YOUTUBE_LINK_UNAVAILABLE"); } const data = await response.json() as { items?: YoutubeVideoItem[] }; const item = data.items?.[0]; if (!item) return error(404, "YOUTUBE_LINK_NOT_FOUND"); return NextResponse.json({ track: mapVideo(item) }); }
