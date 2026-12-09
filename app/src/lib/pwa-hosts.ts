import { NextRequest, NextResponse } from "next/server.js";

const PUBLIC_FILES = new Set([
  "/pwa",
  "/manifest.webmanifest",
  "/sw.js",
  "/favicon.ico",
  "/icon.png",
  "/icon-192.png",
  "/icon-512.png",
  "/maskable-512.png",
  "/apple-touch-icon.png",
  "/turkify-logo.png",
]);

const API_METHODS: Record<string, ReadonlySet<string>> = {
  "/api/search": new Set(["GET"]),
  "/api/suggest": new Set(["GET"]),
  "/api/pwa/resolve": new Set(["POST"]),
};

function hostList(): string[] {
  return (process.env.TURKIFY_PWA_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
}

export function pwaHostingEnabled(): boolean {
  return hostList().length > 0;
}

function allowedHost(header: string): boolean {
  const hosts = hostList();
  if (hosts.length === 0) return false;
  const value = header.trim().toLowerCase();
  const hostname = value.startsWith("[")
    ? value.slice(1).split("]", 1)[0]
    : value.split(":", 1)[0];
  return hosts.includes(hostname);
}

function publicPath(pathname: string): boolean {
  return PUBLIC_FILES.has(pathname)
    || pathname.startsWith("/covers/")
    || pathname.startsWith("/fonts/")
    || pathname.startsWith("/_next/static/");
}

/**
 * Internet-facing hosting mode. Returning null means the request may continue
 * to the normal same-origin check. No local/LAN fallback is ever consulted.
 */
export function hostedPwaResponse(request: NextRequest): NextResponse | null {
  if (!pwaHostingEnabled()) return null;
  if (!allowedHost(request.headers.get("host") ?? "")) {
    return new NextResponse("Unknown host", { status: 403 });
  }

  const pathname = request.nextUrl.pathname;
  if (pathname === "/") {
    return NextResponse.redirect(new URL("/pwa", request.url), 307);
  }

  if (pathname.startsWith("/api/")) {
    const methods = API_METHODS[pathname];
    if (methods?.has(request.method)) return null;
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if (publicPath(pathname)) return null;
  return new NextResponse("Not found", { status: 404 });
}
