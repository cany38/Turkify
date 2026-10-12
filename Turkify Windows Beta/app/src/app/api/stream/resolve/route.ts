import { NextRequest, NextResponse } from "next/server";
import { killByPurpose } from "../../../../lib/child-processes";
import { forgetStreamUrl, readStreamTarget, resolveStream } from "../../../../lib/stream-resolve";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Prepares stream address only; cancel tears down yt-dlp.
export async function GET(request: NextRequest) {
  const spec = readStreamTarget(request.nextUrl.searchParams);
  if (!spec.ok) {
    return NextResponse.json({ error: spec.error }, { status: spec.status });
  }

  // Kill badge probes; tap drops running work.
  killByPurpose("badge");

  // The player's silent retry: the cached address just failed, resolve anew.
  if (request.nextUrl.searchParams.get("fresh") === "1") {
    forgetStreamUrl(spec.value.cacheKey);
  }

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

  return NextResponse.json({ ready: true, cached: outcome.cached });
}
