/** The phone's own transfer server, as the settings screen sees it; a desktop build has no route and the section stays hidden. */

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
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Reads a status reply, refusing anything malformed rather than rendering a half state. */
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
  };
}

/** Why the phone cannot be a source right now, or null when it can. */
export type LanServerBlocker = "offline";

export function lanServerBlocker(status: LanServerStatus | null): LanServerBlocker | null {
  if (!status) return null;
  return status.address ? null : "offline";
}
