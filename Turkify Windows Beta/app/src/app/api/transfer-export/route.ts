import { NextRequest, NextResponse } from "next/server";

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

// Send to iPhone; POST streams tar, host-only.
export async function GET(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  const plan = await planTransferArchive(MUSICS_DIR);
  return NextResponse.json({ summary: summarizeTransferPlan(plan) }, { headers: NO_STORE });
}

export async function POST(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;

  let settings: TransferSettings = {};
  try {
    const raw = (await request.formData()).get("settings");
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
