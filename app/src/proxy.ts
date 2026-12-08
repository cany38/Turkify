import { NextRequest, NextResponse } from "next/server";

import { resolveAccessMode } from "./lib/access-mode";
import {
  API_CLIENT_HEADER,
  API_CLIENT_VALUE,
  LAN_COOKIE,
} from "./lib/host-access";

const PAIR_PATH = "/api/server/pair";

function withFramePolicy(response: NextResponse): NextResponse {
  response.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  response.headers.set("X-Frame-Options", "DENY");
  return response;
}

/**
 * GET endpoints that cost real work, change state, or hand back data a foreign
 * page must not read: yt-dlp/spotDL spawns, orphan pruning, device probes, the
 * staged YouTube API key and listening history, transfer and migration status.
 * A cross-site `<img>`/`<script>` GET carries no Origin, so the Origin check
 * alone never sees it; these paths are refused when the browser marks the
 * request cross-site or the Referer points at another host. Static assets stay
 * open.
 */
const SAME_ORIGIN_GET_PATHS = [
  "/api/stream",
  "/api/media",
  "/api/media/list",
  "/api/library",
  "/api/devices",
  "/api/lan-server",
  "/api/download",
  "/api/format",
  "/api/search",
  "/api/suggest",
  "/api/youtube",
  "/api/instagram",
  "/api/spotify",
  "/api/device-keys",
  "/api/download-dir",
  "/api/transfer",
  "/api/transfer-export",
  "/api/codec-migration",
  "/api/server",
];

/**
 * The pairing navigation is exempt: the launcher and a phone's Home Screen open
 * it as a top-level document, and it carries its own one-time token, so the
 * cross-site check would only risk breaking pairing.
 */
function needsSameOriginGate(pathname: string): boolean {
  const path = pathname.toLowerCase();
  if (path === PAIR_PATH) return false;
  return SAME_ORIGIN_GET_PATHS.some(
    (base) => path === base || path.startsWith(`${base}/`),
  );
}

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
  // Kendi sayfamizin paylasim anahtari tarayicidan gelir ve Origin tasir:
  // fetch her zaman Origin basligi koyar, eski proxy bunu reddederdi.
  // Guvenlik host-only kontrolunde (`lan-guard`), burada degil: bu kapida
  // sadece "Origin, Host ile ayni mi" bakilir.
  const host = request.headers.get("host") ?? "";
  const origin = request.headers.get("origin");
  const unsafe = !["GET", "HEAD", "OPTIONS"].includes(request.method);
  if (origin && origin !== `http://${host}` && origin !== `https://${host}`) {
    return new NextResponse("Same-origin request required", { status: 403 });
  }
  if (unsafe && !origin) {
    const referer = request.headers.get("referer");
    let validReferer = false;
    if (referer) {
      try {
        const refUrl = new URL(referer);
        validReferer = refUrl.host === host;
      } catch {
        validReferer = false;
      }
    }
    const secFetchSite = request.headers.get("sec-fetch-site");
    if (!validReferer && secFetchSite !== "same-origin" && secFetchSite !== "same-site") {
      return new NextResponse("Same-origin request required", { status: 403 });
    }
  }
  // Yan etkili/pahali GET uclari: siteler arasi `<img>`/`<script>` istegi
  // Origin tasimaz, yukaridaki kontrol onlari gormez. Bu yollarda cross-site
  // veya yabanci Referer reddedilir; statik varliklar ve salt okuma uclari acik.
  if (needsSameOriginGate(request.nextUrl.pathname)) {
    const secFetchSite = request.headers.get("sec-fetch-site");
    if (secFetchSite === "cross-site") {
      return new NextResponse("Same-origin request required", { status: 403 });
    }
    if (!secFetchSite) {
      const referer = request.headers.get("referer");
      if (referer) {
        let refererHost = "";
        try {
          refererHost = new URL(referer).host;
        } catch {
          refererHost = "";
        }
        if (!host || !refererHost || refererHost !== host) {
          return new NextResponse("Same-origin request required", { status: 403 });
        }
      } else if (request.headers.get(API_CLIENT_HEADER) !== API_CLIENT_VALUE) {
        // No Fetch Metadata and no Referer is not proof of a same-origin
        // request: old browsers, extensions and plain HTTP clients look like
        // this. These GETs have side effects, so require either browser
        // provenance or the explicit server-to-server marker.
        return new NextResponse("Same-origin request required", { status: 403 });
      }
    }
  }
  return withFramePolicy(NextResponse.next());
}

/**
 * Everything except Next's own build assets and the favicon. `/_next/static`
 * is left out because those chunks carry no user data and gating them adds a
 * cookie check to every asset request.
 */
export const config = {
  matcher: "/((?!_next/static|_next/image|favicon.ico).*)",
};
