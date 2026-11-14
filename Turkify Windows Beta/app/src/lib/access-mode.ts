/**
 * How the client reached this server.
 *
 * `local` - the browser on the host machine (loopback Host header).
 * `lan`   - any other device: a phone over Wi-Fi, or over Tailscale.
 *
 * The split exists because a LAN client is a companion, not a second copy of
 * the app. It plays, searches and edits the library; it does not download.
 * Downloading spawns yt-dlp/ffmpeg and writes into the host's Musics folder,
 * which belongs to whoever sits at the machine.
 *
 * The decision is made from the Host header only. User-agent sniffing would
 * be both spoofable and wrong: a desktop browser reaching the server over the
 * LAN is still a remote client, and Safari on the host itself is not.
 */

export type AccessMode = "local" | "lan";

/** Bare hostname check, no port. Used on both sides of the wire. */
export function hostAccessMode(hostname: string | null | undefined): AccessMode {
  if (!hostname) return "lan";
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!bare) return "lan";
  if (bare === "localhost" || bare === "::1" || bare === "0:0:0:0:0:0:0:1") return "local";
  if (bare.endsWith(".localhost")) return "local";
  if (/^127\.(\d{1,3}\.){2}\d{1,3}$/.test(bare)) return "local";
  return "lan";
}

/**
 * Access mode from a `Host` header. A missing or unparsable header counts as
 * remote, so a proxy that strips it cannot unlock downloads by accident.
 */
export function resolveAccessMode(host: string | null | undefined): AccessMode {
  if (!host) return "lan";
  const first = host.split(",")[0].trim().toLowerCase();
  if (!first) return "lan";
  const bare = first.startsWith("[")
    ? first.slice(1, first.indexOf("]") === -1 ? undefined : first.indexOf("]"))
    : first.split(":")[0];
  return hostAccessMode(bare);
}

/** Downloading is a host-only capability. */
export function downloadsAllowed(mode: AccessMode): boolean {
  return mode === "local";
}

interface RandomSource {
  randomUUID?: () => string;
  getRandomValues?: <T extends ArrayBufferView>(array: T) => T;
}

/**
 * A transient id for a download progress channel.
 *
 * `crypto.randomUUID` is a secure-context API, so it does not exist on
 * `http://192.168.x.x` - which is exactly how the phone reaches the host.
 * Calling it there threw a TypeError before the request was even sent.
 *
 * This is a progress channel key, not an authentication token: it only has to
 * be unique within one browser session, and pairing already gates the API.
 */
export function createProgressId(source?: RandomSource): string {
  const crypto_ =
    source ?? (typeof globalThis !== "undefined" ? (globalThis.crypto as RandomSource | undefined) : undefined);
  try {
    if (crypto_ && typeof crypto_.randomUUID === "function") return crypto_.randomUUID();
  } catch {
    // Fall through to the manual paths below.
  }
  try {
    if (crypto_ && typeof crypto_.getRandomValues === "function") {
      const bytes = crypto_.getRandomValues(new Uint8Array(16));
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch {
    // Fall through.
  }
  // Last resort: time plus a counter plus randomness. Unique per session,
  // which is all a progress key needs.
  progressCounter += 1;
  const stamp = Date.now().toString(36);
  const seq = progressCounter.toString(36).padStart(4, "0");
  const noise = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  return `${stamp}-${seq}-${noise}`;
}

let progressCounter = 0;
