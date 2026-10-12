import { NextRequest, NextResponse } from "next/server";
import { SERVER_PORT, buildServerStatus } from "../../../lib/server-status";
import { isHostRequest } from "../../../lib/host-access";

export const dynamic = "force-dynamic";

const STARTED_AT = Date.now();

export async function GET(request: NextRequest) {
  return NextResponse.json(
    buildServerStatus({
      startedAt: STARTED_AT,
      now: Date.now(),
      version: process.env.npm_package_version ?? "0.1.0",
      port: SERVER_PORT,
      accessMode: isHostRequest(request.cookies) ? "local" : "lan",
    }),
    { headers: { "Cache-Control": "no-store" } },
  );
}
