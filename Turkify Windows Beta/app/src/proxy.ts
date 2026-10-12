import { NextRequest, NextResponse } from "next/server";

import { resolveAccessMode } from "./lib/access-mode";
import { HOST_COOKIE, LAN_COOKIE } from "./lib/host-access";

const PAIR_PATH = "/api/server/pair";

// LAN gate: token mode requires pairing cookie; Host header untrusted.
export function proxy(request: NextRequest) {
  const token = process.env.TURKIFY_LAN_TOKEN;
  // Loopback-only binding keeps other machines out, but not other websites:
  // a page whose domain re-resolves to 127.0.0.1 (DNS rebinding) arrives
  // with its own name as Host and a matching Origin. Without LAN mode only a
  // loopback name can be this computer's own browser.
  if (!token && resolveAccessMode(request.headers.get("host")) !== "local") {
    return new NextResponse("Unknown host", { status: 403 });
  }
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

// Gate everything except build assets and favicon.
export const config = {
  matcher: "/((?!_next/static|_next/image|favicon.ico).*)",
};
