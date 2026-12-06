import { NextRequest, NextResponse } from "next/server";
import { readBodyWithinLimit } from "../../../../lib/body-limit";
import {
  classifyYoutubePlaylistError,
  extractYoutubePlaylistId,
  fetchYoutubePlaylist,
  mapFetchedYoutubeTracks,
} from "../../../../lib/youtube-playlist-source";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 64 * 1024;

export async function POST(request: NextRequest) {
  const raw = await readBodyWithinLimit(request, MAX_BODY_BYTES);
  if (raw === null) {
    return NextResponse.json({ error: "Istek govdesi cok buyuk." }, { status: 413 });
  }
  let body: { url?: string; podcast?: boolean } | null = null;
  try {
    body = JSON.parse(raw) as { url?: string; podcast?: boolean };
  } catch {
    body = null;
  }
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
    const fetched = await fetchYoutubePlaylist(id, request.signal);
    const tracks = mapFetchedYoutubeTracks(fetched.tracks, fetched.cover, body?.podcast === true);
    const skipped = Math.max(0, (fetched.skipped ?? 0) + (fetched.tracks.length - tracks.length));
    return NextResponse.json({
      id,
      name: fetched.name || "YouTube playlist",
      cover: fetched.cover || undefined,
      tracks,
      skipped,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "YouTube playlist okunamadı.";
    const kind = classifyYoutubePlaylistError(message);
    if (kind === "temporary") {
      return NextResponse.json(
        { error: "YouTube şu anda yanıt vermiyor. Biraz sonra tekrar dene." },
        { status: 503 },
      );
    }
    if (kind === "missing") {
      return NextResponse.json(
        { error: "Liste bulunamadı ya da gizli. Herkese açık olduğundan emin ol." },
        { status: 404 },
      );
    }
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
