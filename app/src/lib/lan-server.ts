/**
 * The phone's own transfer server, as the settings screen sees it.
 *
 * A computer is a source of transfers by simply running: the launcher starts
 * Next.js on a port and prints the pairing line. A phone has no launcher and
 * no port - its `/api/*` calls are answered inside its own WebView - so being
 * a source is something it has to be switched into, and something it has to
 * be able to show an address for. That switch and that address are what this
 * state describes.
 *
 * Reading is safe on every platform: a desktop build simply has no
 * `/api/lan-server` route and the section stays hidden.
 */

export interface LanServerStatus {
  enabled: boolean;
  port: number;
  /** This phone's address on the local network; null off Wi-Fi. */
  address: string | null;
  /** Origin the other device dials, e.g. http://192.168.1.29:3401 */
  url: string | null;
  /** The whole line to hand over: origin plus the pairing token. */
  pairingUrl: string | null;
  uptimeSeconds: number;
  /** Why the last start attempt failed; null when it did not. */
  error?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Reads a status reply, refusing anything malformed rather than rendering a
 * half state. The switch shows "off" when this returns null, which is the
 * honest reading: nothing proved it is on.
 */
export function parseLanServerStatus(value: unknown): LanServerStatus | null {
  if (!isRecord(value)) return null;
  if (typeof value.enabled !== "boolean") return null;
  const port = typeof value.port === "number" && Number.isInteger(value.port) ? value.port : 0;
  if (port <= 0 || port > 65535) return null;
  return {
    enabled: value.enabled,
    port,
    address: optionalString(value.address),
    url: optionalString(value.url),
    pairingUrl: optionalString(value.pairingUrl),
    uptimeSeconds:
      typeof value.uptimeSeconds === "number" && Number.isFinite(value.uptimeSeconds)
        ? Math.max(0, Math.floor(value.uptimeSeconds))
        : 0,
    // Carried through so the settings screen can show why the last start
    // failed (port clash, firewall) instead of a bare "off".
    error: optionalString(value.error),
  };
}

/**
 * Why the phone cannot be a source right now, or null when it can.
 *
 * `offline` covers both "no Wi-Fi" and "mobile data only": the server refuses
 * to advertise a public carrier address, so a phone with no private address
 * has nothing a second phone could dial.
 */
export type LanServerBlocker = "offline";

export function lanServerBlocker(status: LanServerStatus | null): LanServerBlocker | null {
  if (!status) return null;
  return status.address ? null : "offline";
}
