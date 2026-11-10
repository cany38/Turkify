import { NextRequest, NextResponse } from "next/server";

import { readLibraryRecord, withLibraryLock, writeLibraryFile } from "../../../lib/library-store";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { MUSICS_DIR } from "../../../lib/musics-dir";
import { readBodyWithinLimit } from "../../../lib/body-limit";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** The whole library state; a save this large means something is wrong. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Library state (likes, lists) is stored on the server; even when browser
 * data is wiped, it comes back when the project starts.
 */
export async function GET() {
  try {
    const { state, revision } = await readLibraryRecord(MUSICS_DIR);
    return NextResponse.json({ state, revision }, { headers: NO_STORE });
  } catch {
    return NextResponse.json(
      { error: "Kutuphane dosyasi okunamadi." },
      { status: 503, headers: NO_STORE },
    );
  }
}

export async function PUT(request: NextRequest) {
  // Likes and lists belong to the machine, not to a phone that found the API.
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  let body: unknown;
  try {
    const raw = await readBodyWithinLimit(request, MAX_BODY_BYTES);
    if (raw === null) {
      return NextResponse.json({ error: "Istek govdesi cok buyuk." }, { status: 413 });
    }
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Gecersiz istek govdesi." }, { status: 400 });
  }
  const record = (body as Record<string, unknown> | null) ?? {};
  // A save names the revision it was built on. A newer one on disk means
  // another device saved meanwhile: the page is told, and merges its own
  // changes into that state instead of overwriting it.
  const baseRevision = typeof record.baseRevision === "number" ? record.baseRevision : null;
  try {
    const outcome = await withLibraryLock(async () => {
      const current = await readLibraryRecord(MUSICS_DIR);
      if (baseRevision !== null && baseRevision !== current.revision) {
        return { conflict: true as const, state: current.state, revision: current.revision };
      }
      const cleaned = await writeLibraryFile(record.state, MUSICS_DIR);
      return { conflict: false as const, state: cleaned, revision: current.revision + 1 };
    });
    if (outcome.conflict) {
      return NextResponse.json(
        { code: "LIBRARY_CONFLICT", state: outcome.state, revision: outcome.revision },
        { status: 409, headers: NO_STORE },
      );
    }
    return NextResponse.json({ state: outcome.state, revision: outcome.revision }, { headers: NO_STORE });
  } catch (err) {
    // Invalid client content is a 400; an unreadable server file must not
    // look like a validation error, it is a 503 so the client keeps its
    // base revision and retries instead of silently dropping the save.
    if (err instanceof Error && err.message === "Gecersiz kutuphane kaydi.") {
      return NextResponse.json({ error: "Gecersiz kutuphane kaydi." }, { status: 400 });
    }
    return NextResponse.json(
      { error: "Kutuphane dosyasi okunamadi." },
      { status: 503, headers: NO_STORE },
    );
  }
}
