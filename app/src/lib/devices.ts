/**
 * Known Turkify devices.
 *
 * Every Turkify install is a full server. Which one is "the main device" is
 * simply the one a browser is pointed at: it owns the Musics folder, the
 * library and the downloads, and every phone is a window onto it.
 *
 * This list makes that choice visible instead of something you do by editing
 * the address bar. Switching main device navigates to that server - it does
 * not move any data, because each device keeps its own library.
 *
 * Only a computer can be a main device. A phone can now be a transfer source
 * as well - see `lib/lan-server` - but it serves its Musics folder, not the
 * app, so it is still not somewhere a browser is pointed at.
 */

export interface DeviceRecord {
  id: string;
  /** What the user calls it, e.g. "Living room PC". */
  name: string;
  /** Origin to open, e.g. http://192.168.1.29:3400 */
  url: string;
  /**
   * That device's pairing token, when the user added it by pasting the full
   * pairing URL. It is what lets this machine pull music from that one.
   * Never sent to the browser - the API reports `hasToken` instead.
   */
  token?: string;
}

export type DeviceReachability = "online" | "offline" | "self";

export interface DeviceStatus extends Omit<DeviceRecord, "token"> {
  /** Whether a pairing token is stored, so transfers are possible. */
  hasToken: boolean;
  status: DeviceReachability;
  /** True for the device serving this page. */
  current: boolean;
  /** True when the user picked it as the one to come back to. */
  main: boolean;
}

export const MAX_DEVICES = 12;
const MAX_NAME_LENGTH = 40;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates that a pairing token is a 16-256 character alphanumeric/dash string. */
export function isValidPairingToken(token: unknown): token is string {
  return typeof token === "string" && /^[A-Za-z0-9_-]{16,256}$/.test(token.trim());
}

/** Validates device id format: alphanumeric, underscore, hyphen (1-64 chars). */
export function isValidDeviceId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id.trim());
}

/** Validates that an object conforms to a full DeviceRecord structure. */
export function isDeviceRecord(value: unknown): value is DeviceRecord {
  if (!isRecord(value)) return false;
  if (!isValidDeviceId(value.id)) return false;
  if (typeof value.name !== "string" || !value.name.trim()) return false;
  if (!normalizeDeviceUrl(value.url)) return false;
  if (value.token !== undefined && !isValidPairingToken(value.token)) return false;
  return true;
}

/**
 * Accepts what a person would actually type: an IP, a host:port, with or
 * without a scheme. Returns a bare origin, or null when it cannot be one.
 *
 * https is accepted for a Tailscale setup that terminates TLS; anything other
 * than http/https is refused so a `javascript:` or `file:` entry can never
 * reach the UI as a link.
 */
export function normalizeDeviceUrl(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 255) return null;
  // A scheme has to be rejected before http:// is prepended, or "file:///x"
  // quietly becomes the origin "http://file" and lands in the list as a link.
  // "localhost:3400" looks like a scheme too, so a numeric tail means a port.
  const scheme = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(trimmed);
  if (scheme) {
    const name = scheme[1].toLowerCase();
    const rest = scheme[2];
    const looksLikePort = /^\d+(\/|$)/.test(rest);
    if (!looksLikePort && name !== "http" && name !== "https") return null;
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  // Credentials in the URL and cloud metadata / unspecified addresses are
  // never a device. Private LAN ranges stay allowed: that is what this is for.
  if (parsed.username || parsed.password) return null;
  if (/^(169\.254\.|0\.0\.0\.0$|\[::\]$|\[fe80:)/i.test(parsed.hostname)) return null;
  // Path, query and hash are dropped: a device is an origin, not a page.
  return parsed.origin;
}

export function sanitizeDeviceName(input: unknown, fallback: string): string {
  if (typeof input !== "string") return fallback;
  const trimmed = input.trim().replace(/\s+/g, " ").slice(0, MAX_NAME_LENGTH);
  return trimmed || fallback;
}

/** Rejects the whole record rather than silently dropping a device. */
export function sanitizeDeviceList(input: unknown): DeviceRecord[] {
  if (!Array.isArray(input)) return [];
  const out: DeviceRecord[] = [];
  const seen = new Set<string>();
  const seenIds = new Set<string>();
  for (const item of input) {
    if (!isRecord(item)) continue;
    const url = normalizeDeviceUrl(item.url);
    if (!url) continue;
    // One entry per origin; the same machine twice would only confuse.
    if (seen.has(url)) continue;
    seen.add(url);
    const baseId = isValidDeviceId(item.id)
      ? (item.id as string).trim()
      : url.replace(/[^A-Za-z0-9]/g, "-").slice(0, 64);
    // The fallback id is lossy: two different origins can normalize to the
    // same 64 characters, and one removal would then drop both devices.
    // Keep ids unique so a React key and a delete never cover two devices.
    let id = baseId || "device";
    for (let suffix = 2; seenIds.has(id); suffix += 1) {
      const tail = `-${suffix}`;
      id = `${baseId.slice(0, Math.max(1, 64 - tail.length))}${tail}`;
    }
    seenIds.add(id);
    const token = isValidPairingToken(item.token)
      ? item.token.trim()
      : undefined;
    out.push({
      id,
      name: sanitizeDeviceName(item.name, url.replace(/^https?:\/\//, "")),
      url,
      ...(token ? { token } : {}),
    });
    if (out.length >= MAX_DEVICES) break;
  }
  return out;
}

/**
 * Whether `url` is the origin currently serving the page.
 *
 * Compared by host and port, never by the literal string: the same machine is
 * reached as `localhost:3400` from itself and `192.168.1.29:3400` from a
 * phone, and a device should not appear twice because of that.
 */
export function isSameOrigin(deviceUrl: string, pageOrigin: string): boolean {
  try {
    const a = new URL(deviceUrl);
    const b = new URL(pageOrigin);
    // `URL.host` drops the port when it is the scheme's default, so
    // `http://host` and `https://host` used to compare equal. Compare the
    // effective port instead: the same machine may be reached over HTTP or
    // HTTPS, but different ports are different servers.
    const portOf = (url: URL) => url.port || (url.protocol === "https:" ? "443" : "80");
    return (
      a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
      portOf(a) === portOf(b)
    );
  } catch {
    return false;
  }
}

/**
 * A reachability probe answers "is a server listening", not "am I allowed in".
 * An unpaired device answers 403, which still proves the machine is up - so
 * any HTTP reply counts as online and only a transport failure is offline.
 */
export function reachabilityFromResponse(status: number | null): DeviceReachability {
  return typeof status === "number" ? "online" : "offline";
}

/**
 * Splits a pairing URL into the device it points at and the token it carries.
 *
 * The launcher prints exactly this, so adding a device is "paste the line the
 * other computer showed you" rather than typing an address and hunting for a
 * token. A plain address still works; it just cannot pull music.
 */
export function parsePairingUrl(input: unknown): { url: string; token?: string } | null {
  const url = normalizeDeviceUrl(input);
  if (!url) return null;
  if (typeof input !== "string") return { url };
  const trimmed = input.trim();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const token = new URL(withScheme).searchParams.get("token")?.trim();
    if (isValidPairingToken(token)) return { url, token };
  } catch {
    // Not a full URL; the origin alone is still useful.
  }
  return { url };
}
