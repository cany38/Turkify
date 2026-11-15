import type { ExternalTrack } from "./types";

/**
 * Ensures a string has no lone surrogate code points, avoiding `URIError: URI malformed`
 * when encoding or matching.
 */
export function ensureWellFormed(value: string): string {
  if (typeof value !== "string") return "";
  if (typeof (value as unknown as { toWellFormed?: () => string }).toWellFormed === "function") {
    return value.toWellFormed();
  }
  return value.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "\uFFFD",
  );
}

export function safeEncodeURIComponent(value: string): string {
  try {
    return encodeURIComponent(ensureWellFormed(value));
  } catch {
    return encodeURIComponent(value.replace(/[\uD800-\uDFFF]/g, ""));
  }
}

/** Similar tracks, or the real reason none came. Aborted requests carry neither. */
export interface SimilarResult {
  tracks: ExternalTrack[];
  error?: string;
}

/**
 * iOS has no Spotify "similar" endpoint, so the seed artist is searched instead:
 * their own Spotify hits stand in for the related-artist list. A Discover row's
 * YouTube half is fetched separately, so only Spotify is asked here.
 */
export async function fetchSimilarTracks(
  artist: string,
  _title: string,
  limit: number,
  signal?: AbortSignal,
): Promise<SimilarResult> {
  const seed = artist.trim();
  if (!seed) return { tracks: [] };
  try {
    const res = await fetch(`/api/search?q=${encodeURIComponent(seed)}&sources=spotify`, { signal });
    if (!res.ok) return { tracks: [], error: `HTTP ${res.status}` };
    const data = (await res.json().catch(() => ({}))) as { results?: unknown };
    const tracks = Array.isArray(data.results) ? (data.results as ExternalTrack[]) : [];
    return { tracks: tracks.slice(0, limit) };
  } catch (err) {
    if (signal?.aborted) return { tracks: [] };
    return { tracks: [], error: err instanceof Error && err.message ? err.message : String(err) };
  }
}
