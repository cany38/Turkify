import { NextRequest, NextResponse } from "next/server";
import type { SpotifyTrack } from "../../../../lib/types";
import { excludeLibrarySongs } from "../../../../lib/smart-queue";
import { spotifySimilarTracks } from "../../../../lib/spotify-web";

export const dynamic = "force-dynamic";

// Short-lived server cache: one artist lookup fans out into several Spotify
// calls, so repeats within the hour reuse the candidates instead of asking
// again. An empty answer (artist not found) is kept only briefly and a
// failure never, so a passing outage does not silence suggestions. The seed's
// own title is filtered per request, not cached.
const CACHE_TTL_MS = 60 * 60 * 1000;
const EMPTY_TTL_MS = 5 * 60 * 1000;
/** An artist lookup is never repeated for the same artist, so the cache is a
 *  fixed-size ring: the oldest entry leaves when a new one arrives, and a
 *  stale entry is dropped on the way past instead of piling up. */
const CACHE_MAX_ENTRIES = 200;
const similarCache = new Map<string, { expires: number; candidates: SpotifyTrack[] }>();

function rememberSimilar(artist: string, candidates: SpotifyTrack[]): void {
  similarCache.delete(artist);
  similarCache.set(artist, {
    expires: Date.now() + (candidates.length > 0 ? CACHE_TTL_MS : EMPTY_TTL_MS),
    candidates,
  });
  for (const [key, entry] of similarCache) {
    if (entry.expires <= Date.now()) similarCache.delete(key);
  }
  while (similarCache.size > CACHE_MAX_ENTRIES) {
    const oldest = similarCache.keys().next();
    if (oldest.done) break;
    similarCache.delete(oldest.value);
  }
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Similar tracks for a playing song, from the Spotify web player's artist
 * pages (no API key): the artist's own top tracks first, then those of its
 * closest related artists.
 *
 * The seed song itself is excluded. A failure (offline, Spotify changed its
 * web player) answers 502 with the real reason, which the player shows.
 */
export async function GET(request: NextRequest) {
  try {
    const artist = request.nextUrl.searchParams.get("artist")?.trim() ?? "";
    const title = request.nextUrl.searchParams.get("title")?.trim() ?? "";
    const rawLimit = Number.parseInt(request.nextUrl.searchParams.get("limit") ?? "", 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 30) : 12;
    if (!artist) return NextResponse.json({ results: [] });

    const cacheKey = normalizeText(artist);
    const cached = similarCache.get(cacheKey);
    let candidates: SpotifyTrack[];
    if (cached && cached.expires > Date.now()) {
      candidates = cached.candidates;
    } else {
      candidates = await spotifySimilarTracks(artist);
      rememberSimilar(cacheKey, candidates);
    }

    // The seed and every other version of it (slowed, sped up, remix, live,
    // remaster...) are never suggested, whoever uploaded them: the seed's
    // artist may be a YouTube channel, so it matches by title alone. The
    // answer also keeps only one version of each song. Same-artist songs come
    // first: the closest possible match to the seed.
    const seed = title ? [{ title, artist, artistUnverified: true }] : [];
    return NextResponse.json({ results: excludeLibrarySongs(candidates, seed).slice(0, limit) });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // The upstream wording stays in the log; the browser gets a sentence the
    // player can show, not another server's internals.
    console.error(`Spotify similar unavailable: ${reason}`);
    return NextResponse.json(
      { results: [], error: "Benzer sarkilar simdilik alinamiyor." },
      { status: 502 },
    );
  }
}
