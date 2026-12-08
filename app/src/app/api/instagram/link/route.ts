import { NextRequest, NextResponse } from "next/server";
import { runCommand } from "../../../../lib/external-audio";
import { pythonBin } from "../../../../lib/python-bin";
import {
  isAllowedInstagramMediaUrl,
  parseInstagramUrl,
} from "../../../../lib/instagram-link";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

function text(value: unknown, max = 300): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/**
 * Resolves a public Instagram link through the bundled yt-dlp.
 *
 * The URL is closed: `parseInstagramUrl` accepts only the public page hosts
 * and shapes and hands back a canonical HTTPS address, so no other host, port
 * or credential can reach the extractor. Status codes and wording match the
 * Windows build: 400 invalid, 504 timeout, 404 private/deleted, 502 otherwise.
 */
export async function GET(request: NextRequest) {
  const parsed = parseInstagramUrl(request.nextUrl.searchParams.get("url") ?? "");
  if (!parsed) {
    return NextResponse.json(
      { error: "Geçerli bir Instagram bağlantısı yapıştır.", code: "INVALID_URL" },
      { status: 400 },
    );
  }

  const args = [
    "-m",
    "yt_dlp",
    "--dump-single-json",
    "--no-playlist",
    "--no-warnings",
    "--socket-timeout",
    "15",
    "--",
    parsed.canonicalUrl,
  ];
  const result = await runCommand(pythonBin(), args, TIMEOUT_MS, request.signal, "download");
  if (result.aborted || request.signal.aborted) {
    return new NextResponse(null, { status: 499 });
  }
  if (result.timedOut) {
    return NextResponse.json(
      { error: "Instagram bağlantısı zaman aşımına uğradı.", code: "TIMEOUT" },
      { status: 504 },
    );
  }
  if (result.code !== 0 || !result.stdout.trim()) {
    const detail = `${result.stdout}\n${result.stderr}`;
    // yt-dlp words a private/deleted post as "empty media response" or
    // "logged-in"; both mean the same thing to the user.
    const missing =
      /private|log ?ged.?in|login|sign in|not available|unavailable|empty media|404|forbidden/i.test(detail);
    return NextResponse.json(
      {
        error: missing
          ? "Bu Instagram içeriği gizli, silinmiş veya giriş istiyor."
          : "Instagram içeriği okunamadı.",
        code: missing ? "UNAVAILABLE" : "FETCH_FAILED",
      },
      { status: missing ? 404 : 502 },
    );
  }

  let info: Record<string, unknown>;
  try {
    info = JSON.parse(result.stdout.slice(0, MAX_JSON_BYTES)) as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: "Instagram yanıtı okunamadı.", code: "BAD_RESPONSE" },
      { status: 502 },
    );
  }

  const title = text(info.track) || text(info.title) || `Instagram ${parsed.shortcode}`;
  const artist =
    text(info.artist) ||
    text(info.creator) ||
    text(info.uploader) ||
    text(info.channel) ||
    "Instagram";
  const rawDuration = typeof info.duration === "number" ? info.duration : Number.NaN;
  const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : 0;
  const thumbnail = text(info.thumbnail, 2_048);
  // The phone has no same-origin cover proxy: the allowlisted CDN address is
  // used as-is, and anything else falls back to the bundled artwork.
  const cover = isAllowedInstagramMediaUrl(thumbnail) ? thumbnail : "/covers/demo-01.svg";

  return NextResponse.json({
    track: {
      id: `instagram-${parsed.shortcode}`,
      title,
      artist,
      album: "Instagram",
      duration,
      cover,
      source: "instagram",
      shortcode: parsed.shortcode,
      externalUrl: parsed.canonicalUrl,
    },
  });
}
