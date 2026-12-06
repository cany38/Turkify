import type { LocalTrack, Track } from "./types";

export const PLAYBACK_SESSION_KEY = "turkify:playback:v1";
export const PLAYBACK_SESSION_VERSION = 1;

interface StoredStreamTrack {
  title: string;
  artist: string;
  album: string;
  duration: number;
  cover: string;
  origin: "spotify" | "youtube";
  url: string;
  /** A streamed video podcast: keeps its badge and video window across a reload. */
  podcast?: boolean;
  /** Video height in pixels of a streamed video podcast; absent for audio-only. */
  videoHeight?: number;
}

export interface PlaybackSession {
  version: 1;
  trackId: string;
  contextKey: string;
  position: number;
  savedAt: number;
  fileName?: string;
  stream?: StoredStreamTrack;
}

const MAX_TEXT = 500;
const MAX_POSITION = 7 * 24 * 60 * 60;

function boundedText(value: unknown, max = MAX_TEXT): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max
    ? value
    : null;
}

function boundedString(value: unknown, max = MAX_TEXT): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

function safeNumber(value: unknown, max = MAX_POSITION): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max
    ? value
    : null;
}

function safeVideoHeight(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 4320
    ? value
    : undefined;
}

function isSafeStreamUrl(value: unknown): value is string {
  return typeof value === "string" &&
    value.length <= 2_000 &&
    value.startsWith("/api/stream?");
}

function parseStream(value: unknown): StoredStreamTrack | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const item = value as Record<string, unknown>;
  const title = boundedText(item.title);
  const artist = boundedString(item.artist);
  const album = boundedString(item.album);
  const cover = boundedString(item.cover, 2_000);
  const duration = safeNumber(item.duration);
  const origin = item.origin === "spotify" || item.origin === "youtube"
    ? item.origin
    : null;
  if (!title || artist === null || album === null || cover === null || duration === null || !origin || !isSafeStreamUrl(item.url)) {
    return undefined;
  }
  const videoHeight = safeVideoHeight(item.videoHeight);
  return {
    title,
    artist,
    album,
    duration,
    cover,
    origin,
    url: item.url,
    ...(item.podcast === true ? { podcast: true } : {}),
    ...(videoHeight ? { videoHeight } : {}),
  };
}

export function buildPlaybackSession(
  track: Track,
  contextKey: string,
  position: number,
  savedAt = Date.now(),
): PlaybackSession | null {
  const trackId = boundedText(track.id);
  const safeContext = boundedText(contextKey, 200);
  const safePosition = safeNumber(position);
  const safeSavedAt = safeNumber(savedAt, Number.MAX_SAFE_INTEGER);
  if (!trackId || trackId.startsWith("blob:") || !safeContext || safePosition === null || safeSavedAt === null) {
    return null;
  }

  const fileName = track.source === "local"
    ? boundedText(track.fileName, 260) ?? undefined
    : undefined;
  const stream = track.source === "local" &&
      track.origin &&
      isSafeStreamUrl(track.objectUrl)
    ? parseStream({
        title: track.title,
        artist: track.artist,
        album: track.album,
        duration: track.duration,
        cover: track.cover,
        origin: track.origin,
        url: track.objectUrl,
        podcast: track.podcast,
        videoHeight: track.videoHeight,
      })
    : undefined;

  // Without a persistent file id or a re-resolvable stream, a blob session
  // cannot reopen; the temporary address is never recorded.
  if (track.source === "local" && track.objectUrl?.startsWith("blob:") && !fileName) {
    return null;
  }

  return {
    version: PLAYBACK_SESSION_VERSION,
    trackId,
    contextKey: safeContext,
    position: safePosition,
    savedAt: safeSavedAt,
    ...(fileName ? { fileName } : {}),
    ...(stream ? { stream } : {}),
  };
}

export function parsePlaybackSession(raw: string | null): PlaybackSession | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const item = parsed as Record<string, unknown>;
    if (item.version !== PLAYBACK_SESSION_VERSION) return null;
    const trackId = boundedText(item.trackId);
    const contextKey = boundedText(item.contextKey, 200);
    const position = safeNumber(item.position);
    const savedAt = safeNumber(item.savedAt, Number.MAX_SAFE_INTEGER);
    if (!trackId || trackId.startsWith("blob:") || !contextKey || position === null || savedAt === null) {
      return null;
    }
    const fileName = item.fileName === undefined
      ? undefined
      : boundedText(item.fileName, 260) ?? null;
    if (fileName === null) return null;
    const stream = item.stream === undefined ? undefined : parseStream(item.stream);
    if (item.stream !== undefined && !stream) return null;
    return {
      version: PLAYBACK_SESSION_VERSION,
      trackId,
      contextKey,
      position,
      savedAt,
      ...(fileName ? { fileName } : {}),
      ...(stream ? { stream } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Every id a stored track may be found under: itself, the id it was renamed
 * to, and ids that were renamed to it. Mirrors the queue restore alias rule.
 */
function idsForSessionRestore(id: string, idMapping?: Record<string, string>): string[] {
  const ids = new Set<string>([id]);
  const mapped = idMapping?.[id];
  if (mapped) ids.add(mapped);
  for (const [from, to] of Object.entries(idMapping ?? {})) {
    if (to === id) ids.add(from);
  }
  return [...ids];
}

export function resolvePlaybackTrack(
  session: PlaybackSession,
  pool: Track[],
  idMapping?: Record<string, string>,
): Track | null {
  const ids = idsForSessionRestore(session.trackId, idMapping);

  for (const id of ids) {
    const exact = pool.find((track) => track.id === id);
    if (exact) return exact;
  }

  if (session.fileName) {
    const byFile = pool.find(
      (track) => track.source === "local" && track.fileName === session.fileName,
    );
    if (byFile) return byFile;
  }

  for (const id of ids) {
    const byExternalId = pool.find(
      (track) => track.source === "local" && track.externalId === id,
    );
    if (byExternalId) return byExternalId;
  }

  if (!session.stream) return null;
  const stream = session.stream;
  const restored: LocalTrack = {
    id: session.trackId,
    title: stream.title,
    artist: stream.artist,
    album: stream.album,
    duration: stream.duration,
    cover: stream.cover,
    source: "local",
    objectUrl: stream.url,
    origin: stream.origin,
    ...(stream.podcast ? { podcast: true } : {}),
    ...(stream.videoHeight ? { videoHeight: stream.videoHeight } : {}),
  };
  return restored;
}

export function loadPlaybackSession(): PlaybackSession | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return null;
    return parsePlaybackSession(window.localStorage.getItem(PLAYBACK_SESSION_KEY));
  } catch {
    return null;
  }
}

export function savePlaybackSession(
  track: Track,
  contextKey: string,
  position: number,
): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    const session = buildPlaybackSession(track, contextKey, position);
    if (!session) return false;
    window.localStorage.setItem(PLAYBACK_SESSION_KEY, JSON.stringify(session));
    return true;
  } catch {
    return false;
  }
}

export function clearPlaybackSession(): void {
  try {
    if (typeof window !== "undefined" && "localStorage" in window) {
      window.localStorage.removeItem(PLAYBACK_SESSION_KEY);
    }
  } catch {
    // With storage off, playback still continues inside the session.
  }
}
