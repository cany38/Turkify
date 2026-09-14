/** Track info gathered from the `/v1/tracks?ids=` endpoint with the user's keys. */
export interface TrackDetail {
  album: string;
  cover: string;
}

const TOKEN_URL = "https://accounts.spotify.com/api/token";
const TRACKS_URL = "https://api.spotify.com/v1/tracks";
// The batch endpoint takes at most 50 ids per request.
const PAGE_SIZE = 50;
// No wait between requests; but the whole run is capped against hangs.
const TOTAL_TIMEOUT_MS = 60_000;

interface SpotifyDetailTrack {
  id?: string;
  album?: {
    name?: string;
    images?: { url?: string }[];
  };
}

/** The search endpoint's `getSpotifyToken` pattern; returns null when unavailable. */
async function getAppToken(clientId: string, clientSecret: string, timeoutMs: number): Promise<string | null> {
  try {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(TOKEN_URL, {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { access_token: string; expires_in: number };
      if (!data.access_token) return null;
      return data.access_token;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/**
 * Collects album name and cover for the ids; never throws.
 *
 * Empty keys or an unobtainable token return an empty Map. A failing page
 * (403/429/dropped connection) returns the Map gathered so far; the route
 * falls back to the existing backup for the rest.
 */
export async function fetchTrackDetails(
  ids: string[],
  clientId: string,
  clientSecret: string,
): Promise<Map<string, TrackDetail>> {
  const details = new Map<string, TrackDetail>();
  if (!clientId || !clientSecret) return details;
  const clean = ids.filter((id) => id.trim().length > 0);
  if (clean.length === 0) return details;
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  const token = await getAppToken(clientId, clientSecret, TOTAL_TIMEOUT_MS);
  if (!token) return details;
  for (let start = 0; start < clean.length; start += PAGE_SIZE) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const chunk = clean.slice(start, start + PAGE_SIZE);
    const url = new URL(TRACKS_URL);
    url.searchParams.set("ids", chunk.join(","));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) {
        console.error(`Spotify track details unavailable (${res.status}).`);
        return details;
      }
      const data = (await res.json()) as { tracks?: (SpotifyDetailTrack | null)[] };
      for (const item of data.tracks ?? []) {
        const id = item?.id;
        const album = item?.album?.name;
        const cover = item?.album?.images?.[0]?.url;
        // A missing one adds no record; the route falls back.
        if (!id || !album || !cover) continue;
        details.set(id, { album, cover });
      }
    } catch (error) {
      console.error(
        `Spotify track details unavailable: ${error instanceof Error ? error.message : "unknown error"}`,
      );
      return details;
    } finally {
      clearTimeout(timer);
    }
  }
  return details;
}
