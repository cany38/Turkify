import { NextRequest, NextResponse } from "next/server";

import { InvalidDevicePayloadError, isThisMachine, probeDevice, readDevices, writeDevices } from "../../../lib/device-store";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { SERVER_PORT } from "../../../lib/server-status";
import { isSameOrigin, type DeviceStatus } from "../../../lib/devices";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** The origin this request arrived on, so "this device" can be spotted. */
function pageOrigin(request: NextRequest): string {
  const host = request.headers.get("host") ?? "";
  return host ? `http://${host}` : "";
}

async function withStatus(request: NextRequest): Promise<DeviceStatus[]> {
  const { devices, mainUrl } = await readDevices();
  const origin = pageOrigin(request);
  // Probes run together: a list of offline machines would otherwise take
  // timeout x count before the page could paint.
  return await Promise.all(
    devices.map(async (device) => {
      const current =
        (origin ? isSameOrigin(device.url, origin) : false) ||
        isThisMachine(device.url, SERVER_PORT);
      // The token stays on the server: the page never needs it, and shipping
      // it to every browser would put another machine's key in the DOM.
      const { token, ...safe } = device;
      return {
        ...safe,
        hasToken: Boolean(token),
        current,
        main: device.url === mainUrl,
        // No point asking the machine we are already talking to.
        status: current ? ("self" as const) : await probeDevice(device.url),
      };
    }),
  );
}

export async function GET(request: NextRequest) {
  return NextResponse.json(
    { devices: await withStatus(request), origin: pageOrigin(request) },
    { headers: NO_STORE },
  );
}

export async function PUT(request: NextRequest) {
  // The list holds pairing tokens: only the person at this computer edits it.
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Gecersiz istek govdesi." }, { status: 400 });
  }
  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    !Array.isArray((body as Record<string, unknown>).devices)
  ) {
    return NextResponse.json({ error: "Gecersiz cihaz listesi." }, { status: 400 });
  }
  try {
    await writeDevices(body);
  } catch (error) {
    if (error instanceof InvalidDevicePayloadError) {
      return NextResponse.json({ error: "Gecersiz cihaz listesi." }, { status: 400 });
    }
    throw error;
  }
  return NextResponse.json(
    { devices: await withStatus(request), origin: pageOrigin(request) },
    { headers: NO_STORE },
  );
}
