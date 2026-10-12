import { NextRequest, NextResponse } from "next/server";

import { HOST_COOKIE, LAN_COOKIE } from "../../../../lib/host-access";

// One-time pairing; also manifest start_url in LAN mode.
export const dynamic = "force-dynamic";

const YEAR = 365 * 24 * 3600;

export async function GET(request: NextRequest) {
  const token = process.env.TURKIFY_LAN_TOKEN;
  if (!token || request.nextUrl.searchParams.get("token") !== token) {
    return new NextResponse("LAN pairing required", { status: 403 });
  }
  // Relative redirect keeps dialled address.
  const response = new NextResponse(null, {
    status: 307,
    headers: { Location: "/", "Cache-Control": "no-store" },
  });
  response.cookies.set(LAN_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: YEAR,
  });
  const hostToken = process.env.TURKIFY_HOST_TOKEN;
  if (hostToken && request.nextUrl.searchParams.get("host") === hostToken) {
    response.cookies.set(HOST_COOKIE, hostToken, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: YEAR,
    });
  }
  return response;
}
