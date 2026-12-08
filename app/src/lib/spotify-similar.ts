import type { AudioFormat } from "./audio-format";
import type { ExternalTrack, LocalTrack, Track } from "./types";

// Client side of `/api/spotify/similar`: fetches genre/artist-based similar
// tracks for the playing song and converts them into playable session tracks.
// Streaming needs no download: playback resolves through `/api/stream`.

const SESSION_TTL_MS = 30 * 60 * 1000;
/** An empty answer (artist unknown to Spotify) is asked again soon; errors are never kept. */
const EMPTY_TTL_MS = 2 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;
const sessionCache = new Map<
  string,
  { expires: number; tracks: ExternalTrack[]; relatedArtists: string[] }
>();

function rememberSimilarSession(cacheKey: string, tracks: ExternalTrack[], relatedArtists: string[]): void {
  const now = Date.now();
  sessionCache.delete(cacheKey);
  sessionCache.set(cacheKey, {
    expires: now + (tracks.length > 0 ? SESSION_TTL_MS : EMPTY_TTL_MS),
    tracks,
    relatedArtists,
  });
  for (const [key, entry] of sessionCache) {
    if (entry.expires <= now) sessionCache.delete(key);
  }
  while (sessionCache.size > CACHE_MAX_ENTRIES) {
    const oldest = sessionCache.keys().next();
    if (oldest.done) break;
    sessionCache.delete(oldest.value);
  }
}

/** Similar tracks, or the real reason none came. Aborted requests carry neither. */
export interface SimilarResult {
  tracks: ExternalTrack[];
  /** Spotify's five closest related artists; used to spot the same names in the library. */
  relatedArtists?: string[];
  error?: string;
}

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
 * Similar Spotify tracks for the given seed. Never throws: a failed request
 * answers no tracks plus the reason, so the player can show what broke.
 * Answers are cached per artist and title, since the server leaves the seed
 * song and its versions out of each answer.
 */
export async function fetchSimilarTracks(
  artist: string,
  title: string,
  limit: number,
  signal?: AbortSignal,
  videoId?: string,
): Promise<SimilarResult> {
  const seedArtist = ensureWellFormed(artist).trim();
  const seedTitle = ensureWellFormed(title).trim();
  const seedVideoId = ensureWellFormed(videoId ?? "").trim();
  if (!seedArtist) return { tracks: [] };
  const cacheKey = `${normalizeSimilarKey(seedArtist)}\n${normalizeSimilarKey(seedTitle)}\n${normalizeSimilarKey(seedVideoId)}`;
  const cached = sessionCache.get(cacheKey);
  if (cached) {
    if (cached.expires > Date.now()) {
      return { tracks: cached.tracks.slice(0, limit), relatedArtists: cached.relatedArtists };
    }
    // Expired: drop it on the way past, not only when something new is added.
    sessionCache.delete(cacheKey);
  }
  try {
    const params = new URLSearchParams({
      artist: seedArtist,
      title: seedTitle,
      limit: String(limit),
    });
    if (seedVideoId) params.set("videoId", seedVideoId);
    const res = await fetch(`/api/spotify/similar?${params.toString()}`, { signal });
    const data = (await res.json().catch(() => ({}))) as {
      results?: unknown;
      relatedArtists?: unknown;
      error?: unknown;
    };
    if (!res.ok) {
      const reason = typeof data.error === "string" && data.error.trim() ? data.error.trim() : `HTTP ${res.status}`;
      return { tracks: [], error: reason };
    }
    const tracks = Array.isArray(data.results) ? data.results.filter(isExternalTrack) : [];
    const relatedArtists = Array.isArray(data.relatedArtists)
      ? [...new Set(data.relatedArtists.filter((name): name is string => typeof name === "string" && name.trim().length > 0))]
      : [];
    rememberSimilarSession(cacheKey, tracks, relatedArtists);
    return { tracks: tracks.slice(0, limit), relatedArtists };
  } catch (err) {
    if (signal?.aborted) return { tracks: [] };
    return { tracks: [], error: err instanceof Error && err.message ? err.message : String(err) };
  }
}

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

/** Stream address of an external record; shared shape with the search flow. */
export function spotifyStreamUrl(track: ExternalTrack, format: AudioFormat): string {
  // A YouTube hit carries an exact video id: address it directly instead of
  // searching by title, which could land on the wrong version.
  if (track.source === "youtube") {
    return `/api/stream?v=${encodeURIComponent(track.videoId)}&format=${format}`;
  }
  const title = ensureWellFormed(track.title);
  const artist = ensureWellFormed(track.artist);
  const durationParam = track.duration > 0 ? `&duration=${Math.round(track.duration)}` : "";
  return `/api/stream?q=${safeEncodeURIComponent(`${title} ${artist}`)}&title=${safeEncodeURIComponent(title)}&artist=${safeEncodeURIComponent(artist)}&format=${format}${durationParam}`;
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
    ...(track.podcast ? { podcast: true } : {}),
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
  // Instagram rows stream from the phone's resolver; the downloader keeps
  // their catalog id (`instagram-<shortcode>`), so the shortcode is the id.
  if (track.origin === "instagram") {
    const shortcode = track.id.replace(/^instagram-/, "");
    return {
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      duration: track.duration,
      cover: track.cover,
      source: "instagram",
      shortcode,
      externalUrl: `https://www.instagram.com/p/${shortcode}/`,
      ...(track.podcast ? { podcast: true } : {}),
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
    ...(track.podcast ? { podcast: true } : {}),
  };
}
