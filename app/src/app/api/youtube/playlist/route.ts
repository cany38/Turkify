import { NextRequest, NextResponse } from "next/server";
import {
  extractYoutubePlaylistId,
  fetchYoutubePlaylist,
  mapFetchedYoutubeTracks,
} from "../../../../lib/youtube-playlist-source";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as { url?: string; podcast?: boolean } | null;
  const id = typeof body?.url === "string" ? extractYoutubePlaylistId(body.url) : null;
  if (!id) {
    return NextResponse.json(
      { error: "Geçerli bir YouTube playlist bağlantısı yapıştır." },
      { status: 400 },
    );
  }
  try {
    // The list reads via yt-dlp; no user key needed, and the script pages
    // internally.
    const fetched = await fetchYoutubePlaylist(id);
    const tracks = mapFetchedYoutubeTracks(fetched.tracks, fetched.cover, body?.podcast === true);
    const skipped = fetched.tracks.length - tracks.length;
    return NextResponse.json({
      id,
      name: fetched.name || "YouTube playlist",
      cover: fetched.cover || undefined,
      tracks,
      skipped,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "YouTube playlist okunamadı.";
    // A missing list and a list that could not be reached right now look
    // similar in yt-dlp's wording. Only a clear "not there" is a 404: a rate
    // limit or a timeout is a temporary failure and the user should retry,
    // not be told the playlist does not exist.
    const temporary = /geçici|gecici|timeout|zaman aşımı|zaman asimi|429|too many requests|503|rate limit|econnreset|etimedout|unavailable/i.test(message);
    if (temporary) {
      return NextResponse.json(
        { error: "YouTube şu anda yanıt vermiyor. Biraz sonra tekrar dene." },
        { status: 503 },
      );
    }
    if (/bulunamad[ıi]|not found|404|gizli|private/i.test(message)) {
      return NextResponse.json(
        { error: "Liste bulunamadı ya da gizli. Herkese açık olduğundan emin ol." },
        { status: 404 },
      );
    }
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
