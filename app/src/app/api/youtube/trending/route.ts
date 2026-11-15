import { NextRequest, NextResponse } from "next/server";
import { trendingYoutubeWithKey } from "../../../../lib/youtube-data-api";
import { trendingYoutube } from "../../../../lib/youtube-web";

export const dynamic = "force-dynamic";

/**
 * Trending videos for Discover. With a stored key the answer is the Data API's
 * Turkey chart (music category for songs, general for videos); without one the
 * keyless InnerTube road stands in (see `trendingYoutube`). A key that fails
 * for any other reason is reported as it is; only a spent quota falls back to
 * the keyless road.
 */
export async function GET(request: NextRequest) {
  const apiKey = request.headers.get("x-youtube-api-key")?.trim() ?? "";
  const music = request.nextUrl.searchParams.get("kind") === "music";

  try {
    const tracks = apiKey
      ? await trendingYoutubeWithKey(apiKey, music, request.signal)
      : await trendingYoutube(music, request.signal);
    return NextResponse.json({ results: tracks });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`YouTube trending unavailable: ${reason}`);
    return NextResponse.json({ results: [], error: reason.slice(0, 160) }, { status: 502 });
  }
}
