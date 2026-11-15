import { NextRequest, NextResponse } from "next/server";
import { trendingYoutubeWithKey } from "../../../../lib/youtube-data-api";
import { searchYoutube } from "../../../../lib/youtube-web";

export const dynamic = "force-dynamic";

/** What the keyless road asks for: there is no chart without a key. */
const KEYLESS_QUERY = { music: "Türkiye trend şarkılar", general: "Türkiye trend videolar" };

/**
 * Trending videos for Discover. With a stored key the answer is the Data API's
 * Turkey chart (music category for songs, general for videos); without one, a
 * keyless search stands in. A failing key is reported as it is, never swapped
 * for the keyless road behind the user's back.
 */
export async function GET(request: NextRequest) {
  const apiKey = request.headers.get("x-youtube-api-key")?.trim() ?? "";
  const music = request.nextUrl.searchParams.get("kind") === "music";

  try {
    const tracks = apiKey
      ? await trendingYoutubeWithKey(apiKey, music, request.signal)
      : (await searchYoutube(music ? KEYLESS_QUERY.music : KEYLESS_QUERY.general, undefined, request.signal)).tracks;
    return NextResponse.json({ results: tracks });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`YouTube trending unavailable: ${reason}`);
    return NextResponse.json({ results: [], error: reason.slice(0, 160) }, { status: 502 });
  }
}
