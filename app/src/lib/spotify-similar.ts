import type { AudioFormat } from "./audio-format";
import type { ExternalTrack, LocalTrack, SpotifyKeys, Track } from "./types";

// Client side of `/api/spotify/similar`: fetches genre/artist-based similar
// tracks for the playing song and converts them into playable session tracks.
// Streaming needs no download: playback resolves through `/api/stream`.

const SESSION_TTL_MS = 30 * 60 * 1000;
const sessionCache = new Map<string, { expires: number; tracks: ExternalTrack[] }>();

export function normalizeSimilarKey(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function isExternalTrack(value: unknown): value is ExternalTrack {
  if (typeof value !== "object" || value === null) return false;
  const track = value as Record<string, unknown>;
  return (
    typeof track.id === "string" &&
    typeof track.title === "string" &&
    typeof track.artist === "string" &&
    (track.source === "spotify" || track.source === "youtube")
  );
}

/**
 * Similar Spotify tracks for the given seed. Never throws: missing keys,
 * offline and aborted requests all resolve to an empty list so the player
 * can fall back to local scoring.
 */
export async function fetchSimilarTracks(
  artist: string,
  title: string,
  keys: SpotifyKeys | null | undefined,
  limit: number,
  signal?: AbortSignal,
): Promise<ExternalTrack[]> {
  const seedArtist = artist.trim();
  if (!seedArtist || !keys?.clientId || !keys?.clientSecret) return [];
  const cacheKey = normalizeSimilarKey(seedArtist);
  const cached = sessionCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.tracks.slice(0, limit);
  try {
    const params = new URLSearchParams({
      artist: seedArtist,
      title: title.trim(),
      limit: String(limit),
    });
    const res = await fetch(`/api/spotify/similar?${params.toString()}`, {
      signal,
      headers: {
        "x-spotify-client-id": keys.clientId,
        "x-spotify-client-secret": keys.clientSecret,
      },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { results?: unknown };
    const tracks = Array.isArray(data.results) ? data.results.filter(isExternalTrack) : [];
    sessionCache.set(cacheKey, { expires: Date.now() + SESSION_TTL_MS, tracks });
    return tracks.slice(0, limit);
  } catch {
    return [];
  }
}

/** Stream address of a Spotify record; shared shape with the search flow. */
export function spotifyStreamUrl(track: ExternalTrack, format: AudioFormat): string {
  const durationParam = track.duration > 0 ? `&duration=${Math.round(track.duration)}` : "";
  return `/api/stream?q=${encodeURIComponent(`${track.title} ${track.artist}`)}&title=${encodeURIComponent(track.title)}&artist=${encodeURIComponent(track.artist)}&format=${format}${durationParam}`;
}

/** Turns a similar record into a playable session track without downloading. */
export function toStreamedTrack(track: ExternalTrack, format: AudioFormat): LocalTrack {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    duration: track.duration,
    cover: track.cover,
    source: "local",
    objectUrl: spotifyStreamUrl(track, format),
    origin: track.source,
  };
}

/**
 * Whether the session track is a non-downloaded stream: it resolves through
 * `/api/stream` and owns no file. Download ticks must stay off for these,
 * even when no external record is known for them.
 */
export function isStreamedSessionTrack(track: Track | null | undefined): boolean {
  if (!track || track.source !== "local") return false;
  return (track.objectUrl ?? "").startsWith("/api/stream");
}

/** Restores the catalog record needed by Download from a streamed session track. */
export function streamedTrackToExternal(track: Track | null | undefined): ExternalTrack | undefined {
  if (!isStreamedSessionTrack(track) || track?.source !== "local" || !track.origin) return undefined;
  if (track.origin === "spotify") {
    const spotifyId = track.id.replace(/^spotify-/, "");
    return {
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      duration: track.duration,
      cover: track.cover,
      source: "spotify",
      externalUrl: `https://open.spotify.com/track/${spotifyId}`,
      previewUrl: null,
    };
  }
  const videoId = track.id.replace(/^youtube-/, "");
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    duration: track.duration,
    cover: track.cover,
    source: "youtube",
    videoId,
    externalUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}
