import type { WrappedSourceTrack, WrappedStats } from "./wrapped";
import type { WrappedAudioTrack } from "./wrapped-audio";
import { normalizeTwin, ownedTwinKey, type TwinSharedCity, type TwinGift, type TwinPeakWindow } from "./audio-twin-core";

export interface AudioTwinArtistInput {
  name: string;
  playCount: number;
  totalSeconds: number;
}

export interface AudioTwinRequest {
  year: number;
  topArtists: AudioTwinArtistInput[];
  ownedTrackKeys: string[];
  userPeakHour?: number;
}

export interface AudioTwinResult {
  available: true;
  year: number;
  sharedArtists: string[];
  city: TwinSharedCity | null;
  peakHours: TwinPeakWindow | null;
  userPeakHour: number | null;
  gift: TwinGift | null;
}

const CACHE_PREFIX = "turkify:wrapped:audio-twin:v1:";
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function hash(value: string): string {
  let result = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 0x01000193);
  }
  return (result >>> 0).toString(16);
}

export function audioTwinCacheKey(year: number, artists: AudioTwinArtistInput[]): string {
  const signature = artists.map((artist) => `${normalizeTwin(artist.name)}:${artist.playCount}`).join("|");
  return `${CACHE_PREFIX}${year}:${hash(signature)}`;
}

export function isAudioTwinResult(value: unknown): value is AudioTwinResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return result.available === true
    && Array.isArray(result.sharedArtists)
    && result.sharedArtists.length > 0
    && result.sharedArtists.every((name) => typeof name === "string" && name.length > 0);
}

export function readAudioTwinCache(year: number, artists: AudioTwinArtistInput[]): AudioTwinResult | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(audioTwinCacheKey(year, artists));
    if (!raw) return null;
    const cached = JSON.parse(raw) as { savedAt?: unknown; result?: unknown };
    if (typeof cached.savedAt !== "number" || Date.now() - cached.savedAt > CACHE_TTL_MS) return null;
    return isAudioTwinResult(cached.result) ? cached.result : null;
  } catch {
    return null;
  }
}

function writeAudioTwinCache(year: number, artists: AudioTwinArtistInput[], result: AudioTwinResult): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      audioTwinCacheKey(year, artists),
      JSON.stringify({ savedAt: Date.now(), result }),
    );
  } catch {
    // Wrapped still works when storage is full or disabled.
  }
}

export function buildAudioTwinRequest(stats: WrappedStats, tracks: WrappedSourceTrack[]): AudioTwinRequest {
  const owned = new Set<string>();
  for (const track of [...tracks, ...stats.topTracks]) {
    const key = ownedTwinKey(track.title, track.artist);
    if (key !== "|") owned.add(key);
  }
  return {
    year: stats.year,
    topArtists: stats.topArtists.slice(0, 15).map((artist) => ({
      name: artist.name,
      playCount: artist.plays,
      totalSeconds: artist.seconds,
    })),
    ownedTrackKeys: [...owned].slice(0, 5000),
    userPeakHour: stats.peakHour,
  };
}

export async function fetchAudioTwin(input: AudioTwinRequest, signal?: AbortSignal): Promise<AudioTwinResult | null> {
  const cached = readAudioTwinCache(input.year, input.topArtists);
  if (cached) return cached;
  try {
    const response = await fetch("/api/wrapped/audio-twin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      cache: "no-store",
      signal,
    });
    if (!response.ok) return null;
    const result: unknown = await response.json();
    if (!isAudioTwinResult(result)) return null;
    writeAudioTwinCache(input.year, input.topArtists, result);
    return result;
  } catch {
    return null;
  }
}

/** The existing Wrapped engine resolves and plays this real ListenBrainz gift. */
export function audioTwinGiftTrack(gift: TwinGift): WrappedAudioTrack {
  const query = new URLSearchParams({
    q: `${gift.trackName} ${gift.artistName}`,
    title: gift.trackName,
    artist: gift.artistName,
    format: "aac",
  });
  return {
    id: `audio-twin:${ownedTwinKey(gift.trackName, gift.artistName)}`,
    title: gift.trackName,
    artist: gift.artistName,
    url: `/api/stream?${query.toString()}`,
    duration: 0,
  };
}

export function formatTwinHour(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}
