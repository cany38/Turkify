/**
 * Instagram link parsing with a closed host allowlist.
 *
 * Only the public Instagram URL shapes are accepted. Tracking parameters are
 * dropped, the path is reduced to a shortcode, and the result is rebuilt as a
 * canonical HTTPS URL so a caller can never smuggle a host, port, credential
 * or private address through to yt-dlp or the media proxy.
 */

const SHORTCODE = /^[A-Za-z0-9_-]{5,64}$/;
const ALLOWED_HOSTS = new Set([
  "instagram.com",
  "www.instagram.com",
  "m.instagram.com",
  "instagr.am",
  "www.instagr.am",
]);

export interface InstagramLink {
  shortcode: string;
  /** Canonical public HTTPS URL, safe to hand to yt-dlp. */
  canonicalUrl: string;
  /** The path family the shortcode came from. */
  kind: "reel" | "p" | "tv";
}

function cleanShortcode(value: string | undefined): string | null {
  const shortcode = (value ?? "").trim();
  return SHORTCODE.test(shortcode) ? shortcode : null;
}

function canonicalFor(kind: InstagramLink["kind"], shortcode: string): string {
  return `https://www.instagram.com/${kind}/${shortcode}/`;
}

/** True for the Instagram page hosts accepted as input. */
export function isAllowedInstagramHost(hostname: string): boolean {
  return ALLOWED_HOSTS.has(hostname.trim().toLowerCase());
}

/**
 * Parses the supported Instagram URL forms, or returns null. A bare shortcode
 * is intentionally not accepted: the user must paste a real link.
 */
export function parseInstagramUrl(value: string): InstagramLink | null {
  const raw = value.trim();
  if (!raw || raw.length > 2_048) return null;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== "80" && url.port !== "443") return null;
  const host = url.hostname.toLowerCase();
  if (!isAllowedInstagramHost(host)) return null;

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length === 0) return null;

  // instagr.am only has the /p/<shortcode> shape.
  if (host === "instagr.am" || host === "www.instagr.am") {
    if (parts[0] !== "p") return null;
    const shortcode = cleanShortcode(parts[1]);
    return shortcode ? { shortcode, canonicalUrl: canonicalFor("p", shortcode), kind: "p" } : null;
  }

  const [first, second, third] = parts;
  if (first === "reel" || first === "reels") {
    const shortcode = cleanShortcode(second);
    return shortcode ? { shortcode, canonicalUrl: canonicalFor("reel", shortcode), kind: "reel" } : null;
  }
  if (first === "p") {
    const shortcode = cleanShortcode(second);
    return shortcode ? { shortcode, canonicalUrl: canonicalFor("p", shortcode), kind: "p" } : null;
  }
  if (first === "tv") {
    const shortcode = cleanShortcode(second);
    return shortcode ? { shortcode, canonicalUrl: canonicalFor("tv", shortcode), kind: "tv" } : null;
  }
  if (first === "share") {
    // /share/<shortcode> and /share/reel/<shortcode>. A share shortcode has
    // no reliable type, so the canonical /p/ path is the safest public form.
    const shortcode = cleanShortcode(second === "reel" ? third : second);
    return shortcode ? { shortcode, canonicalUrl: canonicalFor("p", shortcode), kind: "p" } : null;
  }
  return null;
}

/** Canonical URL string for a validated link; null for anything else. */
export function canonicalInstagramUrl(value: string): string | null {
  return parseInstagramUrl(value)?.canonicalUrl ?? null;
}

/**
 * Media hosts Instagram/Facebook CDNs use for images and video. Suffix match,
 * never a substring match, so `fbcdn.net.evil.example` is rejected.
 */
const MEDIA_HOST_SUFFIXES = [
  "cdninstagram.com",
  "fbcdn.net",
  "instagram.com",
  "facebook.com",
  "fb.com",
];

export function isAllowedInstagramMediaHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost")) return false;
  return MEDIA_HOST_SUFFIXES.some((base) => host === base || host.endsWith(`.${base}`));
}

/** True when a URL is an HTTPS media URL on an allowed Instagram/Facebook CDN. */
export function isAllowedInstagramMediaUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    if (url.port && url.port !== "443") return false;
    return isAllowedInstagramMediaHost(url.hostname);
  } catch {
    return false;
  }
}

/** IPv4/IPv6 literal or local name that must never be fetched by a proxy. */
export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const parts = ipv4.slice(1).map(Number);
    if (parts.some((part) => part > 255)) return true;
    const [a, b] = parts as [number, number, number, number];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // Unique-local and link-local IPv6 ranges.
  return /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
}