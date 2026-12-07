import { NextRequest, NextResponse } from "next/server";

import {
  LibraryStoreError,
  readLibraryRecord,
  withLibraryLock,
  writeLibraryFile,
} from "../../../lib/library-store";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { MUSICS_DIR } from "../../../lib/musics-dir";
import { readBodyWithinLimit } from "../../../lib/body-limit";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** The whole library state; a save this large means something is wrong. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

function errorBody(code: string, message: string) {
  return { code, error: message };
}

/**
 * Library state (likes, lists) is stored on the server; even when browser
 * data is wiped, it comes back when the project starts.
 */
export async function GET() {
  try {
    const record = await readLibraryRecord(MUSICS_DIR);
    if (record.status === "invalid") {
      return NextResponse.json(
        errorBody("LIBRARY_INVALID", "Kutuphane dosyasi gecersiz; kurtarma gerekiyor."),
        { status: 503, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      {
        state: record.state,
        revision: record.revision,
        exists: record.status === "ok",
      },
      { headers: NO_STORE },
    );
  } catch {
    return NextResponse.json(
      errorBody("LIBRARY_UNREADABLE", "Kutuphane dosyasi okunamadi."),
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
  const hasBaseRevision = Object.prototype.hasOwnProperty.call(record, "baseRevision");
  const rawBaseRevision = record.baseRevision;
  if (
    hasBaseRevision &&
    rawBaseRevision !== null &&
    (typeof rawBaseRevision !== "number" ||
      !Number.isSafeInteger(rawBaseRevision) ||
      rawBaseRevision < 0)
  ) {
    return NextResponse.json({ error: "Gecersiz taban revizyonu." }, { status: 400 });
  }
  const baseRevision = typeof rawBaseRevision === "number" ? rawBaseRevision : null;

  try {
    const outcome = await withLibraryLock(async () => {
      const current = await readLibraryRecord(MUSICS_DIR);
      if (current.status === "invalid") {
        return { failure: "invalid" as const };
      }
      if (current.status === "ok" && current.revision > 0 && baseRevision === null) {
        return {
          conflict: true as const,
          baseRequired: true as const,
          state: current.state,
          revision: current.revision,
          exists: true,
        };
      }
      if (baseRevision !== null && baseRevision !== current.revision) {
        return {
          conflict: true as const,
          baseRequired: false as const,
          state: current.state,
          revision: current.revision,
          exists: current.status === "ok",
        };
      }
      const cleaned = await writeLibraryFile(record.state, MUSICS_DIR);
      return {
        conflict: false as const,
        state: cleaned,
        revision: current.revision + 1,
        exists: true,
      };
    });
    if ("failure" in outcome) {
      return NextResponse.json(
        errorBody("LIBRARY_INVALID", "Kutuphane dosyasi gecersiz; uzerine yazilmadi."),
        { status: 503, headers: NO_STORE },
      );
    }
    if (outcome.conflict) {
      return NextResponse.json(
        {
          code: outcome.baseRequired ? "LIBRARY_BASE_REQUIRED" : "LIBRARY_CONFLICT",
          state: outcome.state,
          revision: outcome.revision,
          exists: outcome.exists,
        },
        { status: 409, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      { state: outcome.state, revision: outcome.revision, exists: true },
      { headers: NO_STORE },
    );
  } catch (err) {
    // Invalid client content is a 400; an unreadable server file must not
    // look like a validation error, it is a 503 so the client keeps its
    // base revision and retries instead of silently dropping the save.
    if (err instanceof Error && err.message === "Gecersiz kutuphane kaydi.") {
      return NextResponse.json({ error: "Gecersiz kutuphane kaydi." }, { status: 400 });
    }
    if (err instanceof LibraryStoreError && err.code === "LIBRARY_INVALID") {
      return NextResponse.json(
        errorBody("LIBRARY_INVALID", "Kutuphane dosyasi gecersiz; uzerine yazilmadi."),
        { status: 503, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      errorBody("LIBRARY_UNREADABLE", "Kutuphane dosyasi okunamadi."),
      { status: 503, headers: NO_STORE },
    );
  }
}
