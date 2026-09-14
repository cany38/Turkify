import { NextRequest, NextResponse } from "next/server";

import { HOST_COOKIE, LAN_COOKIE } from "./lib/host-access";

const PAIR_PATH = "/api/server/pair";

/**
 * LAN gate.
 *
 * Without a LAN token the server binds loopback only, so nothing outside the
 * machine can reach it and no check is needed.
 *
 * With LAN mode on, every request must carry the pairing cookie - including
 * one that claims to come from localhost. A `Host` header is written by the
 * client, so trusting it let any device on the network walk straight in by
 * sending `Host: localhost:<port>`. The launcher pairs the browser it opens
 * on this machine, so the owner is unaffected.
 */
export function proxy(request: NextRequest) {
  const token = process.env.TURKIFY_LAN_TOKEN;
  if (token) {
    const paired = request.cookies.get(LAN_COOKIE)?.value === token;
    const pairing =
      request.nextUrl.pathname === PAIR_PATH &&
      request.nextUrl.searchParams.get("token") === token;
    if (!paired && !pairing) {
      return new NextResponse("LAN pairing required", { status: 403 });
    }
  }
  const host = request.headers.get("host") ?? "";
  const origin = request.headers.get("origin");
  const unsafe = !["GET", "HEAD", "OPTIONS"].includes(request.method);
  if ((origin && origin !== `http://${host}` && origin !== `https://${host}`) || (unsafe && !origin)) {
    return new NextResponse("Same-origin request required", { status: 403 });
  }
  return NextResponse.next();
}

/**
 * Everything except Next's own build assets and the favicon. `/_next/static`
 * is left out because those chunks carry no user data and gating them adds a
 * cookie check to every asset request.
 */
export const config = {
  matcher: "/((?!_next/static|_next/image|favicon.ico).*)",
};
