import { NextRequest, NextResponse } from "next/server";
import { SERVER_PORT, buildServerStatus } from "../../../lib/server-status";
import { isHostRequest } from "../../../lib/host-access";

export const dynamic = "force-dynamic";

/** The moment the server loaded; stays fixed while the dev server stands. */
const STARTED_AT = Date.now();

/**
 * The Server section at the bottom of Settings reads from here: running or
 * not, at which address, up for how long, which version.
 */
export async function GET(request: NextRequest) {
  return NextResponse.json(
    {
      ...buildServerStatus({
        startedAt: STARTED_AT,
        now: Date.now(),
        version: process.env.npm_package_version ?? "0.1.0",
        port: SERVER_PORT,
        accessMode: isHostRequest(request.cookies) ? "local" : "lan",
      }),
      // Launcher.bat and the desktop shell prove this is their own server by
      // comparing this value with .runtime/instance before sending tokens.
      instance: process.env.TURKIFY_INSTANCE ?? null,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
