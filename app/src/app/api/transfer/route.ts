import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";

import { readDevices } from "../../../lib/device-store";
import { isHostRequest } from "../../../lib/host-access";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { MUSICS_DIR } from "../../../lib/musics-dir";
import { cancelTransfer, startTransfer, transferJobs, type TransferJob } from "../../../lib/transfer";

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
    const running = [...transferJobs.values()].find((job) => job.state === "running");
    if (running) cancelTransfer(running.id);
    return NextResponse.json({ job: running ?? null }, { headers: NO_STORE });
  }

  const already = [...transferJobs.values()].find((job) => job.state === "running");
  if (already) {
    return NextResponse.json({ job: already }, { headers: NO_STORE });
  }

  const deviceUrl = typeof record.url === "string" ? record.url : "";
  const { devices } = await readDevices();
  const device = devices.find((d) => d.url === deviceUrl);
  if (!device) {
    return NextResponse.json({ error: "Cihaz listede yok." }, { status: 400 });
  }
  if (!device.token) {
    return NextResponse.json(
      { error: "Bu cihazin eslesme anahtari yok. Cihazi eslesme adresiyle yeniden ekle." },
      { status: 400 },
    );
  }

  const job = startTransfer(randomUUID(), device.url, device.token, { musicsDir: MUSICS_DIR });
  return NextResponse.json({ job }, { headers: NO_STORE });
}
