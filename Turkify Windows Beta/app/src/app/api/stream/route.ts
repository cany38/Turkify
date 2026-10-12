import { NextRequest, NextResponse } from "next/server";
import { killByPurpose } from "../../../lib/child-processes";
import {
  forgetStreamUrl,
  readStreamTarget,
  resolveStream,
} from "../../../lib/stream-resolve";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Resolves address then pipes bytes; Range passes through.
export async function GET(request: NextRequest) {
  const spec = readStreamTarget(request.nextUrl.searchParams);
  if (!spec.ok) {
    return NextResponse.json({ error: spec.error }, { status: spec.status });
  }

  // Kill badge probes; tap drops running work.
  killByPurpose("badge");

  const outcome = await resolveStream(spec.value, request.signal);
  if (outcome.aborted || request.signal.aborted) {
    return new NextResponse(null, { status: 499 });
  }
  if (!outcome.url) {
    return NextResponse.json(
      { error: `Ses akışı bulunamadı. ${outcome.error}`.trim() },
      { status: 502 },
    );
  }

  const range = request.headers.get("range");
  let upstream: Response;
  try {
    upstream = await fetch(outcome.url, {
      headers: range ? { Range: range } : {},
      cache: "no-store",
      signal: request.signal,
    });
  } catch (err) {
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
  headers.set(
    "Content-Type",
    upstream.headers.get("content-type") ??
      (spec.value.format === "opus" ? "audio/webm" : "audio/mp4"),
  );
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");
  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) headers.set("Content-Range", contentRange);

  return new NextResponse(upstream.body, { status: upstream.status, headers });
}
