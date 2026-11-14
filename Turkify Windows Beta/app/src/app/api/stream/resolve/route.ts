import { NextRequest, NextResponse } from "next/server";
import { killByPurpose } from "../../../../lib/child-processes";
import { forgetStreamUrl, readStreamTarget, resolveStream } from "../../../../lib/stream-resolve";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Prepares the audio stream but returns no bytes.
 *
 * The player calls here first; the `<audio>` element is never touched until
 * the address resolves. So switching tracks mid-wait cancels an ordinary
 * `fetch`. The browser never has to tear down a half-open media download,
 * which was the real wait all along.
 *
 * Concurrent requests for the same track share a single in-flight resolution
 * to prevent duplicate yt-dlp processes (BUG #092).
 */
export async function GET(request: NextRequest) {
  const spec = readStreamTarget(request.nextUrl.searchParams);
  if (!spec.ok) {
    return NextResponse.json({ error: spec.error }, { status: spec.status });
  }

  // The user's rule: whatever runs gets dropped on tap. Badge probes share
  // playback's yt-dlp, so they go first.
  killByPurpose("badge");

  // The player's silent retry: the cached address just failed, resolve anew.
  if (request.nextUrl.searchParams.get("fresh") === "1") {
    forgetStreamUrl(spec.value.cacheKey);
  }

  const outcome = await resolveStream(spec.value, request.signal);

  if (outcome.aborted || request.signal.aborted) {
    // Nobody listens anymore; body is moot, just close the connection.
    return new NextResponse(null, { status: 499 });
  }

  if (!outcome.url) {
    return NextResponse.json(
      { error: `Ses akışı bulunamadı. ${outcome.error}`.trim() },
      { status: 502 },
    );
  }

  // The address itself never reaches the client: bytes still flow through our
  // own endpoint (Range, content type, referer all set there).
  return NextResponse.json({ ready: true, cached: outcome.cached });
}
