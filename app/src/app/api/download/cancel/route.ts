import { NextRequest, NextResponse } from "next/server";

import { downloadKills, parseCancelBody } from "../../../../lib/download-jobs";
import { hostOnlyRejection } from "../../../../lib/lan-guard";

export const dynamic = "force-dynamic";

/**
 * Kills an ongoing download from the outside. The body takes `{ progressId }`
 * or `{ progressIds }`; the current track stops, no half file lands in
 * Musics, downloads halt. Also called via beacon on tab close.
 */
export async function POST(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Gecersiz istek govdesi." }, { status: 400 });
  }
  const parsed = parseCancelBody(body);
  if (!parsed) {
    return NextResponse.json({ error: "Geçersiz istek gövdesi." }, { status: 400 });
  }
  let cancelled = 0;
  for (const progressId of parsed.progressIds) {
    const kill = downloadKills.get(progressId);
    if (kill) {
      try {
        kill();
        cancelled += 1;
      } catch {
        // ignore
      }
      downloadKills.delete(progressId);
    }
  }
  return NextResponse.json({ cancelled });
}
