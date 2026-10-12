/** Who counts as "the person at this computer": never a request header - loopback binding, or a host secret the launcher hands the local browser. */

export const LAN_COOKIE = "turkify_lan";
export const HOST_COOKIE = "turkify_host";

export interface CookieReader {
  get(name: string): { value: string } | undefined;
}

/** True when LAN mode is on, i.e. the server is reachable from the network. */
export function lanModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.TURKIFY_LAN_TOKEN);
}

/** Whether this request may do the things that belong to the machine itself. */
export function isHostRequest(
  cookies: CookieReader,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!lanModeEnabled(env)) return true;
  const hostToken = env.TURKIFY_HOST_TOKEN;
  // LAN mode without a host token: nobody gets host rights; fail closed.
  if (!hostToken) return false;
  return cookies.get(HOST_COOKIE)?.value === hostToken;
}
