import { NextRequest, NextResponse } from "next/server";
import { isYoutubeVideoId } from "../../../../lib/pwa-youtube";

export const dynamic = "force-dynamic";

const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
const YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";

function isoDurationSeconds(value: string): number {
  const match = value.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return 0;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Gecersiz istek govdesi." }, { status: 400 });
  }
  const input = body as { title?: unknown; artist?: unknown; duration?: unknown };
  const title = typeof input?.title === "string" ? input.title.trim().slice(0, 160) : "";
  const artist = typeof input?.artist === "string" ? input.artist.trim().slice(0, 160) : "";
  const duration = typeof input?.duration === "number" && Number.isFinite(input.duration)
    ? Math.max(0, Math.round(input.duration))
    : 0;
  if (!title || !artist) {
    return NextResponse.json({ error: "Parca adi ve sanatci gerekli." }, { status: 400 });
  }

  const headerKey = request.headers.get("x-youtube-api-key")?.trim() ?? "";
  const apiKey = headerKey || process.env.YOUTUBE_API_KEY || "";
  if (!apiKey) {
    return NextResponse.json({ error: "YouTube API anahtari yapilandirilmamis." }, { status: 503 });
  }

  const searchUrl = new URL(YOUTUBE_SEARCH_URL);
  searchUrl.searchParams.set("part", "snippet");
  searchUrl.searchParams.set("q", `${title} ${artist} official audio`);
  searchUrl.searchParams.set("type", "video");
  searchUrl.searchParams.set("videoCategoryId", "10");
  searchUrl.searchParams.set("maxResults", "5");
  searchUrl.searchParams.set("key", apiKey);

  try {
    const searchResponse = await fetch(searchUrl, { cache: "no-store" });
    if (!searchResponse.ok) {
      return NextResponse.json({ error: `YouTube eslestirme hatasi (${searchResponse.status}).` }, { status: 502 });
    }
    const searchBody = await searchResponse.json() as { items?: { id?: { videoId?: unknown } }[] };
    const ids = (searchBody.items ?? [])
      .map((item) => item.id?.videoId)
      .filter(isYoutubeVideoId);
    if (ids.length === 0) {
      return NextResponse.json({ error: "YouTube eslesmesi bulunamadi." }, { status: 404 });
    }

    let selected = ids[0];
    if (duration > 0 && ids.length > 1) {
      const videosUrl = new URL(YOUTUBE_VIDEOS_URL);
      videosUrl.searchParams.set("part", "contentDetails");
      videosUrl.searchParams.set("id", ids.join(","));
      videosUrl.searchParams.set("key", apiKey);
      const videosResponse = await fetch(videosUrl, { cache: "no-store" });
      if (videosResponse.ok) {
        const videosBody = await videosResponse.json() as {
          items?: { id?: unknown; contentDetails?: { duration?: unknown } }[];
        };
        const candidates = (videosBody.items ?? []).flatMap((item) => {
          if (!isYoutubeVideoId(item.id) || typeof item.contentDetails?.duration !== "string") return [];
          return [{ id: item.id, difference: Math.abs(isoDurationSeconds(item.contentDetails.duration) - duration) }];
        });
        candidates.sort((a, b) => a.difference - b.difference);
        selected = candidates[0]?.id ?? selected;
      }
    }
    return NextResponse.json({ videoId: selected }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "YouTube eslestirme servisine ulasilamadi." }, { status: 502 });
  }
}
