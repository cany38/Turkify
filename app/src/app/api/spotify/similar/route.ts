import { NextRequest, NextResponse } from "next/server";
import type { SpotifyTrack } from "../../../../lib/types";

export const dynamic = "force-dynamic";

const TOKEN_URL = "https://accounts.spotify.com/api/token";
const SPOTIFY_SEARCH_URL = "https://api.spotify.com/v1/search";

// Short-lived server cache: one artist lookup fans out into several Spotify
// calls, so repeats within the hour reuse the merged answer instead of
// burning quota again.
const CACHE_TTL_MS = 60 * 60 * 1000;
const similarCache = new Map<string, { expires: number; results: SpotifyTrack[] }>();

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

async function getSpotifyToken(clientId: string, clientSecret: string): Promise<string | null> {
  if (!clientId || !clientSecret) return null;
  const now = Date.now();
  const cached = tokenCache.get(clientId);
  if (cached && now < cached.expiresAt - 60_000) return cached.token;
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    cache: "no-store",
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { access_token: string; expires_in: number };
  if (!data.access_token) return null;
  tokenCache.set(clientId, { token: data.access_token, expiresAt: now + data.expires_in * 1000 });
  return data.access_token;
}

interface SpotifyApiArtist {
  id: string;
  name: string;
  genres: string[];
}

interface SpotifyApiTrack {
  id: string;
  name: string;
  artists: { name: string }[];
  album: { name: string; images: { url: string }[] };
  duration_ms: number;
  external_urls: { spotify: string };
  preview_url: string | null;
}

function mapSpotifyTrack(item: SpotifyApiTrack): SpotifyTrack {
  return {
    id: `spotify-${item.id}`,
    title: item.name,
    artist: item.artists.map((a) => a.name).join(", ") || "Unknown artist",
    album: item.album.name,
    duration: Math.round(item.duration_ms / 1000),
    cover: item.album.images[0]?.url ?? "/covers/demo-01.svg",
    source: "spotify",
    externalUrl: item.external_urls.spotify,
    previewUrl: item.preview_url,
  };
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

async function searchTracks(token: string, query: string, limit: number): Promise<SpotifyApiTrack[]> {
  const url = new URL(SPOTIFY_SEARCH_URL);
  url.searchParams.set("q", query);
  url.searchParams.set("type", "track");
  url.searchParams.set("limit", String(limit));
  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { tracks?: { items: SpotifyApiTrack[] } };
  return data.tracks?.items ?? [];
}

async function searchArtist(token: string, artist: string): Promise<SpotifyApiArtist | null> {
  const url = new URL(SPOTIFY_SEARCH_URL);
  url.searchParams.set("q", `artist:"${artist}"`);
  url.searchParams.set("type", "artist");
  url.searchParams.set("limit", "1");
  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { artists?: { items: SpotifyApiArtist[] } };
  return data.artists?.items[0] ?? null;
}

/**
 * Similar tracks for a playing song, served only from endpoints the app
 * already uses (`/v1/search`). The deprecated recommendations endpoint is
 * deliberately not used.
 *
 * Order: more songs by the same artist first, then songs from the artist's
 * top genre. The seed song itself is excluded. Any failure (missing keys,
 * offline, quota) answers with an empty list so the player falls back to
 * local scoring instead of breaking playback.
 */
export async function GET(request: NextRequest) {
  try {
    const artist = request.nextUrl.searchParams.get("artist")?.trim() ?? "";
    const title = request.nextUrl.searchParams.get("title")?.trim() ?? "";
    const rawLimit = Number.parseInt(request.nextUrl.searchParams.get("limit") ?? "", 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 12) : 6;
    if (!artist) return NextResponse.json({ results: [] });

    const headerClientId = request.headers.get("x-spotify-client-id")?.trim() ?? "";
    const headerClientSecret = request.headers.get("x-spotify-client-secret")?.trim() ?? "";
    const clientId = headerClientId || process.env.SPOTIFY_CLIENT_ID || "";
    const clientSecret = headerClientSecret || process.env.SPOTIFY_CLIENT_SECRET || "";
    if (!clientId || !clientSecret) return NextResponse.json({ results: [] });

    const cacheKey = normalizeText(artist);
    const cached = similarCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
      return NextResponse.json({ results: cached.results.slice(0, limit) });
    }

    const token = await getSpotifyToken(clientId, clientSecret);
    if (!token) return NextResponse.json({ results: [] });

    const artistEntry = await searchArtist(token, artist);
    const artistName = artistEntry?.name ?? artist;
    const topGenre = artistEntry?.genres[0] ?? "";

    const [byArtist, byGenre] = await Promise.all([
      searchTracks(token, `artist:"${artistName}"`, 10),
      topGenre ? searchTracks(token, `genre:"${topGenre}"`, 10) : Promise.resolve([] as SpotifyApiTrack[]),
    ]);

    const seedTitle = normalizeText(title);
    const seedArtist = normalizeText(artistName);
    const seen = new Set<string>();
    const merged: SpotifyTrack[] = [];
    // Same-artist songs first: the closest possible match to the seed.
    for (const item of [...byArtist, ...byGenre]) {
      const spotifyId = item.id;
      if (!spotifyId || seen.has(spotifyId)) continue;
      seen.add(spotifyId);
      const mapped = mapSpotifyTrack(item);
      // The seed song must never be suggested back to itself, including
      // retitled versions (remaster, live, edit). Short titles skip the
      // substring rule so common words cannot wipe the whole answer.
      if (seedTitle) {
        const candidateTitle = normalizeText(mapped.title);
        const sameTitle = candidateTitle === seedTitle;
        const versionOfSeed = seedTitle.length >= 4 &&
          normalizeText(mapped.artist).includes(seedArtist) &&
          (candidateTitle.includes(seedTitle) || seedTitle.includes(candidateTitle));
        if (sameTitle || versionOfSeed) continue;
      }
      merged.push(mapped);
      if (merged.length >= limit) break;
    }

    similarCache.set(cacheKey, { expires: Date.now() + CACHE_TTL_MS, results: merged });
    return NextResponse.json({ results: merged });
  } catch {
    return NextResponse.json({ results: [] });
  }
}
