import { NextRequest, NextResponse } from "next/server";

import { readBodyWithinLimit } from "../../../lib/body-limit";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { MUSICS_DIR } from "../../../lib/musics-dir";
import {
  cleanTransferSettings,
  createTransferArchiveStream,
  planTransferArchive,
  summarizeTransferPlan,
  type TransferSettings,
} from "../../../lib/transfer-archive";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_SETTINGS_LENGTH = 2 * 1024 * 1024;
/** Whole multipart body budget; the settings field is the only real payload. */
const MAX_BODY_LENGTH = 4 * 1024 * 1024;
const MAX_FORM_FIELDS = 8;

/**
 * "Send to iPhone" (Settings → Devices).
 *
 * GET: what the file would hold, so the button can say it before anything
 * downloads. POST: the tar itself, streamed from `Musics`.
 *
 * POST is a plain form post from this computer's browser: the browser writes
 * the response straight to disk, where a fetch would first hold gigabytes of
 * music in page memory. The form carries the settings that only that browser
 * knows (API keys, EQ, history).
 *
 * Host-only: the archive holds the whole library and the API keys, so a
 * paired phone on the LAN may not pull it.
 */
export async function GET(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  const plan = await planTransferArchive(MUSICS_DIR);
  return NextResponse.json({ summary: summarizeTransferPlan(plan) }, { headers: NO_STORE });
}

export async function POST(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;

  // The whole multipart body used to be buffered with no cap. Read it within
  // a byte budget first, then parse the single settings field from it.
  const rawBody = await readBodyWithinLimit(request, MAX_BODY_LENGTH);
  if (rawBody === null) {
    return NextResponse.json({ error: "Ayar paketi cok buyuk." }, { status: 413 });
  }

  let settings: TransferSettings = {};
  try {
    const contentType = request.headers.get("content-type") ?? "";
    const form = await new Request("http://localhost", {
      method: "POST",
      headers: { "content-type": contentType },
      body: rawBody,
    }).formData();
    if (Array.from(form.keys()).length > MAX_FORM_FIELDS) {
      return NextResponse.json({ error: "Gecersiz istek govdesi." }, { status: 413 });
    }
    const raw = form.get("settings");
    if (typeof raw === "string" && raw.length > 0) {
      if (raw.length > MAX_SETTINGS_LENGTH) {
        return NextResponse.json({ error: "Ayar paketi cok buyuk." }, { status: 413 });
      }
      settings = cleanTransferSettings(JSON.parse(raw));
    }
  } catch {
    return NextResponse.json({ error: "Gecersiz istek govdesi." }, { status: 400 });
  }

  const plan = await planTransferArchive(MUSICS_DIR);
  const createdAt = Date.now();
  const { stream, size } = createTransferArchiveStream(plan, settings, createdAt);
  const day = new Date(createdAt).toISOString().slice(0, 10);
  return new NextResponse(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-tar",
      "Content-Length": String(size),
      "Content-Disposition": `attachment; filename="Turkify-iPhone-${day}.tar"`,
      "Cache-Control": "no-store",
    },
  });
}
