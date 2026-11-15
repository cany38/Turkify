/**
 * Server status: the Launcher starts hidden, the Server section at the
 * bottom of Settings reads from here. Pure functions live here for
 * testability, Next-specific parts in the route files.
 */

import { downloadsAllowed, type AccessMode } from "./access-mode";

// This copy's own port (launcher / package.json); 3400 is the Windows one.
export const SERVER_PORT = 3405;

export function serverUrl(port: number = SERVER_PORT): string {
  return `http://localhost:${port}`;
}

export interface ServerStatus {
  running: true;
  url: string;
  uptimeSeconds: number;
  startedAt: string;
  version: string;
  /**
   * How this particular client reached the server. The UI reads it to decide
   * whether downloading is on the table at all; see `lib/access-mode`.
   */
  accessMode: AccessMode;
  /** Convenience mirror of `accessMode` for the download controls. */
  downloadsEnabled: boolean;
}

export function buildServerStatus(input: {
  startedAt: number;
  now: number;
  version: string;
  port?: number;
  /**
   * Decided by the caller from the pairing cookies, never from a header: a
   * client can write its own `Host`, so reading it here would let a phone
   * report itself as local and get the download UI back.
   */
  accessMode: AccessMode;
}): ServerStatus {
  const uptimeSeconds = Math.max(0, Math.floor((input.now - input.startedAt) / 1000));
  const accessMode = input.accessMode;
  return {
    running: true,
    url: serverUrl(input.port),
    uptimeSeconds,
    startedAt: new Date(input.startedAt).toISOString(),
    version: input.version,
    accessMode,
    downloadsEnabled: downloadsAllowed(accessMode),
  };
}

/**
 * A stop request may only come from this machine. A Host header from
 * outside (e.g. another device on the network) gets a 403.
 */
export function isLoopbackHost(host: string | null): boolean {
  if (!host) return false;
  const first = host.split(",")[0].trim().toLowerCase();
  if (!first) return false;
  const bare = first.startsWith("[")
    ? first.slice(1, first.indexOf("]") === -1 ? undefined : first.indexOf("]"))
    : first.split(":")[0];
  if (bare === "localhost" || bare === "::1") return true;
  if (bare.endsWith(".localhost")) return true;
  return /^127\.(\d{1,3}\.){2}\d{1,3}$/.test(bare);
}
