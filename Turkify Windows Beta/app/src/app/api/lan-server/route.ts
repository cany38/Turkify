import { NextRequest, NextResponse } from "next/server";

import { hostOnlyRejection } from "../../../lib/lan-guard";
import { parseLanServerStatus } from "../../../lib/lan-server";
import { shareGatewayStatus, startShareGateway, stopShareGateway } from "../../../lib/share-gateway";

/**
 * Windows tek-tik paylasim anahtari: Android'deki `/api/lan-server` ile
 * ayni sozlesme (GET durum, POST ac/kapat), host-only.
 *
 * GET eslesme istemez: kendi sayfamiz durumu gormek icin cagirir. POST
 * yalnizca bu bilgisayardan yapilabilir; bir telefon uzaktan paylasimi
 * acamaz ya da kapatamaz.
 */
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
  const status = await shareGatewayStatus();
  const parsed = parseLanServerStatus(status);
  return NextResponse.json(parsed ?? status, { headers: NO_STORE });
}

export async function POST(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  let enabled: boolean | null = null;
  try {
    const body = (await request.json()) as unknown;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const value = (body as Record<string, unknown>).enabled;
      if (typeof value === "boolean") enabled = value;
    }
  } catch {
    // Gecersiz govde: asagida 400 doner.
  }
  if (enabled === null) {
    return NextResponse.json({ error: "Gecersiz istek govdesi." }, { status: 400 });
  }
  try {
    if (enabled) await startShareGateway();
    else await stopShareGateway();
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : "Paylaşım açılamadı.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
  const status = await shareGatewayStatus();
  return NextResponse.json(status, { headers: NO_STORE });
}

