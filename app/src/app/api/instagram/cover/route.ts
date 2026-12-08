import { NextRequest, NextResponse } from "next/server";
import {
  isAllowedInstagramMediaUrl,
  isPrivateOrLocalHost,
} from "../../../../lib/instagram-link";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_COVER_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/**
 * Same-origin cover proxy for Instagram/Facebook CDN artwork. Redirects are
 * followed manually so every hop must stay HTTPS, public and allowlisted.
 */
export async function GET(request: NextRequest) {
  let next = request.nextUrl.searchParams.get("url") ?? "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!isAllowedInstagramMediaUrl(next)) {
        return NextResponse.json({ error: "Geçersiz kapak adresi." }, { status: 400 });
      }
      const parsed = new URL(next);
      if (isPrivateOrLocalHost(parsed.hostname)) {
        return NextResponse.json({ error: "Geçersiz kapak adresi." }, { status: 400 });
      }
      const response = await fetch(parsed.toString(), {
        redirect: "manual",
        signal: controller.signal,
        cache: "no-store",
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) return NextResponse.json({ error: "Kapak alınamadı." }, { status: 502 });
        next = new URL(location, parsed).toString();
        continue;
      }
      if (!response.ok) {
        return NextResponse.json({ error: "Kapak alınamadı." }, { status: 502 });
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().startsWith("image/")) {
        return NextResponse.json({ error: "Kapak alınamadı." }, { status: 502 });
      }
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > MAX_COVER_BYTES) {
        return NextResponse.json({ error: "Kapak çok büyük." }, { status: 413 });
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength > MAX_COVER_BYTES) {
        return NextResponse.json({ error: "Kapak çok büyük." }, { status: 413 });
      }
      return new NextResponse(buffer, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Cache-Control": "public, max-age=86400",
          "Content-Length": String(buffer.byteLength),
        },
      });
    }
    return NextResponse.json({ error: "Kapak alınamadı." }, { status: 502 });
  } catch {
    return NextResponse.json({ error: "Kapak alınamadı." }, { status: 502 });
  } finally {
    clearTimeout(timer);
  }
}