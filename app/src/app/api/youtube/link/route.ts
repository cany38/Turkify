import { NextRequest, NextResponse } from "next/server";
import { parseYoutubeVideoId } from "../../../../lib/youtube-link";
import { lookupYoutubeVideo } from "../../../../lib/youtube-web";
import { lookupYoutubeVideoWithKey } from "../../../../lib/youtube-data-api";

export const dynamic = "force-dynamic";

/**
 * Resolves a pasted YouTube link to a track row.
 *
 * The keyless road (InnerTube's player endpoint) goes first. The key kept in
 * Settings is a backup: it is only dialled when the keyless road throws or
 * cannot find the video, which is what a silent shape change looks like from
 * here. Without a key the failure is reported as-is.
 */
export async function GET(request: NextRequest) {
  const videoId = parseYoutubeVideoId(request.nextUrl.searchParams.get("url") ?? "");
  if (!videoId) {
    return NextResponse.json({ error: "Geçerli bir YouTube bağlantısı yapıştır." }, { status: 400 });
  }

  const apiKey = request.headers.get("x-youtube-api-key")?.trim() ?? "";
  let keylessFailure: string;

  try {
    const track = await lookupYoutubeVideo(videoId, request.signal);
    if (track || !apiKey) {
      if (!track) {
        return NextResponse.json(
          { error: "Bu YouTube videosu bulunamadı veya erişilemiyor." },
          { status: 404 },
        );
      }
      return NextResponse.json({ track });
    }
    keylessFailure = "anahtarsız yol videoyu bulamadı";
  } catch (err) {
    if (!apiKey) {
      const msg = err instanceof Error ? err.message : String(err);
      return NextResponse.json(
        { error: `YouTube bağlantısı okunamadı. ${msg.slice(0, 180)}` },
        { status: 502 },
      );
    }
    keylessFailure = err instanceof Error ? err.message : String(err);
  }

  // The keyless road failed and a backup key is stored: take the second road.
  try {
    const track = await lookupYoutubeVideoWithKey(videoId, apiKey, request.signal);
    if (!track) {
      return NextResponse.json(
        { error: "Bu YouTube videosu bulunamadı veya erişilemiyor.", usedBackupKey: true },
        { status: 404 },
      );
    }
    return NextResponse.json({ track, usedBackupKey: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      {
        error: `Anahtarsız yol başarısız (${keylessFailure.slice(0, 120)}); yedek anahtar da başarısız (${msg.slice(0, 160)}).`,
        usedBackupKey: true,
      },
      { status: 502 },
    );
  }
}
