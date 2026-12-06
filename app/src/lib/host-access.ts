/**
 * Who counts as "the person sitting at this computer".
 *
 * The obvious answer - a loopback `Host` header - is wrong, and provably so:
 * the Host header is written by the client. A device on the network can send
 * `Host: localhost:3400` and be treated as local. `x-forwarded-for` is no
 * better; Next passes the client's own value straight through.
 *
 * So no request header decides this. Instead:
 *
 * - Without LAN mode the server binds loopback only. Nothing outside the
 *   machine can open a socket to it, so every request that arrives is local
 *   by construction, whatever its headers claim.
 *
 * - With LAN mode on, host rights require a secret that only the launcher
 *   hands to the browser it opens on this machine. A paired phone never sees
 *   it, because the pairing URL carries the pairing token alone.
 */

export const LAN_COOKIE = "turkify_lan";
export const HOST_COOKIE = "turkify_host";

/**
 * Marks a server-to-server API call (device transfer/probe). A browser cannot
 * set this header cross-site without a CORS preflight, which this server never
 * approves, so it is proof that a request did not come from a foreign page.
 */
export const API_CLIENT_HEADER = "x-turkify-client";
export const API_CLIENT_VALUE = "1";

export interface CookieReader {
  get(name: string): { value: string } | undefined;
}

/** True when LAN mode is on, i.e. the server is reachable from the network. */
export function lanModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.TURKIFY_LAN_TOKEN);
}

/**
 * Whether this request may do the things that belong to the machine itself:
 * starting downloads, changing the download folder, stopping the server.
 */
export function isHostRequest(
  cookies: CookieReader,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!lanModeEnabled(env)) return true;
  const hostToken = env.TURKIFY_HOST_TOKEN;
  // LAN mode without a host token: nobody gets host rights, including the
  // local browser. Fail closed rather than fall back to a spoofable header.
  if (!hostToken) return false;
  return cookies.get(HOST_COOKIE)?.value === hostToken;
}
