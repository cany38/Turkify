import { NextRequest, NextResponse } from "next/server";
import { runCommand } from "../../../../lib/external-audio";
import { isAllowedInstagramMediaUrl, parseInstagramUrl } from "../../../../lib/instagram-link";
import { pythonBin } from "../../../../lib/python-bin";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_COVER_BYTES = 5 * 1024 * 1024;

function text(value: unknown, max = 300): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

async function coverDataUrl(raw: string, signal: AbortSignal): Promise<string | null> {
  if (!isAllowedInstagramMediaUrl(raw)) return null;
  try {
    let next = raw;
    for (let hop = 0; hop <= 3; hop += 1) {
      const response = await fetch(next, { redirect: "manual", signal, cache: "no-store" });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) return null;
        next = new URL(location, next).toString();
        if (!isAllowedInstagramMediaUrl(next)) return null;
        continue;
      }
      if (!response.ok) return null;
      const type = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!type.startsWith("image/")) return null;
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength === 0 || buffer.byteLength > MAX_COVER_BYTES) return null;
      return `data:${type.split(";")[0]};base64,${buffer.toString("base64")}`;
    }
  } catch {
    return null;
  }
  return null;
}

/** Resolves a public Instagram link through the bundled yt-dlp. */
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
  const result = await runCommand(pythonBin(), args, 30_000, request.signal, "download");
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
    const missing = /private|login|sign in|not available|unavailable|404|forbidden/i.test(detail);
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
  const cover = await coverDataUrl(thumbnail, request.signal)
    ?? (isAllowedInstagramMediaUrl(thumbnail) ? thumbnail : "/covers/demo-01.svg");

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