import { NextRequest, NextResponse } from "next/server";

import { readDevices } from "../../../lib/device-store";
import { normalizeDeviceUrl } from "../../../lib/devices";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { MUSICS_DIR } from "../../../lib/musics-dir";
import { isHostRequest } from "../../../lib/host-access";
import {
  cancelTransfer,
  releaseTransfer,
  reserveTransfer,
  runningTransfer,
  startTransfer,
  transferJobs,
  type TransferJob,
} from "../../../lib/transfer";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const NO_STORE = { "Cache-Control": "no-store" };

const PUBLIC_ERROR_MESSAGES = {
  error: "Aktarim basarisiz.",
  lastError: "Bazi ogeler aktarilamadi.",
  syncError: "Kutuphane esitlenemedi.",
  settingsError: "Ayarlar alinamadi.",
} as const;

/**
 * A paired device only needs to know that a step failed, not the host's local
 * paths or OS error text. Keep the host's own detailed view intact.
 */
function publicJob(job: TransferJob | null): TransferJob | null {
  if (!job) return null;
  const safe = { ...job } as TransferJob & Record<string, unknown>;
  for (const [key, message] of Object.entries(PUBLIC_ERROR_MESSAGES)) {
    if (typeof safe[key] === "string" && safe[key]) safe[key] = message;
  }
  return safe;
}

/** Progress for the running or last transfer. */
export async function GET(request: NextRequest) {
  const jobs = [...transferJobs.values()].sort((a, b) => b.startedAt - a.startedAt);
  const job = jobs[0] ?? null;
  return NextResponse.json(
    { job: isHostRequest(request.cookies) ? job : publicJob(job) },
    { headers: NO_STORE },
  );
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

  const rawUrl = typeof record.url === "string" ? record.url : "";
  const normalizedUrl = normalizeDeviceUrl(rawUrl);
  const deviceId = typeof record.deviceId === "string" ? record.deviceId : (typeof record.id === "string" ? record.id : "");

  const { devices } = await readDevices();
  const device = devices.find((d) =>
    (deviceId && d.id === deviceId) ||
    (normalizedUrl && normalizeDeviceUrl(d.url) === normalizedUrl) ||
    d.url === rawUrl
  );

  const targetUrl = device?.url ?? normalizedUrl ?? rawUrl;

  // Claim the slot before the first await. Checking and claiming in separate
  // turns would let two clicks arriving together both start a transfer, and
  // they would then copy the same files on top of each other.
  const id = reserveTransfer(targetUrl);
  if (!id) {
    return NextResponse.json({ job: runningTransfer() }, { headers: NO_STORE });
  }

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
