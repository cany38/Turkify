/**
 * Turkify Wrapped's local data layer.
 *
 * Everything here is deterministic and keyless: the yearly record, the
 * season gate and the statistics are computed from what the device already
 * stores. iTunes enrichment lives in wrapped-meta.ts; this module never
 * performs network work.
 */

import type { ListeningHistory } from "./listening-history";
import { PLAYLIST_HISTORY_PREFIX } from "./listening-history";
import type { WrappedMeta } from "./wrapped-meta";

export const WRAPPED_YEARLY_KEY = "turkify:wrapped-yearly:v1";
export const WRAPPED_AGE_KEY = "turkify:wrapped-age:v1";
export const WRAPPED_META_CACHE_KEY = "turkify:wrapped-meta-cache:v1";

export interface WrappedYearlyTrack extends Partial<WrappedSourceTrack> {
  plays: number;
  seconds: number;
  lastPlayed: number;
}

export interface WrappedYearlyRecord {
  tracks: Record<string, WrappedYearlyTrack>;
  /** Video and audio-only podcast listening; never enters the music rankings. */
  nonMusicSeconds: number;
  /** 24 local-hour buckets. */
  hours: number[];
  /** 12 local-month buckets. */
  months: number[];
}

export type WrappedYearlyStore = Record<string, WrappedYearlyRecord>;

export function emptyYearlyRecord(): WrappedYearlyRecord {
  return {
    tracks: {},
    nonMusicSeconds: 0,
    hours: Array.from({ length: 24 }, () => 0),
    months: Array.from({ length: 12 }, () => 0),
  };
}

/** 1 December through 31 December, local time; January hides it again. */
export function isWrappedSeason(now: Date = new Date()): boolean {
  return now.getMonth() === 11;
}

export function getWrappedYear(now: Date = new Date()): number {
  return now.getFullYear();
}

export interface WrappedOverride {
  active: boolean;
  year: number | null;
}

/** Only an explicit query parameter may bypass the seasonal gate. */
export function parseWrappedOverride(search: string): WrappedOverride {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  } catch {
    return { active: false, year: null };
  }
  const flag = params.get("wrapped");
  const rawYear = params.get("wrappedYear");
  let year: number | null = null;
  if (rawYear !== null && /^\d{4}$/.test(rawYear)) {
    const parsed = Number(rawYear);
    if (parsed >= 2000 && parsed <= 2100) year = parsed;
  }
  const active = flag === "1" || flag === "true" || year !== null;
  return { active, year: active ? year : null };
}

export function resolveWrappedVisibility(
  now: Date = new Date(),
  search = "",
): { visible: boolean; year: number } {
  const override = parseWrappedOverride(search);
  return {
    visible: override.active || isWrappedSeason(now),
    year: override.year ?? getWrappedYear(now),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normaliseBuckets(value: unknown, length: number): number[] {
  const source = Array.isArray(value) ? value : [];
  return Array.from({ length }, (_, index) => Math.round(safeCount(source[index])));
}

function safeText(value: unknown, maxLength: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength ? value : undefined;
}

function yearlyTrackDetails(entry: Record<string, unknown>): Partial<WrappedSourceTrack> {
  const title = safeText(entry.title, 500);
  const artist = safeText(entry.artist, 500);
  const album = safeText(entry.album, 500);
  const cover = safeText(entry.cover, 2048);
  const duration = safeCount(entry.duration);
  return {
    ...(title ? { title } : {}),
    ...(artist !== undefined ? { artist } : {}),
    ...(album !== undefined ? { album } : {}),
    ...(cover !== undefined ? { cover } : {}),
    ...(duration > 0 ? { duration } : {}),
  };
}

/** Storage is untrusted: damaged years, tracks and buckets are dropped. */
export function parseWrappedYearly(raw: unknown): WrappedYearlyStore {
  if (!isObject(raw)) return {};
  const store: WrappedYearlyStore = {};
  for (const [year, value] of Object.entries(raw)) {
    if (!/^\d{4}$/.test(year) || !isObject(value)) continue;
    const tracks: Record<string, WrappedYearlyTrack> = {};
    if (isObject(value.tracks)) {
      for (const [id, entry] of Object.entries(value.tracks)) {
        if (!id || id.length > 512 || !isObject(entry)) continue;
        const plays = safeCount(entry.plays);
        const seconds = safeCount(entry.seconds);
        const lastPlayed = safeCount(entry.lastPlayed);
        if (plays > 0 || seconds > 0) {
          tracks[id] = { ...yearlyTrackDetails(entry), plays, seconds, lastPlayed };
        }
      }
    }
    store[year] = {
      tracks,
      nonMusicSeconds: safeCount(value.nonMusicSeconds),
      hours: normaliseBuckets(value.hours, 24),
      months: normaliseBuckets(value.months, 12),
    };
  }
  return store;
}

export function loadWrappedYearly(): WrappedYearlyStore {
  try {
    if (typeof window === "undefined") return {};
    return parseWrappedYearly(JSON.parse(window.localStorage.getItem(WRAPPED_YEARLY_KEY) ?? "{}"));
  } catch {
    return {};
  }
}

export function saveWrappedYearly(store: WrappedYearlyStore): boolean {
  try {
    if (typeof window === "undefined") return false;
    window.localStorage.setItem(WRAPPED_YEARLY_KEY, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}

function readAgeMap(): Record<string, number> {
  try {
    if (typeof window === "undefined") return {};
    const parsed: unknown = JSON.parse(window.localStorage.getItem(WRAPPED_AGE_KEY) ?? "{}");
    if (!isObject(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([year, age]) =>
      /^\d{4}$/.test(year) && typeof age === "number" && Number.isFinite(age),
    )) as Record<string, number>;
  } catch {
    return {};
  }
}

export function readPreviousWrappedAge(year: number): number | null {
  const value = readAgeMap()[String(year)];
  return typeof value === "number" ? value : null;
}

/** The next December compares against this year's age. */
export function saveWrappedAge(year: number, age: number | null): boolean {
  if (age === null || !Number.isFinite(age)) return false;
  try {
    if (typeof window === "undefined") return false;
    const ages = readAgeMap();
    window.localStorage.setItem(WRAPPED_AGE_KEY, JSON.stringify({ ...ages, [String(year)]: Math.round(age) }));
    return true;
  } catch {
    return false;
  }
}

/**
 * A counted listen adds one play, at least 30 seconds and one tick in the
 * local hour/month buckets. Returns a new store; the caller persists it.
 */
export function addYearlyListen(
  store: WrappedYearlyStore,
  trackId: string,
  at: number,
  seconds = 30,
  details?: WrappedSourceTrack,
): WrappedYearlyStore {
  if (!trackId || trackId.length > 512 || !Number.isFinite(at)) return store;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return store;
  const year = String(date.getFullYear());
  const base = parseWrappedYearly(store);
  const previous = base[year] ?? emptyYearlyRecord();
  const track = previous.tracks[trackId] ?? { plays: 0, seconds: 0, lastPlayed: 0 };
  const hours = [...previous.hours];
  const months = [...previous.months];
  hours[date.getHours()] = (hours[date.getHours()] ?? 0) + 1;
  months[date.getMonth()] = (months[date.getMonth()] ?? 0) + 1;
  return {
    ...base,
    [year]: {
      tracks: {
        ...previous.tracks,
        [trackId]: {
          ...track,
          ...(details
            ? {
                title: details.title,
                artist: details.artist,
                album: details.album,
                cover: details.cover,
                duration: details.duration,
              }
            : {}),
          plays: track.plays + 1,
          seconds: track.seconds + Math.max(0, Math.round(seconds)),
          lastPlayed: at,
        },
      },
      nonMusicSeconds: previous.nonMusicSeconds,
      hours,
      months,
    },
  };
}

/**
 * Adds listened seconds after the 30-second mark without inventing a play.
 * The play was already counted when the threshold was crossed.
 */
export function addYearlySeconds(
  store: WrappedYearlyStore,
  trackId: string,
  at: number,
  seconds: number,
): WrappedYearlyStore {
  if (!trackId || trackId.length > 512 || !Number.isFinite(at) || !Number.isFinite(seconds) || seconds <= 0) {
    return store;
  }
  const year = String(new Date(at).getFullYear());
  const base = parseWrappedYearly(store);
  const existingRecord = base[year];
  // Unknown ids are ignored inside an existing year, but a pending listen that
  // crosses New Year's Eve is allowed to open the new year's record.
  if (existingRecord && !existingRecord.tracks[trackId]) return store;
  const record = existingRecord ?? emptyYearlyRecord();
  const track = record.tracks[trackId] ?? { plays: 0, seconds: 0, lastPlayed: 0 };
  return {
    ...base,
    [year]: {
      ...record,
      tracks: {
        ...record.tracks,
        [trackId]: {
          ...track,
          seconds: track.seconds + Math.round(seconds),
          lastPlayed: Math.max(track.lastPlayed, at),
        },
      },
    },
  };
}

/** Adds real watched/listened time for videos and audio-only podcasts. */
export function addYearlyNonMusicSeconds(
  store: WrappedYearlyStore,
  at: number,
  seconds: number,
): WrappedYearlyStore {
  if (!Number.isFinite(at) || !Number.isFinite(seconds) || seconds <= 0) return store;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return store;
  const year = String(date.getFullYear());
  const base = parseWrappedYearly(store);
  const record = base[year] ?? emptyYearlyRecord();
  return {
    ...base,
    [year]: {
      ...record,
      nonMusicSeconds: record.nonMusicSeconds + Math.round(seconds),
    },
  };
}

/** Carries a renamed track's yearly plays to its stable id. */
export function remapWrappedYearlyKeys(
  store: WrappedYearlyStore,
  mapping: Record<string, string>,
): WrappedYearlyStore | null {
  let moved = false;
  const next: WrappedYearlyStore = {};
  for (const [year, record] of Object.entries(parseWrappedYearly(store))) {
    const tracks: Record<string, WrappedYearlyTrack> = { ...record.tracks };
    for (const [from, to] of Object.entries(mapping)) {
      if (from === to || !to || !Object.hasOwn(tracks, from)) continue;
      const previous = tracks[from];
      const current = tracks[to];
      tracks[to] = current
        ? {
            ...previous,
            ...current,
            plays: current.plays + previous.plays,
            seconds: current.seconds + previous.seconds,
            lastPlayed: Math.max(current.lastPlayed, previous.lastPlayed),
          }
        : previous;
      delete tracks[from];
      moved = true;
    }
    next[year] = { ...record, tracks };
  }
  return moved ? next : null;
}

export interface WrappedSourceTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  cover: string;
  duration: number;
  externalId?: string;
}

/** Demo art, logo art and inline SVG are not a photo of the music. */
export function isPlaceholderCover(url: string | null | undefined): boolean {
  if (typeof url !== "string") return true;
  const value = url.trim().toLocaleLowerCase("en-US");
  if (!value) return true;
  if (value.startsWith("data:image/svg+xml")) return true;
  const path = value.split("?")[0] ?? value;
  return path.includes("/covers/demo-")
    || path.includes("turkify-logo")
    || path.includes("/icon-")
    || path.endsWith("/icon.png")
    || path.includes("apple-touch-icon")
    || path.includes("/placeholder");
}

/** Real local art stays first; iTunes 600×600 fills an empty placeholder. */
export function resolveWrappedCover(
  localCover: string | null | undefined,
  metaCover: string | null | undefined,
): string {
  if (!isPlaceholderCover(localCover)) return localCover as string;
  if (!isPlaceholderCover(metaCover)) return metaCover as string;
  return localCover ?? metaCover ?? "";
}

export interface WrappedTrackStat extends WrappedSourceTrack {
  plays: number;
  seconds: number;
  minutes: number;
  sharePercent: number;
  lastPlayed: number;
}

export interface WrappedArtistStat {
  name: string;
  plays: number;
  seconds: number;
  minutes: number;
  sharePercent: number;
  cover: string;
  topTrack: WrappedTrackStat | null;
}

export interface WrappedAlbumStat {
  album: string;
  artist: string;
  cover: string;
  plays: number;
  seconds: number;
  minutes: number;
}

export type WrappedSoundStatus = "married" | "devoted" | "wanderer";
export type WrappedPlace = "afterHours" | "firstLight" | "daylight" | "evening";

export interface WrappedStats {
  year: number;
  hasData: boolean;
  totalSeconds: number;
  totalMinutes: number;
  totalPlays: number;
  uniqueArtists: number;
  uniqueTracks: number;
  topArtists: WrappedArtistStat[];
  topTracks: WrappedTrackStat[];
  topAlbum: WrappedAlbumStat | null;
  topGenre: string | null;
  listeningAge: number | null;
  ageDelta: number | null;
  soundStatus: WrappedSoundStatus;
  listeningPlace: WrappedPlace;
  peakHour: number;
  hours: number[];
  months: number[];
}

interface WrappedMergeInput {
  year: number;
  tracks: WrappedSourceTrack[];
  history: ListeningHistory;
  yearly?: WrappedYearlyStore;
  meta?: Record<string, WrappedMeta>;
}

function finiteDuration(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function storedSourceTrack(id: string, stored: WrappedYearlyTrack): WrappedSourceTrack {
  return {
    id,
    title: stored.title ?? historySourceTrack(id).title,
    artist: stored.artist ?? "",
    album: stored.album ?? "",
    cover: stored.cover ?? "",
    duration: finiteDuration(stored.duration),
  };
}

function historySourceTrack(id: string): WrappedSourceTrack {
  const extension = /\.[a-z0-9]{1,6}$/i.exec(id)?.[0] ?? "";
  const stem = extension ? id.slice(0, -extension.length) : id;
  const candidate = stem.replace(/^(?:disk|download|youtube|spotify)[-:]/i, "").trim();
  // An opaque library uuid is not a title; show the play without pretending
  // the id is a song name.
  const title = !candidate || /^[0-9a-f-]{20,}$/i.test(candidate) ? "?" : candidate;
  return {
    id,
    title,
    artist: "",
    album: "",
    cover: "",
    duration: 0,
  };
}

function rankTrackRows(input: WrappedMergeInput): WrappedTrackStat[] {
  const record = input.yearly?.[String(input.year)];
  const storedTracks = record?.tracks ?? {};
  const canonicalId = (id: string): string => id.normalize("NFC");
  const isCurrentYearHistory = (lastPlayed: number): boolean => {
    if (!Number.isFinite(lastPlayed) || lastPlayed <= 0) return false;
    const date = new Date(lastPlayed);
    return !Number.isNaN(date.getTime()) && date.getFullYear() === input.year;
  };

  // macOS stores Japanese file names decomposed (NFD) while Windows keeps
  // them composed (NFC). Matching on the canonical form keeps one song from
  // splitting into two rows or losing its history on the other platform.
  const historyByCanonical = new Map<string, { id: string; entry: ListeningHistory[string] }>();
  for (const [id, entry] of Object.entries(input.history)) {
    if (!entry || !Number.isFinite(entry.count) || entry.count < 0) continue;
    // A playlist listen is not a song; it only ranks playlists on Home.
    if (id.startsWith(PLAYLIST_HISTORY_PREFIX)) continue;
    const key = canonicalId(id);
    const previous = historyByCanonical.get(key);
    historyByCanonical.set(key, previous
      ? {
          id: previous.id,
          entry: {
            count: previous.entry.count + entry.count,
            lastPlayed: Math.max(previous.entry.lastPlayed, entry.lastPlayed),
          },
        }
      : { id, entry });
  }

  const storedByCanonical = new Map<string, { id: string; entry: WrappedYearlyTrack }>();
  for (const [id, entry] of Object.entries(storedTracks)) {
    const key = canonicalId(id);
    const previous = storedByCanonical.get(key);
    storedByCanonical.set(key, previous
      ? {
          id: previous.id,
          entry: {
            ...previous.entry,
            ...entry,
            plays: previous.entry.plays + entry.plays,
            seconds: previous.entry.seconds + entry.seconds,
            lastPlayed: Math.max(previous.entry.lastPlayed, entry.lastPlayed),
          },
        }
      : { id, entry });
  }

  // A streamed song and its downloaded file are two ids for the same music.
  // Prefer the downloaded id so its local audio and artwork stay available,
  // then fold both listening histories into that one row.
  const downloadedByExternalId = new Map<string, string>();
  for (const track of input.tracks) {
    if (!track.externalId) continue;
    const externalKey = canonicalId(track.externalId);
    const downloadedKey = canonicalId(track.id);
    if (externalKey !== downloadedKey && !downloadedByExternalId.has(externalKey)) {
      downloadedByExternalId.set(externalKey, downloadedKey);
    }
  }
  const groupId = (id: string): string => {
    const key = canonicalId(id);
    return downloadedByExternalId.get(key) ?? key;
  };
  const sourceIdsByGroup = new Map<string, Set<string>>();
  const addSourceId = (id: string) => {
    const key = canonicalId(id);
    const group = groupId(key);
    const sources = sourceIdsByGroup.get(group) ?? new Set<string>();
    sources.add(key);
    sourceIdsByGroup.set(group, sources);
  };
  const byId = new Map<string, WrappedSourceTrack>();
  const tracksByGroup = new Map<string, WrappedSourceTrack[]>();
  for (const track of input.tracks) {
    const key = canonicalId(track.id);
    if (!byId.has(key)) byId.set(key, track);
    addSourceId(key);
    const group = groupId(key);
    const candidates = tracksByGroup.get(group) ?? [];
    candidates.push(track);
    tracksByGroup.set(group, candidates);
  }
  // A deleted, streamed or renamed song still owns its measured yearly time.
  for (const [key, stored] of storedByCanonical) {
    addSourceId(key);
    if (!byId.has(key)) byId.set(key, storedSourceTrack(stored.id, stored.entry));
  }

  // Every song listened to this year is counted, even when its file is gone
  // or it was only ever streamed. No title/artist character set can hide it.
  for (const [key, history] of historyByCanonical) {
    if (!isCurrentYearHistory(history.entry.lastPlayed)) continue;
    addSourceId(key);
    if (!byId.has(key)) byId.set(key, historySourceTrack(history.id));
  }

  const rows: WrappedTrackStat[] = [];
  for (const [key, sourceIds] of sourceIdsByGroup) {
    const candidates = tracksByGroup.get(key) ?? [];
    const track = candidates.find((candidate) => canonicalId(candidate.id) === key)
      ?? candidates[0]
      ?? byId.get(key);
    if (!track) continue;
    let plays = 0;
    let seconds = 0;
    let lastPlayed = 0;
    for (const sourceId of sourceIds) {
      const stored = storedByCanonical.get(sourceId);
      const historical = historyByCanonical.get(sourceId);
      if (!stored && (!historical || !isCurrentYearHistory(historical.entry.lastPlayed))) continue;
      const sourceTrack = byId.get(sourceId) ?? track;
      // A counted play is never displayed as zero time: an unknown duration
      // falls back to the minimum 30-second listen the counter enforces.
      const baseSeconds = finiteDuration(sourceTrack.duration) || finiteDuration(track.duration) || 30;
      if (stored) {
        const measuredSeconds = stored.entry.seconds > 0
          ? stored.entry.seconds
          : baseSeconds * Math.max(1, stored.entry.plays);
        // The yearly counter started after the legacy history. Its plays are
        // already included there, so only the earlier difference is restored;
        // adding both whole records would count the recent plays twice.
        const earlierPlays = historical && isCurrentYearHistory(historical.entry.lastPlayed)
          ? Math.max(0, historical.entry.count - stored.entry.plays)
          : 0;
        plays += stored.entry.plays + earlierPlays;
        seconds += measuredSeconds + earlierPlays * baseSeconds;
        lastPlayed = Math.max(lastPlayed, stored.entry.lastPlayed, historical?.entry.lastPlayed ?? 0);
      } else {
        plays += historical?.entry.count ?? 0;
        seconds += baseSeconds * (historical?.entry.count ?? 0);
        lastPlayed = Math.max(lastPlayed, historical?.entry.lastPlayed ?? 0);
      }
    }
    if (plays <= 0 && seconds <= 0) continue;
    // Old history can retain a removed download's UUID without retaining its
    // metadata. It is not evidence for a song named "?" and must not outrank
    // identifiable music or collapse into a fictitious "?" artist.
    if (track.title === "?" && !track.artist.trim() && /^download-[0-9a-f-]{20,}$/i.test(track.id)) continue;
    rows.push({
      ...track,
      cover: resolveWrappedCover(track.cover, input.meta?.[track.id]?.cover),
      plays,
      seconds,
      minutes: Math.round(seconds / 60),
      sharePercent: 0,
      lastPlayed,
    });
  }
  rows.sort((a, b) => b.seconds - a.seconds || b.plays - a.plays || b.lastPlayed - a.lastPlayed);
  const totalSeconds = rows.reduce((sum, row) => sum + row.seconds, 0);
  return rows.map((row) => ({
    ...row,
    sharePercent: totalSeconds > 0 ? Math.round((row.seconds / totalSeconds) * 100) : 0,
  }));
}

function primaryArtist(value: string): { key: string; label: string } {
  const primary = value.trim()
    .split(/\s*(?:,|;|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+|\s+with\s+)/i)[0]
    ?.trim()
    .replace(/\s+/g, " ") ?? "";
  const label = primary || value.trim().replace(/\s+/g, " ") || "?";
  return { key: label.toLocaleLowerCase("en-US"), label };
}

function meaningfulAlbum(value: string | undefined): string | null {
  const album = value?.trim() ?? "";
  if (!album) return null;
  const key = album.toLocaleLowerCase("en-US");
  return key === "youtube" || key === "spotify" || key === "unknown" || key === "bilinmiyor"
    ? null
    : album;
}

function albumForRow(row: WrappedTrackStat, input: WrappedMergeInput): string | null {
  return meaningfulAlbum(input.meta?.[row.id]?.album) ?? meaningfulAlbum(row.album);
}

/**
 * Candidates worth enriching: the five top songs, one representative song
 * per top-five artist, and the most played song of the top album. Duplicates
 * collapse by id, then the remaining top rows fill up to the cap.
 */
export function collectWrappedCandidates(input: WrappedMergeInput, limit = 15): WrappedSourceTrack[] {
  const rows = rankTrackRows(input);
  const picked = new Map<string, WrappedSourceTrack>();
  const add = (row: WrappedTrackStat | undefined) => {
    if (row && !picked.has(row.id)) picked.set(row.id, row);
  };
  for (const row of rows.slice(0, 5)) add(row);

  const artists = new Map<string, { plays: number; seconds: number; row: WrappedTrackStat }>();
  for (const row of rows) {
    if (!row.artist.trim()) continue;
    const artist = primaryArtist(row.artist);
    const current = artists.get(artist.key);
    if (!current) {
      artists.set(artist.key, { plays: row.plays, seconds: row.seconds, row });
      continue;
    }
    current.plays += row.plays;
    current.seconds += row.seconds;
    if (row.plays > current.row.plays) current.row = row;
  }
  Array.from(artists.values())
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds)
    .slice(0, 5)
    .forEach((artist) => add(artist.row));

  const albums = new Map<string, { plays: number; seconds: number; row: WrappedTrackStat }>();
  for (const row of rows) {
    const album = albumForRow(row, input);
    if (!album) continue;
    const key = `${album}\u0000${primaryArtist(row.artist).key}`;
    const current = albums.get(key);
    if (!current) {
      albums.set(key, { plays: row.plays, seconds: row.seconds, row });
      continue;
    }
    current.plays += row.plays;
    current.seconds += row.seconds;
    if (row.plays > current.row.plays) current.row = row;
  }
  add(Array.from(albums.values()).sort((a, b) => b.plays - a.plays || b.seconds - a.seconds)[0]?.row);

  for (const row of rows) {
    if (picked.size >= Math.max(0, limit)) break;
    add(row);
  }
  return Array.from(picked.values()).slice(0, Math.max(0, limit));
}

export function computeWrappedStats(
  input: WrappedMergeInput & { previousAge?: number | null },
): WrappedStats {
  const rows = rankTrackRows(input);
  const musicSeconds = rows.reduce((sum, row) => sum + row.seconds, 0);
  const yearRecord = input.yearly?.[String(input.year)];
  const totalSeconds = musicSeconds + (yearRecord?.nonMusicSeconds ?? 0);
  const totalPlays = rows.reduce((sum, row) => sum + row.plays, 0);

  const artistMap = new Map<string, WrappedArtistStat>();
  for (const row of rows) {
    if (!row.artist.trim()) continue;
    const artist = primaryArtist(row.artist);
    const current = artistMap.get(artist.key) ?? {
      name: artist.label,
      plays: 0,
      seconds: 0,
      minutes: 0,
      sharePercent: 0,
      cover: row.cover,
      topTrack: null,
    };
    current.plays += row.plays;
    current.seconds += row.seconds;
    if (!current.topTrack || row.plays > current.topTrack.plays) {
      current.topTrack = row;
      current.cover = row.cover;
    }
    artistMap.set(artist.key, current);
  }
  const topArtists = Array.from(artistMap.values())
    .map((artist) => ({
      ...artist,
      minutes: Math.round(artist.seconds / 60),
      sharePercent: musicSeconds > 0 ? Math.round((artist.seconds / musicSeconds) * 100) : 0,
    }))
    .sort((a, b) => b.seconds - a.seconds || b.plays - a.plays)
    .slice(0, 5);

  const albumMap = new Map<string, WrappedAlbumStat>();
  for (const row of rows) {
    const album = albumForRow(row, input);
    if (!album) continue;
    const artist = primaryArtist(row.artist);
    const key = `${album}\u0000${artist.key}`;
    const current = albumMap.get(key) ?? {
      album,
      artist: artist.label,
      cover: row.cover,
      plays: 0,
      seconds: 0,
      minutes: 0,
    };
    current.plays += row.plays;
    current.seconds += row.seconds;
    albumMap.set(key, current);
  }
  const topAlbum = Array.from(albumMap.values())
    .map((album) => ({ ...album, minutes: Math.round(album.seconds / 60) }))
    .sort((a, b) => b.seconds - a.seconds || b.plays - a.plays)[0] ?? null;

  const genreSeconds = new Map<string, { label: string; seconds: number }>();
  let releaseWeight = 0;
  let releaseSeconds = 0;
  for (const row of rows) {
    const meta = input.meta?.[row.id];
    if (meta?.genre) {
      const key = meta.genre.trim().toLocaleLowerCase("en-US");
      const entry = genreSeconds.get(key) ?? { label: meta.genre.trim(), seconds: 0 };
      entry.seconds += row.seconds;
      genreSeconds.set(key, entry);
    }
    if (meta?.releaseYear && meta.releaseYear >= 1900 && meta.releaseYear <= input.year + 1) {
      releaseWeight += meta.releaseYear * row.seconds;
      releaseSeconds += row.seconds;
    }
  }
  const topGenre = Array.from(genreSeconds.values())
    .sort((a, b) => b.seconds - a.seconds)[0]?.label ?? null;
  const listeningAge = releaseSeconds > 0
    ? Math.max(18, Math.min(82, Math.round(input.year - releaseWeight / releaseSeconds + 18)))
    : null;
  const ageDelta = listeningAge !== null && typeof input.previousAge === "number"
    ? listeningAge - input.previousAge
    : null;

  const topArtist = topArtists[0];
  const soundStatus: WrappedSoundStatus =
    (topArtist?.sharePercent ?? 0) >= 35 ? "married"
      : (topArtist?.sharePercent ?? 0) >= 20 ? "devoted"
        : "wanderer";

  const hours = yearRecord?.hours?.some((value) => value > 0)
    ? [...yearRecord.hours]
    : Array.from({ length: 24 }, () => 0);
  const months = yearRecord?.months?.some((value) => value > 0)
    ? [...yearRecord.months]
    : Array.from({ length: 12 }, () => 0);
  if (!hours.some((value) => value > 0)) {
    for (const row of rows) {
      if (!row.lastPlayed) continue;
      const at = new Date(row.lastPlayed);
      if (at.getFullYear() !== input.year) continue;
      hours[at.getHours()] = (hours[at.getHours()] ?? 0) + row.plays;
      months[at.getMonth()] = (months[at.getMonth()] ?? 0) + row.plays;
    }
  }
  let peakHour = 0;
  for (let index = 1; index < hours.length; index += 1) {
    if (hours[index] > hours[peakHour]) peakHour = index;
  }
  const listeningPlace: WrappedPlace =
    peakHour >= 22 || peakHour < 5 ? "afterHours"
      : peakHour < 9 ? "firstLight"
        : peakHour < 17 ? "daylight"
          : "evening";

  return {
    year: input.year,
    hasData: totalSeconds > 0,
    totalSeconds,
    totalMinutes: Math.round(totalSeconds / 60),
    totalPlays,
    uniqueArtists: artistMap.size,
    uniqueTracks: rows.length,
    topArtists,
    topTracks: rows.slice(0, 5),
    topAlbum,
    topGenre,
    listeningAge,
    ageDelta,
    soundStatus,
    listeningPlace,
    peakHour,
    hours,
    months,
  };
}
