import crypto from "crypto";

import { NextRequest, NextResponse } from "next/server";

import { HOST_COOKIE, LAN_COOKIE } from "../../../../lib/host-access";

// One-time pairing; also manifest start_url in LAN mode.
export const dynamic = "force-dynamic";

const YEAR = 365 * 24 * 3600;

function tokensMatch(given: string | null, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  const length = Math.max(a.length, b.length);
  const left = Buffer.concat([a, Buffer.alloc(length - a.length)]);
  const right = Buffer.concat([b, Buffer.alloc(length - b.length)]);
  return a.length === b.length && crypto.timingSafeEqual(left, right);
}

export async function GET(request: NextRequest) {
  const token = process.env.TURKIFY_LAN_TOKEN;
  if (!token || !tokensMatch(request.nextUrl.searchParams.get("token"), token)) {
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
  if (hostToken && tokensMatch(request.nextUrl.searchParams.get("host"), hostToken)) {
    response.cookies.set(HOST_COOKIE, hostToken, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: YEAR,
    });
  }
  return response;
}
