import { NextRequest, NextResponse } from "next/server";

import { readDevices } from "../../../lib/device-store";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { MUSICS_DIR } from "../../../lib/musics-dir";
import {
  cancelTransfer,
  releaseTransfer,
  reserveTransfer,
  runningTransfer,
  startTransfer,
  transferJobs,
} from "../../../lib/transfer";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const NO_STORE = { "Cache-Control": "no-store" };

/** Progress for the running or last transfer. */
export async function GET() {
  const jobs = [...transferJobs.values()].sort((a, b) => b.startedAt - a.startedAt);
  return NextResponse.json({ job: jobs[0] ?? null }, { headers: NO_STORE });
}

/**
 * Starts pulling music from a paired device onto this one.
 *
 * Host-only: this writes into the Musics folder of the machine it runs on, so
 * it belongs to whoever is sitting at it - not to a phone that found the API.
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
  const record = (body ?? {}) as Record<string, unknown>;

  if (record.cancel === true) {
    const running = runningTransfer();
    if (running) cancelTransfer(running.id);
    return NextResponse.json({ job: running ?? null }, { headers: NO_STORE });
  }

  const deviceUrl = typeof record.url === "string" ? record.url : "";

  // Claim the slot before the first await. Checking and claiming in separate
  // turns would let two clicks arriving together both start a transfer, and
  // they would then copy the same files on top of each other.
  const id = reserveTransfer(deviceUrl);
  if (!id) {
    return NextResponse.json({ job: runningTransfer() }, { headers: NO_STORE });
  }

  const { devices } = await readDevices();
  const device = devices.find((d) => d.url === deviceUrl);
  // A refusal stays on record as the job's error: released as "cancelled" it
  // was hidden by the page and the Transfer button seemed to do nothing.
  if (!device) {
    const message = "Cihaz listede yok.";
    releaseTransfer(id, message);
    return NextResponse.json({ error: message, job: transferJobs.get(id) ?? null }, { status: 400 });
  }
  if (!device.token) {
    const message = "Bu cihazin eslesme anahtari yok. Cihazi eslesme adresiyle yeniden ekle.";
    releaseTransfer(id, message);
    return NextResponse.json({ error: message, job: transferJobs.get(id) ?? null }, { status: 400 });
  }

  const job = startTransfer(id, device.url, device.token, { musicsDir: MUSICS_DIR });
  return NextResponse.json({ job }, { headers: NO_STORE });
}
