import crypto from "crypto";

import { NextRequest, NextResponse } from "next/server";

import { HOST_COOKIE, LAN_COOKIE } from "../../../../lib/host-access";

/**
 * One-time pairing: open /api/server/pair?token=... from the LAN URL the
 * launcher prints. A matching token sets the pairing cookie and lands on /.
 *
 * This is also the manifest's `start_url` in LAN mode, so the Home Screen app
 * runs through here on every launch and pairs its own cookie container.
 *
 * The launcher additionally passes `host=<host token>` in the URL it opens on
 * this machine. That second cookie is what marks the owner's own browser, and
 * it never appears in the URL handed to a phone.
 */
export const dynamic = "force-dynamic";

const YEAR = 365 * 24 * 3600;

/**
 * Same length is required for a constant-time compare, and a padding branch
 * keeps the timing of a wrong-length token the same as a wrong-value one.
 */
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
  // A redirect built from `request.url` points at the bind address, which is
  // 0.0.0.0 when the server listens on every interface - unreachable from the
  // phone. A relative Location keeps the client on the address it dialled.
  const response = new NextResponse(null, {
    status: 307,
    headers: {
      Location: "/",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    },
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
