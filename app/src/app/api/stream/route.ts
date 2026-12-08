import { NextRequest, NextResponse } from "next/server";
import { killByPurpose } from "../../../lib/child-processes";
import { isAllowedInstagramMediaUrl, isPrivateOrLocalHost } from "../../../lib/instagram-link";
import {
  forgetStreamUrl,
  readStreamTarget,
  resolveStream,
} from "../../../lib/stream-resolve";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Signed media URLs carry an `expire` stamp (seconds). Local copy of the
 * helper the Windows build keeps in external-audio: the stream must not hand
 * an already expired address to the player.
 */
function isStreamUrlExpired(streamUrl: string, marginMs = 30_000): boolean {
  const match = streamUrl.match(/[?&]expire=(\d+)/);
  if (!match) return false;
  const expirySec = Number.parseInt(match[1], 10);
  if (!Number.isFinite(expirySec) || expirySec <= 0) return false;
  return Date.now() >= expirySec * 1000 - marginMs;
}

/**
 * Instant listening endpoint.
 *
 * `/api/download` pulls the track end to end and re-encodes, so the whole
 * job must finish before the first sound. No download here: the address
 * resolves and bytes pipe to the client. The Range header passes upward,
 * so seeking works too.
 *
 * Resolution shares a cache with `/api/stream/resolve`. The player calls
 * there first, so the address is ready on arrival and this request starts
 * streaming bytes instantly. The element never hangs on a half-open download.
 */
export async function GET(request: NextRequest) {
  const spec = readStreamTarget(request.nextUrl.searchParams);
  if (!spec.ok) {
    return NextResponse.json({ error: spec.error }, { status: spec.status });
  }

  // The user's rule: whatever runs gets dropped on tap. Badge probes share
  // playback's yt-dlp, so they go first.
  killByPurpose("badge");

  let outcome = await resolveStream(spec.value, request.signal);
  if (outcome.aborted || request.signal.aborted) {
    return new NextResponse(null, { status: 499 });
  }
  if (!outcome.url) {
    return NextResponse.json(
      { error: outcome.error || "Ses akışı bulunamadı." },
      { status: 502 },
    );
  }

  // BUG #090: a cached address may already be (nearly) expired; drop it and
  // resolve again instead of failing the first request.
  if (isStreamUrlExpired(outcome.url)) {
    forgetStreamUrl(spec.value.cacheKey);
    outcome = await resolveStream(spec.value, request.signal);
    if (!outcome.url || outcome.aborted) {
      return NextResponse.json(
        { error: outcome.error || "Ses akışı süresi doldu ve yenilenemedi." },
        { status: 502 },
      );
    }
  }

  // Pass Range upward verbatim; seeking works because of it.
  const range = request.headers.get("range");
  const fetchUpstream = (url: string) => fetch(url, {
    headers: range ? { Range: range } : {},
    cache: "no-store",
    signal: request.signal,
    redirect: spec.value.source === "instagram" ? "manual" : "follow",
  });
  let upstream: Response;
  try {
    if (spec.value.source !== "instagram") {
      upstream = await fetchUpstream(outcome.url);
    } else {
      let mediaUrl = outcome.url;
      let resolved: Response | null = null;
      for (let hop = 0; hop <= 3; hop += 1) {
        if (!isAllowedInstagramMediaUrl(mediaUrl)) {
          return NextResponse.json({ error: "Güvenli olmayan medya adresi." }, { status: 502 });
        }
        const host = new URL(mediaUrl).hostname;
        if (isPrivateOrLocalHost(host)) {
          return NextResponse.json({ error: "Güvenli olmayan medya adresi." }, { status: 502 });
        }
        const response = await fetchUpstream(mediaUrl);
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          if (!location) {
            return NextResponse.json({ error: "Ses kaynağı yanıt vermedi." }, { status: 502 });
          }
          mediaUrl = new URL(location, mediaUrl).toString();
          continue;
        }
        resolved = response;
        break;
      }
      if (!resolved) {
        return NextResponse.json({ error: "Ses kaynağı yanıt vermedi." }, { status: 502 });
      }
      upstream = resolved;
    }
  } catch (err) {
    // The address may be stale; drop the cache so the next attempt re-resolves.
    forgetStreamUrl(spec.value.cacheKey);
    if (request.signal.aborted) return new NextResponse(null, { status: 499 });
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: `Ses kaynağına bağlanılamadı: ${msg.slice(0, 200)}` },
      { status: 502 },
    );
  }

  if (!upstream.ok && upstream.status !== 206) {
    forgetStreamUrl(spec.value.cacheKey);
    return NextResponse.json(
      { error: `Ses kaynağı yanıt vermedi (${upstream.status}).` },
      { status: 502 },
    );
  }

  const headers = new Headers();
  const fallbackType = spec.value.videoHeight
    ? "video/mp4"
    : spec.value.format === "opus"
      ? "audio/webm"
      : "audio/mp4";
  headers.set("Content-Type", upstream.headers.get("content-type") ?? fallbackType);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");
  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) headers.set("Content-Range", contentRange);

  return new NextResponse(upstream.body, { status: upstream.status, headers });
}
