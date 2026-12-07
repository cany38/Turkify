import { NextRequest, NextResponse } from "next/server.js";
import { isYoutubeVideoId } from "../../../../lib/pwa-youtube.ts";
import { searchYoutube } from "../../../../lib/youtube-web.ts";

export const dynamic = "force-dynamic";

const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
const YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";

function isoDurationSeconds(value: string): number {
  const match = value.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return 0;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

/** Closest duration wins; an unknown target duration keeps the best-ranked row. */
function closestByDuration<T extends { duration: number }>(rows: T[], duration: number): T | undefined {
  const first = rows[0];
  if (!first) return undefined;
  if (duration <= 0) return first;
  let best = first;
  let bestGap = Math.abs(first.duration - duration);
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const gap = Math.abs(row.duration - duration);
    if (gap < bestGap) {
      best = row;
      bestGap = gap;
    }
  }
  return best;
}

/**
 * The key road: YouTube Data API v3.
 *
 * Only dialled when a key is stored. A failure here returns null so the caller
 * can fall through to the keyless road instead of ending the request.
 */
async function resolveWithKey(
  title: string,
  artist: string,
  duration: number,
  apiKey: string,
): Promise<string | null> {
  const searchUrl = new URL(YOUTUBE_SEARCH_URL);
  searchUrl.searchParams.set("part", "snippet");
  searchUrl.searchParams.set("q", `${title} ${artist} official audio`);
  searchUrl.searchParams.set("type", "video");
  searchUrl.searchParams.set("videoCategoryId", "10");
  searchUrl.searchParams.set("maxResults", "5");
  searchUrl.searchParams.set("key", apiKey);

  const searchResponse = await fetch(searchUrl, { cache: "no-store" });
  if (!searchResponse.ok) return null;
  const searchBody = await searchResponse.json() as { items?: { id?: { videoId?: unknown } }[] };
  const ids = (searchBody.items ?? [])
    .map((item) => item.id?.videoId)
    .filter(isYoutubeVideoId);
  if (ids.length === 0) return null;
  if (ids.length === 1 || duration <= 0) return ids[0];

  const videosUrl = new URL(YOUTUBE_VIDEOS_URL);
  videosUrl.searchParams.set("part", "contentDetails");
  videosUrl.searchParams.set("id", ids.join(","));
  videosUrl.searchParams.set("key", apiKey);
  const videosResponse = await fetch(videosUrl, { cache: "no-store" });
  if (!videosResponse.ok) return ids[0];
  const videosBody = await videosResponse.json() as {
    items?: { id?: unknown; contentDetails?: { duration?: unknown } }[];
  };
  const candidates = (videosBody.items ?? []).flatMap((item) => {
    if (!isYoutubeVideoId(item.id) || typeof item.contentDetails?.duration !== "string") return [];
    return [{ id: item.id, duration: isoDurationSeconds(item.contentDetails.duration) }];
  });
  return closestByDuration(candidates, duration)?.id ?? ids[0];
}

/**
 * The keyless road: InnerTube search, the same engine the search page already
 * dials, so no key is stored and no quota is spent. This is what makes a
 * Spotify row playable on a phone with nothing configured.
 *
 * A network failure is thrown, not swallowed, so the caller can tell "no match"
 * apart from "the road is down".
 */
async function resolveKeyless(
  title: string,
  artist: string,
  duration: number,
  signal: AbortSignal,
): Promise<string | null> {
  const page = await searchYoutube(`${title} ${artist} official audio`, undefined, signal);
  const candidates = page.tracks.filter((track) => isYoutubeVideoId(track.videoId));
  return closestByDuration(candidates, duration)?.videoId ?? null;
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

  // A stored key is a backup road, not a requirement: the keyless road stands
  // alone when none is configured, and a key failure falls through to it.
  const headerKey = request.headers.get("x-youtube-api-key")?.trim() ?? "";
  const apiKey = headerKey || (process.env.TURKIFY_PWA_HOSTS ? "" : process.env.YOUTUBE_API_KEY || "");

  if (apiKey) {
    try {
      const withKey = await resolveWithKey(title, artist, duration, apiKey);
      if (withKey) {
        return NextResponse.json({ videoId: withKey }, { headers: { "Cache-Control": "no-store" } });
      }
    } catch {
      // The key road threw; the keyless road below is the answer.
    }
  }

  try {
    const keyless = await resolveKeyless(title, artist, duration, request.signal);
    if (keyless) {
      return NextResponse.json({ videoId: keyless }, { headers: { "Cache-Control": "no-store" } });
    }
  } catch {
    if (request.signal.aborted) return new NextResponse(null, { status: 499 });
    return NextResponse.json({ error: "YouTube eslestirme servisine ulasilamadi." }, { status: 502 });
  }

  return NextResponse.json({ error: "YouTube eslesmesi bulunamadi." }, { status: 404 });
}
