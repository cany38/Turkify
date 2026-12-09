"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { RepeatMode, Track } from "../lib/types";
import type { Playlist } from "../lib/types";
import type { Messages } from "../lib/i18n";
import { useI18n } from "../components/locale-provider";
import {
  DEFAULT_EQ,
  DEFAULT_REMIX,
  createRemixChain,
  needsAudioGraph,
  readStoredEq,
  readStoredLeveler,
  readStoredRemix,
  sanitizeEq,
  sanitizeRemix,
  writeStoredEq,
  writeStoredLeveler,
  writeStoredRemix,
  readTrackRemixForTrack,
  writeTrackRemixForTrack,
} from "../lib/audio-effects";
import type { EqSettings, RemixChain, RemixSettings } from "../lib/audio-effects";
import { capSongPlaybackSpeed, isVideoTrack } from "../lib/podcast";
import { recordVideoWatch } from "../lib/video-history";
import { attachAudioOutputGuard, pauseIfPlaying } from "../lib/audio-output-guard";
import { volumeToGain } from "../lib/volume-curve";
import { beginPlaybackResolve } from "../lib/playback-priority";
import {
  afterOutsideStart,
  backToResume,
  emptyQueue,
  enqueue,
  hasUpcoming,
  removeSong,
  startEntry,
  upcomingIndex,
  type QueueResult,
  type QueueState,
} from "../lib/play-queue";
import { cancelAllFormatWork } from "../lib/format-queue";
import { isDataDeleteNotice, isOwnDataDeleteNotice } from "../lib/data-delete";
import { HISTORY_KEY, PLAYLIST_HISTORY_PREFIX, loadListeningHistory, remapListeningHistoryKeys, type ListeningEntry, type ListeningHistory } from "../lib/listening-history";
import { addYearlyListen, addYearlyNonMusicSeconds, addYearlySeconds, loadWrappedYearly, remapWrappedYearlyKeys, saveWrappedYearly } from "../lib/wrapped";
import {
  clearPlaybackSession,
  loadPlaybackSession,
  resolvePlaybackTrack,
  savePlaybackSession,
} from "../lib/playback-session";
import {
  SMART_MAX,
  buildSearchRadioQueue,
  buildStandaloneContext,
  buildShuffledContext,
  buildShuffleOrder,
  contextRepeatTarget,
  effectiveShuffleForContext,
  smartShuffleNotices,
  type SmartNotice,
  excludeLibrarySongs,
  findRhythmSlot,
  interleaveSuggestions,
  mergeSimilarPools,
  refillSearchRadio,
  upcomingOtherArtists,
  isListContextKey,
  isSearchRadioContextKey,
  isExpandableContextKey,
  restoreQueueForContext,
  loadRepeatMode,
  loadShuffleMode,
  saveRepeatMode,
  saveShuffleMode,
  takeFreshSimilar,
  EMPTY_SIMILAR_POOL,
  poolForContext,
  refillSuggestion,
  withoutSuggestions,
  type ShuffleMode,
  type SimilarPool,
} from "../lib/smart-queue";
import { cleanSeedArtistAndTitle, isRadioEligibleTrack, type SimilarityContext } from "../lib/track-similarity";
import type { WrappedMetaCache } from "../lib/wrapped-meta";
import { fetchSimilarTracks, toStreamedTrack } from "../lib/spotify-similar";
import type { AudioFormat } from "../lib/audio-format";
import { markPlaybackAudioSession } from "../lib/audio-session";
import { createTrackedTimeout, type TrackedTimeout } from "../lib/tracked-timeout";
import { prefetchQuery, shouldPrefetchNext } from "../lib/prefetch-next";

/** How long a paused Web Audio graph idles before its output stream is closed. */
const GRAPH_SUSPEND_DELAY_MS = 1500;
/** Fade before a user pause: cutting the waveform mid-cycle is heard as a click. */
const PAUSE_FADE_MS = 80;
/** Fade back in when playback resumes after a faded pause. */
const RESUME_FADE_MS = 30;
/** Recent history packages remembered, so an alternating pair is never re-applied. */
const APPLIED_MERGE_MEMORY = 20;
/** Longest track id accepted from another device; matches the history stores. */
const MAX_ID_LENGTH = 512;

/**
 * Playlist history keys deleted on this device. The player keeps its own
 * in-memory copy of the history, so a plain storage delete would be undone by
 * the next full-snapshot write from another tab. Tombstones let every tab
 * drop the key and keep it dropped.
 */
export const PLAYLIST_HISTORY_TOMBSTONES_KEY = "turkify:playlist-history-tombstones:v1";

/** Merges history snapshots the way cross-tab sync needs: max count, max lastPlayed. */
export function mergeListeningHistorySnapshots(
  ...snapshots: (ListeningHistory | null | undefined)[]
): ListeningHistory {
  const merged: ListeningHistory = {};
  for (const snapshot of snapshots) {
    if (!snapshot || typeof snapshot !== "object") continue;
    for (const [id, raw] of Object.entries(snapshot)) {
      if (!id || id.length > MAX_ID_LENGTH) continue;
      const entry = raw as Partial<ListeningEntry> | null;
      const count = entry?.count;
      const lastPlayed = entry?.lastPlayed;
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) continue;
      if (typeof lastPlayed !== "number" || !Number.isFinite(lastPlayed)) continue;
      const previous = merged[id];
      merged[id] = {
        count: Math.max(previous?.count ?? 0, count),
        lastPlayed: Math.max(previous?.lastPlayed ?? 0, lastPlayed),
      };
    }
  }
  return merged;
}

export function readPlaylistHistoryTombstones(): Record<string, number> {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return {};
    const raw: unknown = JSON.parse(
      window.localStorage.getItem(PLAYLIST_HISTORY_TOMBSTONES_KEY) ?? "{}",
    );
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const tombstones: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!key.startsWith(PLAYLIST_HISTORY_PREFIX) || key.length > MAX_ID_LENGTH) continue;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
      tombstones[key] = value;
    }
    return tombstones;
  } catch {
    return {};
  }
}

export function writePlaylistHistoryTombstones(tombstones: Record<string, number>): void {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return;
    window.localStorage.setItem(PLAYLIST_HISTORY_TOMBSTONES_KEY, JSON.stringify(tombstones));
  } catch {
    // Best effort: the next write still filters with whatever is readable.
  }
}

/** Returns the same object when no key is tombstoned, so callers can skip a write. */
export function applyPlaylistHistoryTombstones(
  history: ListeningHistory,
  tombstones: Record<string, number>,
): ListeningHistory {
  let next = history;
  for (const key of Object.keys(tombstones)) {
    if (!key.startsWith(PLAYLIST_HISTORY_PREFIX) || !Object.hasOwn(next, key)) continue;
    if (next === history) next = { ...history };
    delete next[key];
  }
  return next;
}

interface PendingPause {
  el: HTMLAudioElement;
  /** Element volume to restore on the direct path; null when the graph faded. */
  volume: number | null;
  timer: number;
}

function rampFadeGain(ctx: AudioContext | null, fade: GainNode | null, target: number, ms: number): void {
  if (!ctx || !fade) return;
  try {
    const now = ctx.currentTime;
    fade.gain.cancelScheduledValues(now);
    fade.gain.setValueAtTime(fade.gain.value, now);
    fade.gain.linearRampToValueAtTime(target, now + ms / 1000);
  } catch {
    // ignore
  }
}

/** Drops a fade-out in flight; the element keeps playing at its own volume. */
function cancelPendingPause(pending: { current: PendingPause | null }): void {
  const current = pending.current;
  if (!current) return;
  pending.current = null;
  window.clearTimeout(current.timer);
  if (current.volume !== null) current.el.volume = current.volume;
}

/**
 * A watch is only recorded for a play that really shows a picture, mirroring
 * the video dock. A podcast flag alone is not a picture: an audio-only
 * download wears it too, while a streamed podcast still opens one.
 */
function isWatchedVideo(track: Track): boolean {
  if (track.source !== "local" || !isVideoTrack(track)) return false;
  if (track.podcast !== true) return true;
  if (track.hasVideo === true) return true;
  if (typeof track.videoHeight === "number" && track.videoHeight > 0) return true;
  const url = track.objectUrl ?? "";
  return url.startsWith("/api/stream") && new URLSearchParams(url.slice(url.indexOf("?") + 1)).has("v");
}

/**
 * Pauses after a short fade instead of a hard cut. Through the effect graph
 * the ramp runs on the audio thread and the fade gain stays at zero until the
 * next play ramps it back; on the direct path the element volume steps down
 * and is restored once the element is paused.
 */
function pauseWithFade(
  el: HTMLAudioElement,
  ctx: AudioContext | null,
  fade: GainNode | null,
  pending: { current: PendingPause | null },
): void {
  if (el.paused || pending.current) return;
  const finish = () => {
    const current = pending.current;
    if (!current || current.el !== el) return;
    pending.current = null;
    window.clearTimeout(current.timer);
    try {
      el.pause();
    } catch {
      // ignore
    }
    if (current.volume !== null) el.volume = current.volume;
  };
  if (ctx && fade && ctx.state === "running") {
    rampFadeGain(ctx, fade, 0, PAUSE_FADE_MS);
    pending.current = { el, volume: null, timer: window.setTimeout(finish, PAUSE_FADE_MS + 10) };
    return;
  }
  const startVolume = el.volume;
  const startedAt = performance.now();
  const timer = window.setInterval(() => {
    const progress = Math.min(1, (performance.now() - startedAt) / PAUSE_FADE_MS);
    el.volume = startVolume * (1 - progress);
    if (progress >= 1) finish();
  }, 10);
  pending.current = { el, volume: startVolume, timer };
}

export function getPlayableUrl(track: Track | null | undefined): string | undefined {
  if (!track) return undefined;
  if (track.source === "local") return track.objectUrl;
  return track.url;
}

export function canPlayTrack(track: Track | null | undefined): boolean {
  const url = getPlayableUrl(track);
  return typeof url === "string" && url.length > 0;
}

export interface SeekPlan {
  position: number;
  /** False while the element has no duration yet; the caller must queue it. */
  applyToElement: boolean;
}

/**
 * Plans a user seek. A stream whose metadata has not arrived has no finite
 * duration, but the requested position is still meaningful: keep it for the
 * metadata/attach path instead of dropping it.
 */
export function planSeek(
  seconds: number,
  elementDuration: number,
  trackDuration: number | undefined,
): SeekPlan | null {
  if (!Number.isFinite(seconds)) return null;
  const elementReady = Number.isFinite(elementDuration) && elementDuration > 0;
  const max = elementReady ? elementDuration : (trackDuration ?? 0);
  const position = max > 0 ? Math.max(0, Math.min(seconds, max)) : Math.max(0, seconds);
  return { position, applyToElement: elementReady };
}

/**
 * Removes a queue row without losing the list song the queue interrupted.
 * The queue itself may become inactive while the next queued song waits, so
 * the resume context has to survive that transition.
 */
export function removeQueueTrackPreservingResume(
  state: QueueState<Track>,
  trackId: string,
): QueueState<Track> {
  const resume = state.resume;
  const next = removeSong(state, trackId, (track) => track.id);
  if (
    next === state ||
    next.entries.length === 0 ||
    next.resume !== null ||
    resume === null ||
    resume.id === trackId
  ) {
    return next;
  }
  return { ...next, resume };
}

/** Whether a repeat-off fallback has a playable track after the current one. */
export function hasPlayableFallbackAfter(
  playableFallback: Track[],
  fallbackIndex: number,
  currentId: string | undefined,
): boolean {
  if (fallbackIndex >= 0) return fallbackIndex < playableFallback.length - 1;
  return playableFallback.some((track) => track.id !== currentId);
}

/** Next playable fallback track at or after the current position; never wraps. */
export function nextPlayableFallback(
  fallback: Track[],
  fallbackIndex: number,
  currentId: string,
): Track | undefined {
  const candidates = fallbackIndex >= 0 ? fallback.slice(fallbackIndex + 1) : fallback;
  return candidates.find((track) => track.id !== currentId && canPlayTrack(track));
}

const DATA_DELETE_CHANNEL_NAME = "turkify-data-delete";
const DATA_DELETE_STORAGE_KEY_NAME = "turkify:data-delete:v1";

/** A streamed YouTube upload keeps its exact id: the server uses it for the
 * keyless YouTube Mix fallback when Spotify knows too little about it. */
function youtubeVideoIdForRadio(
  track: { id: string; externalId?: string },
  contextKey = "",
): string | undefined {
  for (const value of [track.id, track.externalId ?? "", contextKey]) {
    const match = /(?:^|:)youtube-([A-Za-z0-9_-]{6,20})(?:$|:)/.exec(value);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/** Tracks played through `/api/stream` (suggestions, catalog rows): no file of ours. */
function isStreamTrack(track: Track | null | undefined): boolean {
  return (getPlayableUrl(track) ?? "").startsWith("/api/stream");
}

function getUnplayableMessage(
  track: Track | null,
  errors: Messages["playerErrors"],
): string {
  // A streamed suggestion is not a damaged file; its source was unreachable.
  if (isStreamTrack(track)) return errors.streamFailed;
  return track?.source === "local" ? errors.corruptFile : errors.noAudio;
}

function getPlayErrorName(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "name" in err) {
    const name = (err as { name?: unknown }).name;
    if (typeof name === "string") return name;
  }
  return undefined;
}

interface PitchPreservingMediaElement {
  preservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  mozPreservesPitch?: boolean;
}

/** Speed stays out of the graph: the browser's high-quality resampling is used. */
function applySpeedToElement(el: HTMLAudioElement, speed: number, preservePitch = false): void {
  try {
    const target = el as unknown as PitchPreservingMediaElement;
    // A video carries a voice that must not thicken or thin with the rate, so
    // its pitch is preserved; a song keeps the characterful detune.
    target.preservesPitch = preservePitch;
    target.webkitPreservesPitch = preservePitch;
    target.mozPreservesPitch = preservePitch;
  } catch {
    // ignore
  }
  try {
    el.playbackRate = speed;
  } catch {
    // ignore
  }
}

interface Options {
  onLocalDuration?: (trackId: string, seconds: number) => void;
  /** Similarity inputs for smart suggestions; turkify-app hands the fresh list every render. */
  likedIds?: string[];
  playlists?: Playlist[];
  /** Suggestion pool: playable local library (out-of-context picks come from here). */
  pool?: Track[];
  /** Audio format used when turning similar records into streamable tracks. */
  similarFormat?: AudioFormat;
  /** The last track must not count as "gone" before disk and library hydration finish. */
  restoreReady?: boolean;
  /** `disk-<file>` -> `download-<id>` renames; listening counts follow the song. */
  idMapping?: Record<string, string>;
  /** Reuses the app's live playlist/liked/all/local track resolver on restore. */
  resolveContextTracks?: (contextKey: string) => Track[];
  /** Wrapped genre/album/year cache used by local radio similarity. */
  wrappedMetaCache?: WrappedMetaCache;
}

export function useAudioPlayer(options: Options = {}) {
  const [listeningHistory, setListeningHistory] = useState<ListeningHistory>({});
  const listeningHistoryRef = useRef<ListeningHistory>({});
  /** The listening interval lives here so the deletion handler can stop it. */
  const listeningTimerRef = useRef<number | null>(null);
  /** Set when another tab deletes the profile; no write may leave this tab. */
  const dataDeletedRef = useRef(false);
  const persistPlaybackSession = useCallback(
    (track: Track, contextKey: string, position: number) => {
      if (dataDeletedRef.current) return;
      savePlaybackSession(track, contextKey, position);
    },
    [],
  );
  // Under-15-second slices are flushed on pause, hide, end or unmount.
  const wrappedPendingRef = useRef<{ id: string; seconds: number }>({ id: "", seconds: 0 });
  const nonMusicPendingRef = useRef<{ id: string; seconds: number }>({ id: "", seconds: 0 });
  const listeningSessionRef = useRef({ seconds: 0, counted: false, started: false });
  // Shuffle: off = gray/sequential, on = green/in-list, smart = purple/suggested.
  const [shuffleMode, setShuffleMode] = useState<ShuffleMode>("off");
  const shuffleModeRef = useRef<ShuffleMode>("off");
  const [repeatMode, setRepeatMode] = useState<RepeatMode>("off");
  const repeatModeRef = useRef<RepeatMode>("off");
  const [smartIds, setSmartIds] = useState<string[]>([]);
  const smartIdsRef = useRef<string[]>([]);
  /**
   * Server-side similar tracks for the playing song (Spotify artist based),
   * tagged with the playlist they were fetched for: another playlist's pool
   * is never used.
   */
  const [similarPool, setSimilarPool] = useState<SimilarPool>(EMPTY_SIMILAR_POOL);
  const similarRequestRef = useRef(0);
  /** Why the last similar request failed; a new id per failure shows a repeated message again. */
  const [similarError, setSimilarError] = useState<{ id: number; message: string } | null>(null);
  const similarErrorSeqRef = useRef(0);
  /** Render-time copy of the suggestion memory, for the Next button. */
  const [suggestedSnapshot, setSuggestedSnapshot] = useState<string[]>([]);
  // Ids already suggested in this context. Survives queue rebuilds and row
  // removals, so later batches never repeat an earlier suggestion.
  const suggestedMemoryRef = useRef<{ key: string; ids: Set<string> }>({ key: "", ids: new Set() });
  // Shuffled run: null means natural order. An id list is kept so deleting a
  // track filters without breaking the order.
  const [orderIds, setOrderIds] = useState<string[] | null>(null);
  const orderIdsRef = useRef<string[] | null>(null);
  const [orderPos, setOrderPos] = useState(0);
  const orderPosRef = useRef(0);
  /** Raw context without suggestions; the queue rebuilds from here on mode change. */
  const contextTracksRef = useRef<Track[]>([]);
  /** Similarity inputs; read via ref in non-render events. */
  const similarityRef = useRef<{
    likedIds: string[];
    playlists: Playlist[];
    pool: Track[];
    similar: SimilarPool;
    wrappedMetaCache?: WrappedMetaCache;
  }>({
    likedIds: [],
    playlists: [],
    pool: [],
    similar: EMPTY_SIMILAR_POOL,
  });
  /** Original Search/Most Played seed; radio stays anchored to it. */
  const radioSeedRef = useRef<Track | null>(null);
  /** Last fully heard song, used as the 30% drift anchor. */
  const radioAnchorRef = useRef<Track | null>(null);
  const radioExternalPoolRef = useRef<Track[]>([]);
  const radioRelatedArtistsRef = useRef<string[]>([]);
  const radioSkippedArtistsRef = useRef<Set<string>>(new Set());
  const radioRequestRef = useRef(0);
  const radioFetchKeyRef = useRef("");
  const radioAbortRef = useRef<AbortController | null>(null);
  const radioRebuildRef = useRef<() => void>(() => {});
  const radioFallbackIndexRef = useRef(-1);
  const radioFallbackNotifiedRef = useRef(false);
  const radioRefillGuardRef = useRef("");
  const radioRefillRef = useRef<() => boolean>(() => false);
  const radioFallbackCheckRef = useRef<() => void>(() => {});
  const playStartedAtRef = useRef<{ id: string; at: number } | null>(null);
  const [radioNotice, setRadioNotice] = useState<{ id: number; kind: SmartNotice } | null>(null);
  const radioNoticeSeqRef = useRef(0);
  const pushRadioNotice = useCallback((kind: SmartNotice) => {
    radioNoticeSeqRef.current += 1;
    setRadioNotice({ id: radioNoticeSeqRef.current, kind });
  }, []);

  /**
   * Persists a history snapshot without losing another tab's writes.
   *
   * The latest stored snapshot and the in-memory ref are merged first, then
   * any explicitly removed keys and playlist tombstones are applied. Every
   * writer goes through here so a stale tab cannot restore a dropped entry.
   */
  const persistListeningHistory = useCallback(
    (next: ListeningHistory, removedKeys: string[] = []): ListeningHistory => {
      if (dataDeletedRef.current) return next;
      const tombstones = readPlaylistHistoryTombstones();
      const merged = mergeListeningHistorySnapshots(
        loadListeningHistory(),
        listeningHistoryRef.current,
        next,
      );
      for (const key of removedKeys) delete merged[key];
      const filtered = applyPlaylistHistoryTombstones(merged, tombstones);
      listeningHistoryRef.current = filtered;
      setListeningHistory(filtered);
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(filtered));
      } catch {
        /* Keep session history if storage is unavailable. */
      }
      return filtered;
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      const stored = loadListeningHistory();
      const tombstones = readPlaylistHistoryTombstones();
      const cleaned = applyPlaylistHistoryTombstones(stored, tombstones);
      listeningHistoryRef.current = cleaned;
      setListeningHistory(cleaned);
      if (cleaned !== stored) persistListeningHistory(cleaned);
      const storedShuffle = loadShuffleMode();
      shuffleModeRef.current = storedShuffle;
      setShuffleMode(storedShuffle);
      const storedRepeat = loadRepeatMode();
      repeatModeRef.current = storedRepeat;
      setRepeatMode(storedRepeat);
      modesLoadedRef.current = true;
    });
    return () => { cancelled = true; };
  }, [persistListeningHistory]);

  const recordListening = useCallback((id: string, counted: boolean, seconds = 30, track?: Track) => {
    if (dataDeletedRef.current) return;
    const tombstones = readPlaylistHistoryTombstones();
    // A deleted playlist must not come back through the context still playing.
    if (id.startsWith(PLAYLIST_HISTORY_PREFIX) && Object.hasOwn(tombstones, id)) return;
    const base = applyPlaylistHistoryTombstones(
      mergeListeningHistorySnapshots(loadListeningHistory(), listeningHistoryRef.current),
      tombstones,
    );
    const previous = base[id];
    const next = { ...base, [id]: {
      count: (previous?.count ?? 0) + (counted ? 1 : 0), lastPlayed: Date.now(),
    } };
    persistListeningHistory(next);
    if (counted && !id.startsWith(PLAYLIST_HISTORY_PREFIX)) {
      try { saveWrappedYearly(addYearlyListen(loadWrappedYearly(), id, Date.now(), seconds, track)); } catch { /* Wrapped stays optional. */ }
    }
  }, [persistListeningHistory]);

  const recordNonMusicSeconds = useCallback((seconds: number): boolean => {
    if (dataDeletedRef.current) return false;
    if (!Number.isFinite(seconds) || seconds <= 0) return false;
    const base = loadWrappedYearly();
    const next = addYearlyNonMusicSeconds(base, Date.now(), seconds);
    return next !== base && saveWrappedYearly(next);
  }, []);

  const flushWrappedSeconds = useCallback((force = false) => {
    if (dataDeletedRef.current) return;
    const threshold = force ? 1 : 15;
    const pending = wrappedPendingRef.current;
    if (pending.id && pending.seconds >= threshold) {
      const base = loadWrappedYearly();
      const next = addYearlySeconds(base, pending.id, Date.now(), pending.seconds);
      if (next !== base && saveWrappedYearly(next)) pending.seconds = 0;
    }
    const nonMusic = nonMusicPendingRef.current;
    if (nonMusic.id && nonMusic.seconds >= threshold && recordNonMusicSeconds(nonMusic.seconds)) {
      nonMusic.seconds = 0;
    }
  }, [recordNonMusicSeconds]);

  /**
   * Recent history packages already folded in, most recent last. Remembering
   * only the last one let an alternating pair (`p1,p2,p1,p2`) re-apply both
   * over and over: the cap below then treated the rows it had dropped as new
   * and the set grew on every round.
   */
  const appliedMergeRef = useRef<{ order: string[]; seen: Set<string> }>({ order: [], seen: new Set() });

  /**
   * Folds another device's play counts into this one's.
   *
   * Idempotent on purpose: the higher count and the later timestamp win, so
   * pulling the same history twice never inflates anything. Without it a
   * transfer brought the songs and left Most Played empty on the new device.
   */
  const mergeListeningHistory = useCallback((incoming: Record<string, unknown>) => {
    if (dataDeletedRef.current) return;
    // The cap below adds only the top arrivals; re-applying the same package
    // would treat the rows it dropped as new and grow the set every time.
    const signature = Object.entries(incoming)
      .map(([id, raw]) => {
        const record = raw as { count?: unknown; lastPlayed?: unknown } | null;
        const count = typeof record?.count === "number" ? record.count : "";
        const lastPlayed = typeof record?.lastPlayed === "number" ? record.lastPlayed : "";
        return `${id}:${count}:${lastPlayed}`;
      })
      .sort()
      .join("\n");
    const applied = appliedMergeRef.current;
    if (applied.seen.has(signature)) return;
    applied.seen.add(signature);
    applied.order.push(signature);
    if (applied.order.length > APPLIED_MERGE_MEMORY) {
      const oldest = applied.order.shift();
      if (oldest !== undefined) applied.seen.delete(oldest);
    }
    const merged: ListeningHistory = { ...listeningHistoryRef.current };
    for (const [id, raw] of Object.entries(incoming)) {
      if (!id || id.length > MAX_ID_LENGTH || id.startsWith("blob:")) continue;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const record = raw as Record<string, unknown>;
      const count =
        typeof record.count === "number" && Number.isInteger(record.count) && record.count >= 0
          ? record.count
          : null;
      const lastPlayed =
        typeof record.lastPlayed === "number" && Number.isFinite(record.lastPlayed)
          ? record.lastPlayed
          : null;
      if (count === null || lastPlayed === null) continue;
      const previous = merged[id];
      merged[id] = {
        count: Math.max(previous?.count ?? 0, count),
        lastPlayed: Math.max(previous?.lastPlayed ?? 0, lastPlayed),
      };
    }
    // The cap is on what arrives, not on what this device already holds:
    // ordinary listening never trims the history, so one transfer must not
    // drop this device's rarely played songs to make room for the source's.
    const own = new Set(Object.keys(listeningHistoryRef.current));
    const arrivals = Object.entries(merged)
      .filter(([id]) => !own.has(id))
      .sort(([, a], [, b]) => b.count - a.count || b.lastPlayed - a.lastPlayed)
      .slice(0, 5_000);
    const trimmed = Object.fromEntries([
      ...Object.entries(merged).filter(([id]) => own.has(id)),
      ...arrivals,
    ]);
    persistListeningHistory(trimmed);
  }, [persistListeningHistory]);

  // Likes, lists and remixes already follow a track id rename; the listening
  // counts have to move with them, otherwise the song leaves Most Listened
  // the moment the disk list hands it its extension-independent id.
  const appliedHistoryMappingRef = useRef("");
  const historyMapping = options.idMapping;
  useEffect(() => {
    if (dataDeletedRef.current) return;
    if (!historyMapping) return;
    const entries = Object.entries(historyMapping)
      .filter(([from, to]) => from !== to)
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) return;
    const signature = JSON.stringify(entries);
    if (appliedHistoryMappingRef.current === signature) return;
    appliedHistoryMappingRef.current = signature;
    // Storage is the source of truth; the ref is still empty before hydration.
    const base = mergeListeningHistorySnapshots(
      loadListeningHistory(),
      listeningHistoryRef.current,
    );
    const next = remapListeningHistoryKeys(base, historyMapping);
    if (next) {
      // A rename removes the old key; the merge in persist must not bring it
      // back from a stale snapshot.
      const removed = Object.keys(historyMapping).filter((from) => !Object.hasOwn(next, from));
      persistListeningHistory(next, removed);
    }
    const nextYearly = remapWrappedYearlyKeys(loadWrappedYearly(), historyMapping);
    if (nextYearly && !dataDeletedRef.current) saveWrappedYearly(nextYearly);
    // Seconds already waiting in memory must follow the same rename.
    const musicPending = wrappedPendingRef.current;
    if (musicPending.id) musicPending.id = historyMapping[musicPending.id] ?? musicPending.id;
    const otherPending = nonMusicPendingRef.current;
    if (otherPending.id) otherPending.id = historyMapping[otherPending.id] ?? otherPending.id;
  }, [historyMapping, persistListeningHistory]);

  // A deleted playlist must leave the listening history for good: the player
  // rewrites the whole history from its ref on the next play, so clearing
  // storage alone would resurrect the key. The tombstone also reaches the
  // other tabs, whose refs still hold the old snapshot.
  useEffect(() => {
    const handlePlaylistDeleted = (event: Event) => {
      if (dataDeletedRef.current) return;
      const detail = (event as CustomEvent<{ playlistId?: unknown }>).detail;
      const playlistId = typeof detail?.playlistId === "string" ? detail.playlistId : "";
      if (!playlistId) return;
      const key = `${PLAYLIST_HISTORY_PREFIX}${playlistId}`;
      const tombstones = readPlaylistHistoryTombstones();
      if (!Object.hasOwn(tombstones, key)) {
        tombstones[key] = Date.now();
        writePlaylistHistoryTombstones(tombstones);
      }
      const next = { ...listeningHistoryRef.current };
      delete next[key];
      persistListeningHistory(next, [key]);
    };
    window.addEventListener("turkify-playlist-deleted", handlePlaylistDeleted);
    return () => window.removeEventListener("turkify-playlist-deleted", handlePlaylistDeleted);
  }, [persistListeningHistory]);

  // History is written as a full snapshot, so a second tab can otherwise
  // overwrite counts with its older copy. Merge on every storage event and
  // keep the higher count / later timestamp for each track.
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (dataDeletedRef.current) return;
      if (event.key === HISTORY_KEY) {
        const tombstones = readPlaylistHistoryTombstones();
        const merged = mergeListeningHistorySnapshots(
          listeningHistoryRef.current,
          loadListeningHistory(),
        );
        const next = applyPlaylistHistoryTombstones(merged, tombstones);
        listeningHistoryRef.current = next;
        setListeningHistory(next);
        return;
      }
      if (event.key !== PLAYLIST_HISTORY_TOMBSTONES_KEY) return;
      const tombstones = readPlaylistHistoryTombstones();
      const merged = mergeListeningHistorySnapshots(
        listeningHistoryRef.current,
        loadListeningHistory(),
      );
      const next = applyPlaylistHistoryTombstones(merged, tombstones);
      const removed = Object.keys(merged).filter((key) => !Object.hasOwn(next, key));
      if (removed.length > 0) {
        persistListeningHistory(next, removed);
      } else {
        listeningHistoryRef.current = next;
        setListeningHistory(next);
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [persistListeningHistory]);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const queueRef = useRef<Track[]>([]);
  /** "Add to queue" songs, kept apart from the list (see play-queue.ts). */
  const playQueueRef = useRef<QueueState<Track>>(emptyQueue());
  const queueKeyRef = useRef(0);
  /** Set while the queue itself starts a song, so startPlayback leaves its state alone. */
  const queueStartRef = useRef(false);
  const fallbackQueueRef = useRef<Track[]>([]);
  /** Search rows start outside a durable list and use the library only as continuation. */
  const standaloneContextRef = useRef(false);
  const contextKeyRef = useRef("default");
  const [contextKey, setContextKey] = useState("default");
  const currentRef = useRef<Track | null>(null);
  const currentTimeRef = useRef(0);
  const pendingSeekRef = useRef<number | null>(null);
  const delayedToggleRef = useRef<TrackedTimeout | null>(null);
  const loadedTrackIdRef = useRef<string | null>(null);
  const persistedTimeBucketRef = useRef(-1);
  const restoredSessionRef = useRef(false);
  const restoredContextRef = useRef<{ contextKey: string; trackId: string } | null>(null);
  const modesLoadedRef = useRef(false);
  /**
   * Listening inside a playlist context: every track listened 30s from a
   * `playlist:<id>` queue also writes to the list on the same scale as the
   * track. So Most Listened ranks songs and lists mixed by count.
   */
  const recordPlaylistFromContext = useCallback((counted: boolean) => {
    const contextKey = contextKeyRef.current;
    if (!contextKey.startsWith(PLAYLIST_HISTORY_PREFIX)) return;
    const playlistId = contextKey.slice(PLAYLIST_HISTORY_PREFIX.length);
    if (!playlistId) return;
    recordListening(`${PLAYLIST_HISTORY_PREFIX}${playlistId}`, counted);
  }, [recordListening]);
  const requestRef = useRef(0);
  /** Ongoing audio address resolution; cancelled immediately on track change. */
  const resolveAbortRef = useRef<AbortController | null>(null);
  /**
   * Stream track already given its one silent retry. A failed stream makes the
   * server drop the cached address, so a second resolve usually plays; the
   * flag clears once a load succeeds, so a broken source cannot loop.
   */
  const streamRetryRef = useRef<string | null>(null);
  /** Track whose next resolve must bypass the server's cached address. */
  const freshResolveRef = useRef<string | null>(null);
  /** Next track's address, resolved ahead of time in the last seconds of a song. */
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const prefetchedKeyRef = useRef("");
  const onDurationRef = useRef(options.onLocalDuration);

  useEffect(() => {
    onDurationRef.current = options.onLocalDuration;
  }, [options.onLocalDuration]);

  useEffect(() => {
    similarityRef.current = {
      likedIds: options.likedIds ?? [],
      playlists: options.playlists ?? [],
      pool: options.pool ?? [],
      similar: similarPool,
      wrappedMetaCache: options.wrappedMetaCache,
    };
  }, [options.likedIds, options.playlists, options.pool, options.wrappedMetaCache, similarPool]);
  const startPlaybackRef = useRef<(track: Track, nextQueue: Track[], startAt?: number) => void>(() => {});
  /** Gives a failed stream track its one silent re-resolve; false once used. */
  const retryStreamOnceRef = useRef((track: Track): boolean => {
    if (!isStreamTrack(track) || streamRetryRef.current === track.id) return false;
    streamRetryRef.current = track.id;
    freshResolveRef.current = track.id;
    startPlaybackRef.current(track, queueRef.current, currentTimeRef.current);
    return true;
  });

  const [queue, setQueue] = useState<Track[]>([]);
  const [playQueue, setPlayQueue] = useState<QueueState<Track>>(emptyQueue);
  const queueActive = playQueue.active;
  const [fallbackQueue, setFallbackQueue] = useState<Track[]>([]);
  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolumeState] = useState(0.9);
  /** Bar position, read where a render is not: the graph and a new element. */
  const volumeRef = useRef(0.9);
  const [muted, setMuted] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  /** Remote source address resolving: audio has not started but there is no error either. */
  const [isResolving, setIsResolving] = useState(false);
  const isResolvingRef = useRef(false);
  // First render is always DEFAULT_REMIX (hydration safety); the stored value
  // is read async after mount and applied.
  const [remix, setRemixState] = useState<RemixSettings>(DEFAULT_REMIX);
  const remixRef = useRef<RemixSettings>(DEFAULT_REMIX);
  const generalRemixRef = useRef<RemixSettings>(DEFAULT_REMIX);
  const entryRemixRef = useRef<RemixSettings>(DEFAULT_REMIX);
  // The equalizer is not per-track, it is a device-wide setting.
  const [eq, setEqState] = useState<EqSettings>(DEFAULT_EQ);
  const [settingsHydrated, setSettingsHydrated] = useState(false);
  const eqRef = useRef<EqSettings>(DEFAULT_EQ);
  // Volume leveler: device-wide like the equalizer, remembered across restarts.
  const [leveler, setLevelerState] = useState(false);
  const levelerRef = useRef(false);
  const [levelerFailed, setLevelerFailed] = useState(false);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const graphSuspendTimerRef = useRef<number | undefined>(undefined);
  // Last node before the speakers; user pauses fade it instead of cutting.
  const fadeGainRef = useRef<GainNode | null>(null);
  // The volume bar's level once the element runs through the graph.
  const levelGainRef = useRef<GainNode | null>(null);
  const pendingPauseRef = useRef<PendingPause | null>(null);

  /**
   * Another tab deleted the profile, or this page's delete failed. Stop
   * playback and history writes. A successful delete reloads; this page's own
   * failed delete must keep the dialog and its error visible.
   */
  useEffect(() => {
    const stop = (options: { reload?: boolean } = {}) => {
      if (dataDeletedRef.current) return;
      dataDeletedRef.current = true;
      if (listeningTimerRef.current !== null) {
        window.clearInterval(listeningTimerRef.current);
        listeningTimerRef.current = null;
      }
      window.clearTimeout(graphSuspendTimerRef.current);
      cancelPendingPause(pendingPauseRef);
      requestRef.current += 1;
      resolveAbortRef.current?.abort();
      resolveAbortRef.current = null;
      isResolvingRef.current = false;
      setIsResolving(false);
      cancelAllFormatWork();
      const el = audioRef.current;
      try {
        el?.pause();
      } catch {
        // The element may already be gone.
      }
      try {
        el?.removeAttribute("src");
        el?.load();
      } catch {
        // The element may already be gone.
      }
      try {
        void audioCtxRef.current?.suspend();
      } catch {
        // The context may already be closed.
      }
      // Nothing may be written back before the reload lands.
      currentRef.current = null;
      currentTimeRef.current = 0;
      pendingSeekRef.current = null;
      loadedTrackIdRef.current = null;
      queueRef.current = [];
      playQueueRef.current = emptyQueue();
      fallbackQueueRef.current = [];
      contextTracksRef.current = [];
      listeningHistoryRef.current = {};
      listeningSessionRef.current = { seconds: 0, counted: false, started: false };
      wrappedPendingRef.current = { id: "", seconds: 0 };
      nonMusicPendingRef.current = { id: "", seconds: 0 };
      setListeningHistory({});
      setQueue([]);
      setPlayQueue(emptyQueue());
      setFallbackQueue([]);
      setCurrentTrack(null);
      setIsPlaying(false);
      setCurrentTime(0);
      setDuration(0);
      setPlayerError(null);
      if (options.reload !== false) window.location.reload();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== DATA_DELETE_STORAGE_KEY_NAME || event.newValue === null) return;
      try {
        const parsed: unknown = JSON.parse(event.newValue);
        const at = (parsed as { at?: unknown } | null)?.at;
        if (typeof at === "number" && Number.isFinite(at)) stop();
      } catch {
        // Ignore malformed cross-tab payloads.
      }
    };
    window.addEventListener("storage", onStorage);
    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(DATA_DELETE_CHANNEL_NAME);
        channel.onmessage = (event) => {
          if (!isDataDeleteNotice(event.data)) return;
          const ownFailure = isOwnDataDeleteNotice(event.data) && event.data.ok === false;
          stop({ reload: !ownFailure });
        };
      }
    } catch {
      // The storage event remains as fallback.
    }
    return () => {
      window.removeEventListener("storage", onStorage);
      channel?.close();
    };
  }, []);
  const chainRef = useRef<RemixChain | null>(null);
  const sourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const { t } = useI18n();
  const errorsRef = useRef(t.playerErrors);

  useEffect(() => {
    errorsRef.current = t.playerErrors;
  }, [t.playerErrors]);

  // Ensure AudioContext is resumed/unlocked on any user interaction if it became suspended
  useEffect(() => {
    const unlockContext = () => {
      const ctx = audioCtxRef.current;
      if (ctx && ctx.state === "suspended") {
        void ctx.resume().then(() => {
          if (fadeGainRef.current) {
            rampFadeGain(ctx, fadeGainRef.current, 1, RESUME_FADE_MS);
          }
        }).catch(() => {});
      }
    };
    window.addEventListener("pointerdown", unlockContext, { passive: true });
    window.addEventListener("keydown", unlockContext, { passive: true });
    window.addEventListener("touchstart", unlockContext, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", unlockContext);
      window.removeEventListener("keydown", unlockContext);
      window.removeEventListener("touchstart", unlockContext);
    };
  }, []);

  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  useEffect(() => {
    currentRef.current = currentTrack;
  }, [currentTrack]);

  // Similar suggestions follow the playing song: a fetch starts on track
  // change in smart mode. Stale answers are dropped by request id, so a slow
  // response never suggests for the wrong song. A failed request shows its
  // real reason and leaves the playlist's candidates as they were. Outside
  // smart mode the pool simply rests: it is tagged with its playlist, so it
  // can never feed another context.
  useEffect(() => {
    if (shuffleMode !== "smart" || !currentTrack || !isListContextKey(contextKey)) return;
    // A queue song is not the list's: suggestions wait for the list to resume.
    if (queueActive) return;
    const seed = currentTrack;
    // A streamed YouTube upload keeps its exact id: the server uses it for the
    // keyless YouTube Mix fallback when Spotify knows too little about it.
    const seedVideoId = youtubeVideoIdForRadio(seed, contextKey);
    const format = options.similarFormat ?? "aac";
    const requestId = ++similarRequestRef.current;
    const controller = new AbortController();
    const stale = () => similarRequestRef.current !== requestId || currentRef.current?.id !== seed.id;
    const usableCount = (tracks: Track[]): number => {
      const memory = suggestedMemoryRef.current.ids;
      const queued = new Set(queueRef.current.map((track) => track.id));
      return excludeLibrarySongs(
        tracks.filter(canPlayTrack),
        [...similarityRef.current.pool, ...queueRef.current],
      ).filter((track) => !memory.has(track.id) && !queued.has(track.id)).length;
    };
    const reportError = (message: string) => {
      similarErrorSeqRef.current += 1;
      setSimilarError({ id: similarErrorSeqRef.current, message });
    };
    void (async () => {
      try {
        const own = await fetchSimilarTracks(
          seed.artist,
          seed.title,
          SMART_MAX,
          controller.signal,
          seedVideoId,
        );
        if (stale()) return;
        if (own.error) {
          reportError(own.error);
          return;
        }
        let fresh = own.tracks.map((track) => toStreamedTrack(track, format));
        if (usableCount(fresh) === 0) {
          // Nothing new around this artist: borrow from the next artists of the
          // playlist, so suggestions keep the list's mood.
          for (const artist of upcomingOtherArtists(contextTracksRef.current, seed.id, seed.artist, 2)) {
            const borrowed = await fetchSimilarTracks(artist, "", SMART_MAX, controller.signal);
            if (stale()) return;
            if (borrowed.error) {
              reportError(borrowed.error);
              return;
            }
            fresh = [...fresh, ...borrowed.tracks.map((track) => toStreamedTrack(track, format))];
            if (usableCount(fresh) > 0) break;
          }
        }
        // Candidates from earlier songs of the same playlist stay as a reserve,
        // so the 2+1 rhythm does not run dry when one artist has nothing new.
        setSimilarPool((previous) => ({
          contextKey,
          tracks: mergeSimilarPools(fresh, previous.contextKey === contextKey ? previous.tracks : []),
        }));
      } catch (err) {
        if (!controller.signal.aborted) {
          reportError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => controller.abort();
  }, [currentTrack, shuffleMode, contextKey, options.similarFormat, queueActive]);

  // Search / Discover / Most Played radio: one fetch per seed supplies external
  // suggestions in smart mode and related-artist hints in every mode. The local
  // queue is already playing before this request starts; the answer only
  // refreshes the upcoming slots and never interrupts the current song.
  useEffect(() => {
    if (!isSearchRadioContextKey(contextKey) || !currentTrack) return;
    if (!isRadioEligibleTrack(currentTrack)) return;
    const seed = radioSeedRef.current ?? currentTrack;
    if (!isRadioEligibleTrack(seed)) return;
    const fetchKey = `${contextKey}\n${seed.id}`;
    if (radioFetchKeyRef.current === fetchKey) return;
    radioFetchKeyRef.current = fetchKey;
    radioAbortRef.current?.abort();
    radioExternalPoolRef.current = [];
    radioRelatedArtistsRef.current = [];
    const cleaned = cleanSeedArtistAndTitle(seed);
    const seedVideoId = youtubeVideoIdForRadio(seed, contextKey);
    const format = options.similarFormat ?? "aac";
    const requestId = ++radioRequestRef.current;
    const controller = new AbortController();
    radioAbortRef.current = controller;
    void (async () => {
      const result = await fetchSimilarTracks(
        cleaned.artist || seed.artist,
        cleaned.title || seed.title,
        SMART_MAX,
        controller.signal,
        seedVideoId,
      );
      if (radioRequestRef.current !== requestId || controller.signal.aborted) return;
      if (contextKeyRef.current !== contextKey || radioSeedRef.current?.id !== seed.id) return;
      if (result.error) {
        similarErrorSeqRef.current += 1;
        setSimilarError({ id: similarErrorSeqRef.current, message: result.error });
        return;
      }
      radioExternalPoolRef.current = result.tracks
        .map((track) => toStreamedTrack(track, format))
        .filter(isRadioEligibleTrack);
      radioRelatedArtistsRef.current = result.relatedArtists ?? [];
      radioRefillGuardRef.current = "";
      radioRebuildRef.current();
    })();
  }, [contextKey, currentTrack, options.similarFormat]);

  useEffect(() => () => {
    radioAbortRef.current?.abort();
    radioAbortRef.current = null;
    radioRequestRef.current += 1;
  }, []);

  useEffect(() => () => {
    prefetchAbortRef.current?.abort();
  }, []);

  /**
   * Lazy Web Audio setup: only at a user-initiated play, and only once the
   * sound actually needs effects.
   *
   * Plain playback deliberately stays on the native <audio> path. Feeding the
   * element to `createMediaElementSource` cannot be undone, and on iOS the
   * AudioContext is suspended the moment the app is backgrounded or the screen
   * locks - which silences the music. Keeping untouched playback off the graph
   * is what lets a track keep playing with the phone in a pocket.
   */
  /** The device cannot run the leveler: the switch goes off and says why. */
  const failLeveler = useCallback(() => {
    levelerRef.current = false;
    setLevelerState(false);
    setLevelerFailed(true);
    writeStoredLeveler(false);
  }, []);

  const ensureAudioGraph = useCallback((preservePitchOverride?: boolean) => {
    try {
      if (typeof window === "undefined") return;
      const el = audioRef.current;
      if (!el) return;
      // Speed is not graph-bound; applies even without Web Audio support.
      const preservePitch = preservePitchOverride ?? isVideoTrack(currentRef.current);
      applySpeedToElement(el, remixRef.current.speed, preservePitch);
      // Nothing to colour the sound with, and no graph built yet: stay native.
      // Once a graph exists the element is already routed through it, so there
      // is no going back and the settings still have to be applied below.
      if (!chainRef.current && !needsAudioGraph(remixRef.current, eqRef.current, levelerRef.current)) return;
      const Ctor = window.AudioContext;
      if (typeof Ctor !== "function") return;
      let ctx = audioCtxRef.current;
      if (!ctx) {
        try {
          // "playback" asks for a large output buffer: the default interactive
          // one underruns (crackles) once the tab is backgrounded or the device
          // is busy.
          ctx = new Ctor({ latencyHint: "playback" });
        } catch {
          // ignore: plain playback without effects continues
          return;
        }
        audioCtxRef.current = ctx;
      }
      window.clearTimeout(graphSuspendTimerRef.current);
      // Not only "suspended": a suspend() issued at pause may still be pending
      // while state reads "running". resume() is queued after it either way.
      if (ctx.state !== "closed") {
        try {
          const resumed = ctx.resume();
          if (resumed && typeof resumed.catch === "function") {
            resumed.catch(() => {
              // ignore
            });
          }
        } catch {
          // ignore
        }
      }
      let chain = chainRef.current;
      if (!chain) {
        try {
          chain = createRemixChain(ctx);
        } catch {
          // ignore
          return;
        }
        chainRef.current = chain;
        try {
          // On the graph the volume bar is the last gain here, not el.volume.
          // The element's volume is applied before the leveler, which read a
          // lowered bar as a quiet song and raised it back by up to 10 dB.
          // The element runs at 1 once routed here, so the two never multiply
          // (both at 0.5 played at 0.25).
          const fade = ctx.createGain();
          fade.gain.value = 1;
          fadeGainRef.current = fade;
          const level = ctx.createGain();
          level.gain.value = volumeToGain(volumeRef.current);
          levelGainRef.current = level;

          chain.output.connect(fade);
          fade.connect(level);
          level.connect(ctx.destination);
        } catch {
          // ignore
        }
      }
      // The chain must reflect current settings both on first setup and later.
      {
        const activeChain = chainRef.current;
        if (activeChain) {
          // Before apply, so a fresh chain starts with the leveler flag set.
          activeChain.setLeveler(levelerRef.current).catch(failLeveler);
          try {
            activeChain.apply(remixRef.current);
          } catch {
            // ignore
          }
          try {
            activeChain.applyEq(eqRef.current);
          } catch {
            // ignore
          }
        }
      }
      // createMediaElementSource may be called only once per element.
      if (!sourceRef.current) {
        try {
          const src = ctx.createMediaElementSource(el);
          sourceRef.current = src;
          if (levelGainRef.current) el.volume = 1;
          try {
            src.connect(chain.input);
          } catch {
            // ignore
          }
        } catch {
          // InvalidStateError: already connected; pass silently
        }
      }
    } catch {
      // Without Web Audio the app does not crash, plain playback continues.
    }
  }, [failLeveler]);

  const applyOrder = useCallback((ids: string[] | null, pos: number) => {
    orderIdsRef.current = ids;
    setOrderIds(ids);
    orderPosRef.current = pos;
    setOrderPos(pos);
  }, []);

  const applyPlayQueue = useCallback((next: QueueState<Track>) => {
    playQueueRef.current = next;
    setPlayQueue(next);
  }, []);

  /** The list song navigation counts from: the one a playing queue interrupted, else the current one. */
  const listCurrent = useCallback((): Track | null => {
    const state = playQueueRef.current;
    return state.active ? state.resume : currentRef.current;
  }, []);

  /** Call after the suggestion memory changed: the snapshot follows it. */
  const applySmartIds = useCallback((ids: string[]) => {
    smartIdsRef.current = ids;
    setSmartIds(ids);
    setSuggestedSnapshot([...suggestedMemoryRef.current.ids]);
  }, []);

  /** Builds the effective queue from the context; similar suggestions sprinkle in smart mode. */
  const buildEffectiveQueue = useCallback((context: Track[], mode: ShuffleMode): { queue: Track[]; smartIds: string[] } => {
    if (mode !== "smart") return { queue: context, smartIds: [] };
    const sim = similarityRef.current;
    const memory = suggestedMemoryRef.current.ids;
    // Suggestions come only from outside the library (discovery). Earlier
    // suggestions stay excluded, so rebuilds pick different songs.
    const exclude = new Set([...context.map((track) => track.id), ...memory]);
    // Neither a library song nor another version of a song in this list.
    const candidates = poolForContext(sim.similar, contextKeyRef.current);
    const outside = excludeLibrarySongs(candidates.filter(canPlayTrack), [...sim.pool, ...context]);
    // Only the next slot is filled here; later slots fill as songs change, so
    // every suggestion follows the song that is actually playing.
    const suggestions = takeFreshSimilar(outside, exclude, 1);
    const built = interleaveSuggestions(context, suggestions);
    for (const id of built.smartIds) memory.add(id);
    return built;
  }, []);

  const radioSimilarityContext = useCallback((): SimilarityContext => {
    const sim = similarityRef.current;
    return {
      likedIds: sim.likedIds,
      playlists: sim.playlists,
      pool: sim.pool,
      listeningHistory: listeningHistoryRef.current,
      wrappedMetaCache: sim.wrappedMetaCache,
      relatedArtists: radioRelatedArtistsRef.current,
      externalArtists: radioExternalPoolRef.current.map((track) => track.artist),
      skippedArtists: [...radioSkippedArtistsRef.current],
      now: Date.now(),
      driftAnchor: radioAnchorRef.current ?? undefined,
    };
  }, []);

  /**
   * Rebuilds the upcoming radio slots without touching the playing song.
   * `replaceUpcoming` false appends a batch (auto-refill); true swaps the
   * future after a mode change or a fresh external answer.
   */
  const refreshRadioQueue = useCallback((
    mode: ShuffleMode = shuffleModeRef.current,
    replaceUpcoming = true,
  ): boolean => {
    if (!isSearchRadioContextKey(contextKeyRef.current)) return false;
    const seed = radioSeedRef.current;
    const current = currentRef.current;
    if (!seed || !current || !isRadioEligibleTrack(seed)) return false;
    const queue = queueRef.current;
    const at = queue.findIndex((track) => track.id === current.id);
    const prefix = at >= 0 ? queue.slice(0, at + 1) : [current];
    const base = replaceUpcoming ? prefix : queue;
    const baseIds = new Set(base.map((track) => track.id));
    const baseSmartIds = smartIdsRef.current.filter((id) => baseIds.has(id));
    const radioMode = mode === "smart" ? "smart" : "off";
    const desiredTotal = Math.max(base.length + 1, base.length + 24);
    const result = refillSearchRadio(
      base,
      seed,
      similarityRef.current.pool.filter(canPlayTrack),
      radioExternalPoolRef.current,
      radioMode,
      radioSimilarityContext(),
      {
        limit: desiredTotal,
        smartIds: baseSmartIds,
        recentIds: new Set([...baseIds, ...suggestedMemoryRef.current.ids]),
        driftAnchor: radioAnchorRef.current ?? undefined,
        relatedArtists: radioRelatedArtistsRef.current,
        externalArtists: radioExternalPoolRef.current.map((track) => track.artist),
        skippedArtists: [...radioSkippedArtistsRef.current],
      },
    );
    const nextQueue = result.queue;
    queueRef.current = nextQueue;
    setQueue(nextQueue);
    applySmartIds(result.smartIds);
    applyOrder(null, nextQueue.findIndex((track) => track.id === current.id));
    radioFallbackIndexRef.current = result.fallbackStartIndex;
    return nextQueue.length > queue.length;
  }, [applyOrder, applySmartIds, radioSimilarityContext]);

  radioRebuildRef.current = refreshRadioQueue;
  radioRefillRef.current = () => refreshRadioQueue(shuffleModeRef.current, false);

  const checkRadioFallback = useCallback(() => {
    if (radioFallbackNotifiedRef.current) return;
    const fallbackAt = radioFallbackIndexRef.current;
    if (fallbackAt < 0) return;
    const current = currentRef.current;
    if (!current) return;
    const at = queueRef.current.findIndex((track) => track.id === current.id);
    if (at >= fallbackAt) {
      radioFallbackNotifiedRef.current = true;
      pushRadioNotice("radio-general");
    }
  }, [pushRadioNotice]);
  radioFallbackCheckRef.current = checkRadioFallback;

  // Each answer for the playing song refreshes the next unplayed suggestion,
  // so a suggestion follows the song right before it rather than one played
  // long ago; with none queued ahead it lands on the first rhythm slot after
  // the playing song. Build-time and late suggestions share the same 2+1
  // rule, so the pattern stays consistent.
  useEffect(() => {
    if (shuffleModeRef.current !== "smart" || similarPool.tracks.length === 0) return;
    if (standaloneContextRef.current || !isListContextKey(contextKeyRef.current)) return;
    if (playQueueRef.current.active) return;
    if (similarPool.contextKey !== contextKeyRef.current) return;
    const queued = queueRef.current;
    const cur = currentRef.current;
    const at = cur ? queued.findIndex((track) => track.id === cur.id) : -1;
    if (at < 0) return;
    const memory = suggestedMemoryRef.current.ids;
    const smartNow = new Set(smartIdsRef.current);
    const upcomingIndex = queued.findIndex((track, index) => index > at && smartNow.has(track.id));
    const upcoming = upcomingIndex >= 0 ? queued[upcomingIndex] : undefined;
    // The replaced suggestion never played, so it may come back later.
    const effective = upcoming ? queued.filter((_, index) => index !== upcomingIndex) : queued;
    const remembered = new Set([...memory].filter((id) => id !== upcoming?.id));
    const smart = new Set([...smartNow, ...remembered].filter((id) => id !== upcoming?.id));
    const slot = findRhythmSlot(effective, smart, at + 1);
    if (slot < 0) return;
    const pick = takeFreshSimilar(
      excludeLibrarySongs(similarPool.tracks.filter(canPlayTrack), [...similarityRef.current.pool, ...effective]),
      new Set([...effective.map((track) => track.id), ...remembered]),
      1,
    )[0];
    if (!pick || (upcoming?.id === pick.id && slot === upcomingIndex)) return;
    if (upcoming) memory.delete(upcoming.id);
    memory.add(pick.id);
    const nextEffective = [...effective.slice(0, slot), pick, ...effective.slice(slot)];
    queueRef.current = nextEffective;
    setQueue(nextEffective);
    applySmartIds([...smartIdsRef.current.filter((id) => id !== upcoming?.id), pick.id]);
    // Smart mode keeps natural queue order, so no order array is maintained.
  }, [similarPool, applySmartIds]);

  const cancelDelayedToggle = useCallback(() => {
    delayedToggleRef.current?.cancel();
  }, []);

  const startPlayback = useCallback((track: Track, nextQueue: Track[], startAt = 0) => {
    if (dataDeletedRef.current) return;
    playStartedAtRef.current = { id: track.id, at: performance.now() };
    cancelDelayedToggle();
    // A fade-out in flight must not pause the track that starts now.
    cancelPendingPause(pendingPauseRef);
    listeningSessionRef.current = { seconds: 0, counted: false, started: false };
    if (queueStartRef.current) {
      queueStartRef.current = false;
    } else if (currentRef.current?.id !== track.id) {
      // Anything but a restart of the same song starts outside the queue.
      applyPlayQueue(afterOutsideStart(playQueueRef.current, track.id, (queued) => queued.id));
    }
    if (currentRef.current?.id !== track.id) {
      entryRemixRef.current = generalRemixRef.current;
    }
    const resolvedRemix = readTrackRemixForTrack(track) ?? generalRemixRef.current;
    // A song never plays past its own ceiling, even when a video raised the
    // shared preset to 2x; a video plays at whatever it was set to.
    const nextRemix = capSongPlaybackSpeed(resolvedRemix, track);
    remixRef.current = nextRemix;
    setRemixState(nextRemix);
    ensureAudioGraph(isVideoTrack(track));
    const el = audioRef.current;
    const myRequest = ++requestRef.current;
    // Cancel a previous resolve immediately: it kills the server's yt-dlp
    // too, and the new track never queues behind it.
    resolveAbortRef.current?.abort();
    resolveAbortRef.current = null;
    prefetchAbortRef.current?.abort();
    prefetchAbortRef.current = null;
    prefetchedKeyRef.current = "";
    isResolvingRef.current = false;
    setIsResolving(false);
    cancelAllFormatWork();
    const url = getPlayableUrl(track);
    if (!el || !url) {
      requestRef.current += 1;
      loadedTrackIdRef.current = null;
      pendingSeekRef.current = null;
      if (el) {
        try {
          el.pause();
        } catch {
          // ignore
        }
        el.removeAttribute("src");
        el.load();
      }
      setIsPlaying(false);
      setPlayerError(
        track.source === "local"
          ? errorsRef.current.missingSource
          : errorsRef.current.noAudio,
      );
      return;
    }
    setPlayerError(null);
    setQueue(nextQueue);
    setCurrentTrack(track);
    queueRef.current = nextQueue;
    currentRef.current = track;
    const resumeAt = Number.isFinite(startAt) ? Math.max(0, startAt) : 0;
    currentTimeRef.current = resumeAt;
    pendingSeekRef.current = resumeAt;
    persistedTimeBucketRef.current = Math.floor(resumeAt / 5);
    setCurrentTime(resumeAt);
    setDuration(track.duration);
    persistPlaybackSession(track, contextKeyRef.current, resumeAt);

    const attachAndPlay = () => {
    try {
      window.clearTimeout(graphSuspendTimerRef.current);
      const ctx = audioCtxRef.current;
      if (ctx && ctx.state === "suspended") {
        try {
          void ctx.resume().then(() => {
            rampFadeGain(ctx, fadeGainRef.current, 1, RESUME_FADE_MS);
          }).catch(() => {
            // resume blocked
          });
        } catch {
          // ignore
        }
      }
      // Before switching sources the pipeline resets fully: when the old load
      // hangs half-done/stalled, the browser can silently reject the new src
      // (stuck at readyState 0). Empty src + load() drops the old state for sure.
      try {
        if (!el.paused && ctx && fadeGainRef.current && ctx.state === "running") {
          // Prevent pop/click: ramp gain down quickly before cutting audio stream
          rampFadeGain(ctx, fadeGainRef.current, 0, 15);
        }
        el.pause();
      } catch {
        // ignore
      }
      el.removeAttribute("src");
      el.load();
      el.src = url;
      loadedTrackIdRef.current = track.id;
      // A source switch can reset speed; reapply the current setting after the
      // source so it survives track changes.
      applySpeedToElement(el, remixRef.current.speed, isVideoTrack(currentRef.current));
      const activeChain = chainRef.current;
      if (activeChain) {
        try {
          activeChain.apply(remixRef.current);
        } catch {
          // ignore
        }
      }
      try {
        el.currentTime = pendingSeekRef.current ?? resumeAt;
        pendingSeekRef.current = null;
      } catch {
        // handleLoadedMetadata applies the stored position once metadata lands.
      }

      const executePlay = () => {
        const promise = el.play();
        if (promise && typeof promise.catch === "function") {
          promise.catch((err: unknown) => {
            // Stale event: when we already moved to another track, write no error.
            if (requestRef.current !== myRequest) return;
            const name = getPlayErrorName(err);
            if (name === "AbortError") return;
            if (name === "NotSupportedError") {
              if (retryStreamOnceRef.current(track)) return;
              setIsPlaying(false);
              setPlayerError(getUnplayableMessage(track, errorsRef.current));
              return;
            }
            // A source error (handleError) already present must not be
            // overwritten with the generic message.
            try {
              if (el.error) return;
            } catch {
              // ignore
            }
            setIsPlaying(false);
            setPlayerError(
              name === "NotAllowedError"
                ? errorsRef.current.blocked
                : errorsRef.current.startFailed,
            );
          });
        }
      };

      if (ctx && ctx.state === "suspended") {
        ctx.resume()
          .then(() => {
            if (requestRef.current === myRequest) {
              rampFadeGain(ctx, fadeGainRef.current, 1, RESUME_FADE_MS);
              executePlay();
            }
          })
          .catch(() => {
            if (requestRef.current === myRequest) {
              executePlay();
            }
          });
      } else {
        executePlay();
      }
    } catch {
      if (requestRef.current !== myRequest) return;
      setPlayerError(errorsRef.current.startFailed);
    }
    };

    // Remote source: never touch the element until the address resolves.
    //
    // `el.src` used to point straight at `/api/stream`, and the element hung
    // on a half-open download until yt-dlp finished (2-25s). Switching to a
    // ready track mid-wait forced the browser to tear that download down
    // first; the delay came from there. Now the only waiter is a `fetch`;
    // cancelling is instant and never touches the element.
    if (url.startsWith("/api/stream")) {
      loadedTrackIdRef.current = null;
      try {
        el.pause();
      } catch {
        // ignore
      }
      const controller = new AbortController();
      resolveAbortRef.current = controller;
      isResolvingRef.current = true;
      setIsResolving(true);
      // Badge probes must not start new yt-dlp runs meanwhile; the user is
      // waiting for sound, not a codec label.
      const releasePriority = beginPlaybackResolve();
      const queryIndex = url.indexOf("?");
      const search = queryIndex >= 0 ? url.slice(queryIndex + 1) : "";
      const fresh = freshResolveRef.current === track.id;
      freshResolveRef.current = null;
      void fetch(`/api/stream/resolve?${search}${fresh ? "&fresh=1" : ""}`, {
        signal: controller.signal,
        cache: "no-store",
      })
        .then(async (response) => {
          if (requestRef.current !== myRequest) return;
          // 499: the request was cancelled server side, the user is elsewhere.
          if (response.status === 499) return;
          if (response.ok) {
            attachAndPlay();
            return;
          }
          const data: unknown = await response.json().catch(() => null);
          const message =
            typeof data === "object" && data !== null &&
            typeof (data as Record<string, unknown>).error === "string"
              ? ((data as Record<string, unknown>).error as string)
              : errorsRef.current.noAudio;
          setIsPlaying(false);
          setPlayerError(message);
        })
        .catch((err: unknown) => {
          if (requestRef.current !== myRequest) return;
          if (getPlayErrorName(err) === "AbortError") return;
          setIsPlaying(false);
          setPlayerError(errorsRef.current.noAudio);
        })
        .finally(() => {
          releasePriority();
          if (resolveAbortRef.current === controller) resolveAbortRef.current = null;
          if (requestRef.current === myRequest) {
            isResolvingRef.current = false;
            setIsResolving(false);
          }
        });
      return;
    }

    attachAndPlay();
  }, [applyPlayQueue, ensureAudioGraph]);

  useEffect(() => {
    startPlaybackRef.current = startPlayback;
  }, [startPlayback]);

  /** Plays queue song `index`; stepping in from the list remembers where the list was. */
  const playQueueEntry = useCallback((index: number): boolean => {
    const state = playQueueRef.current;
    const entry = state.entries[index];
    if (!entry) return false;
    applyPlayQueue(startEntry(state, index, state.resume ?? currentRef.current));
    queueStartRef.current = true;
    startPlayback(entry.track, queueRef.current);
    return true;
  }, [applyPlayQueue, startPlayback]);

  /** Previous from the first queue song: the interrupted list song plays again, the queue waits. */
  const backToList = useCallback((): boolean => {
    const state = playQueueRef.current;
    const resume = state.resume;
    if (!state.active || !resume) return false;
    applyPlayQueue(backToResume(state));
    queueStartRef.current = true;
    startPlayback(resume, queueRef.current);
    return true;
  }, [applyPlayQueue, startPlayback]);

  /** A queue with nothing left hands back to the list; returns the song the list continues from. */
  const finishQueue = useCallback((): Track | null => {
    const from = listCurrent();
    if (playQueueRef.current.entries.length > 0) applyPlayQueue(emptyQueue());
    return from;
  }, [applyPlayQueue, listCurrent]);

  const playQueueEntryRef = useRef<(index: number) => boolean>(() => false);
  const finishQueueRef = useRef<() => Track | null>(() => null);

  useEffect(() => {
    playQueueEntryRef.current = playQueueEntry;
    finishQueueRef.current = finishQueue;
  }, [playQueueEntry, finishQueue]);

  // No ongoing resolve may dangle when the page/component unmounts: the
  // cancel reaches the server and no yt-dlp keeps running behind.
  useEffect(() => {
    const ref = resolveAbortRef;
    return () => {
      ref.current?.abort();
      ref.current = null;
    };
  }, []);

  /**
   * In purple mode the queue continues with similar pool tracks instead of
   * stopping at the end. Fresh suggestions join the line and the first one
   * plays immediately.
   */
  const tryRefill = useCallback((): boolean => {
    if (isSearchRadioContextKey(contextKeyRef.current)) {
      const before = queueRef.current.length;
      if (!refreshRadioQueue(shuffleModeRef.current, false)) return false;
      const current = currentRef.current;
      const nextQueue = queueRef.current;
      const at = current ? nextQueue.findIndex((track) => track.id === current.id) : -1;
      const next = at >= 0 ? nextQueue.slice(at + 1).find(canPlayTrack) : undefined;
      if (!next || nextQueue.length <= before) return false;
      startPlayback(next, nextQueue);
      return true;
    }
    if (shuffleModeRef.current !== "smart") return false;
    if (standaloneContextRef.current || !isListContextKey(contextKeyRef.current)) return false;
    const sim = similarityRef.current;
    const effective = queueRef.current;
    const memory = suggestedMemoryRef.current.ids;
    // At most one trailing suggestion from outside the library, only after
    // two normal songs, never a repeat of an earlier batch. No local
    // fallback: without a server answer the queue ends instead of
    // suggesting owned songs.
    const suggestion = refillSuggestion(
      effective,
      new Set(smartIdsRef.current),
      poolForContext(sim.similar, contextKeyRef.current).filter(canPlayTrack),
      sim.pool,
      memory,
    );
    if (!suggestion) return false;
    const suggestions = [suggestion];
    memory.add(suggestion.id);
    const nextEffective = [...effective, ...suggestions];
    queueRef.current = nextEffective;
    setQueue(nextEffective);
    applySmartIds([...smartIdsRef.current, ...suggestions.map((s) => s.id)]);
    const order = orderIdsRef.current;
    if (order) applyOrder([...order, ...suggestions.map((s) => s.id)], order.length);
    startPlayback(suggestions[0]!, nextEffective);
    return true;
  }, [applyOrder, applySmartIds, refreshRadioQueue, startPlayback]);

  /** One step in shuffled order from `from`; falls back safely when out of order. */
  const stepOrdered = useCallback((direction: 1 | -1, from: Track | null = currentRef.current): void => {
    let order = orderIdsRef.current;
    let effective = queueRef.current;
    const cur = from;
    if (!order || !cur || order.length <= 0 || effective.length <= 0) return;
    if (order.length <= 1) {
      // Expand once from the live list; never recurse on a still-short order.
      rehydrateRestoredQueueRef.current();
      order = orderIdsRef.current;
      effective = queueRef.current;
      if (!order || order.length <= 0 || effective.length <= 0) return;
    }
    const pos = order.indexOf(cur.id);
    const base = pos >= 0 ? pos : orderPosRef.current;
    let nextPos = base + direction;
    if (nextPos < 0 || nextPos >= order.length) {
      if (repeatModeRef.current !== "off") {
        if (order.length <= 0) return;
        nextPos = (nextPos + order.length) % order.length;
      } else if (direction === 1) {
        if (!tryRefill()) setIsPlaying(false);
        return;
      } else {
        return;
      }
    }
    const next = effective.find((t) => t.id === order[nextPos] && canPlayTrack(t));
    if (!next) return;
    applyOrder(order, nextPos);
    startPlayback(next, effective);
  }, [applyOrder, startPlayback, tryRefill]);

  const stepOrderedRef = useRef<(direction: 1 | -1, from?: Track | null) => void>(() => {});
  const rehydrateRestoredQueueRef = useRef<() => Track[] | null>(() => null);

  useEffect(() => {
    stepOrderedRef.current = stepOrdered;
  }, [stepOrdered]);

  const tryRefillRef = useRef<() => boolean>(() => false);

  useEffect(() => {
    tryRefillRef.current = tryRefill;
  }, [tryRefill]);

  /**
   * Repeat-all inside a smart playlist: the list starts over without the
   * suggestions of the round that just ended, and fresh ones are woven in,
   * so a second round never replays the first round's suggestions.
   */
  const restartSmartList = useCallback((from: Track | null = currentRef.current): boolean => {
    if (shuffleModeRef.current !== "smart") return false;
    if (standaloneContextRef.current || !isListContextKey(contextKeyRef.current)) return false;
    const cur = from;
    if (!cur) return false;
    const base = withoutSuggestions(queueRef.current, new Set(smartIdsRef.current));
    const first = contextRepeatTarget(base, cur.id, false);
    if (!first || !canPlayTrack(first)) return false;
    const built = buildEffectiveQueue(base, "smart");
    applySmartIds(built.smartIds);
    applyOrder(null, built.queue.findIndex((track) => track.id === first.id));
    startPlayback(first, built.queue);
    return true;
  }, [applyOrder, applySmartIds, buildEffectiveQueue, startPlayback]);

  const restartSmartListRef = useRef<(from?: Track | null) => boolean>(() => false);

  useEffect(() => {
    restartSmartListRef.current = restartSmartList;
  }, [restartSmartList]);

    // One HTMLAudioElement + real media events.
  useEffect(() => {
    if (dataDeletedRef.current) return;
    // Tell iOS this page is a music player before the element exists, so the
    // first play already runs under a playback session (keeps going at screen
    // lock instead of being treated as ambient audio).
    markPlaybackAudioSession();
    const el = new Audio();
    el.preload = "metadata";
    el.volume = volumeToGain(volumeRef.current);
    // The new element starts at the current speed; the lazily built chain
    // starts with current settings too (ensureAudioGraph).
    applySpeedToElement(el, remixRef.current.speed, isVideoTrack(currentRef.current));
    audioRef.current = el;

    // Background time is measured across the whole interval instead of reading
    // `document.hidden` only at tick time: a tab hidden for 30s that becomes
    // visible just before the tick used to count only 1.5s of it (iOS in
    // particular). `hiddenSince` marks when the page went hidden and is cleared
    // by the first tick that finds it visible again, so the interval covering
    // the hidden stretch keeps the 60s cap.
    let lastTick = performance.now();
    let hiddenSince: number | null = document.hidden ? lastTick : null;
    const handleVisibilityChange = () => {
      if (document.hidden) {
        hiddenSince = performance.now();
        flushWrappedSeconds(true);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    const handlePageHide = () => flushWrappedSeconds(true);
    window.addEventListener("pagehide", handlePageHide);
    const listeningTimer = window.setInterval(() => {
      if (dataDeletedRef.current) return;
      const now = performance.now();
      // A hidden tab throttles timers to about once a minute; the short cap
      // that trims seek/pause jumps would then count a whole minute as 1.5s.
      const wasHidden = document.hidden || hiddenSince !== null;
      const elapsed = Math.min((now - lastTick) / 1000, wasHidden ? 60 : 1.5);
      const listened = elapsed;
      lastTick = now;
      hiddenSince = document.hidden ? now : null;
      const track = currentRef.current;
      if (!track || el.paused || el.ended || el.seeking || el.readyState < 3) return;
      const session = listeningSessionRef.current;
      // A video is a watch, not a listen: only real music feeds the listening
      // history, so a video podcast cannot seed music recommendations.
      const video = isVideoTrack(track);
      if (!session.started) {
        session.started = true;
        if (!video) {
          recordListening(track.id, false);
          recordPlaylistFromContext(false);
        }
      }
      session.seconds += listened;
      // A short song or clip counts at half its real length instead of never
      // reaching a flat 30-second threshold.
      const mediaDuration = Number.isFinite(el.duration) && el.duration > 0
        ? el.duration
        : track.duration;
      const watchMark = Number.isFinite(mediaDuration) && mediaDuration > 0
        ? Math.min(30, mediaDuration * 0.5)
        : 30;
      const justCounted = !session.counted && session.seconds >= watchMark;
      if (justCounted) {
        session.counted = true;
        if (isSearchRadioContextKey(contextKeyRef.current) && isRadioEligibleTrack(track)) {
          radioAnchorRef.current = track;
        }
        if (!video) {
          recordListening(track.id, true, Math.max(1, session.seconds), track);
          recordPlaylistFromContext(true);
        } else {
          const pending = nonMusicPendingRef.current;
          if (pending.id !== track.id) {
            flushWrappedSeconds(true);
            pending.id = track.id;
            pending.seconds = 0;
          }
          if (!recordNonMusicSeconds(session.seconds)) pending.seconds = session.seconds;
        }
        // Only a real picture counts as a watch, and only after the same
        // threshold that marks a full listen.
        if (isWatchedVideo(track)) recordVideoWatch(track);
      }
      if (video && session.counted && !justCounted) {
        const pending = nonMusicPendingRef.current;
        if (pending.id !== track.id) {
          flushWrappedSeconds(true);
          pending.id = track.id;
          pending.seconds = 0;
        }
        pending.seconds += listened;
        if (pending.seconds >= 15) flushWrappedSeconds();
      }
      if (!video && session.counted && !justCounted) {
        const pending = wrappedPendingRef.current;
        if (pending.id !== track.id) {
          flushWrappedSeconds(true);
          pending.id = track.id;
          pending.seconds = 0;
        }
        pending.seconds += listened;
        if (pending.seconds >= 15) flushWrappedSeconds();
      }
    }, 1000);
    listeningTimerRef.current = listeningTimer;

    let lastTimeUpdate = 0;
    const handleTimeUpdate = () => {
      const track = currentRef.current;
      if (!track) return;
      const rawPos = Number.isFinite(el.currentTime) ? Math.max(0, el.currentTime) : 0;
      currentTimeRef.current = rawPos;

      const now = performance.now();
      const isNearEnd = el.duration > 0 && (el.duration - rawPos) < 0.5;
      if (!isNearEnd && (now - lastTimeUpdate < 250)) {
        return;
      }
      lastTimeUpdate = now;

      const position = Math.round(rawPos * 10) / 10;
      setCurrentTime(position);
      const bucket = Math.floor(position / 5);
      if (bucket !== persistedTimeBucketRef.current) {
        persistedTimeBucketRef.current = bucket;
        persistPlaybackSession(track, contextKeyRef.current, position);
      }
      if (shouldPrefetchNext(position, el.duration) && repeatModeRef.current !== "one") {
        const upcoming = playQueueRef.current;
        const list = queueRef.current;
        const at = list.findIndex((entry) => entry.id === track.id);
        const next = hasUpcoming(upcoming)
          ? upcoming.entries[upcomingIndex(upcoming)]?.track
          : orderIdsRef.current || at < 0
            ? undefined
            : list.slice(at + 1).find(canPlayTrack);
        const query = prefetchQuery(getPlayableUrl(next));
        const key = JSON.stringify([track.id, next?.id ?? ""]);
        if (next && query !== null && prefetchedKeyRef.current !== key) {
          prefetchAbortRef.current?.abort();
          const controller = new AbortController();
          prefetchAbortRef.current = controller;
          prefetchedKeyRef.current = key;
          void fetch(`/api/stream/resolve?${query}`, {
            cache: "no-store",
            signal: controller.signal,
          }).catch(() => {});
        }
      }
      if (isSearchRadioContextKey(contextKeyRef.current)) {
        radioFallbackCheckRef.current();
        const radioQueue = queueRef.current;
        const at = radioQueue.findIndex((entry) => entry.id === track.id);
        const remaining = at >= 0 ? radioQueue.length - at - 1 : 0;
        if (at >= 0 && remaining <= 2) {
          const guard = `${track.id}:${radioQueue.length}:${smartIdsRef.current.length}`;
          if (radioRefillGuardRef.current !== guard) {
            radioRefillGuardRef.current = guard;
            radioRefillRef.current();
          }
        }
      }
    };

    const handleLoadedMetadata = () => {
      const track = currentRef.current;
      if (!track) return;
      streamRetryRef.current = null;
      const rawDuration = Number.isFinite(el.duration) ? el.duration : 0;
      const d = Math.round(rawDuration * 10) / 10;
      setDuration(d);
      // Ensure playback speed and pitch preservation stay consistent across track switches
      applySpeedToElement(el, remixRef.current.speed, isVideoTrack(currentRef.current));
      const pending = pendingSeekRef.current;
      if (pending !== null) {
        const position = d > 0 ? Math.min(pending, Math.max(0, d - 0.25)) : pending;
        try {
          el.currentTime = position;
          currentTimeRef.current = position;
          setCurrentTime(position);
          pendingSeekRef.current = null;
        } catch {
          // Without source seek support, continue from the start.
        }
      }
      if (track.source === "local" && d > 0 && onDurationRef.current) {
        onDurationRef.current(track.id, d);
      }
    };

    const handlePlay = () => {
      // Every play lands here, including track switches that never pass
      // ensureAudioGraph: undo a suspend or a faded pause left by the last pause.
      window.clearTimeout(graphSuspendTimerRef.current);
      cancelPendingPause(pendingPauseRef);
      // Re-apply speed and pitch setting to prevent browser resetting playbackRate
      applySpeedToElement(el, remixRef.current.speed, isVideoTrack(currentRef.current));
      const ctx = audioCtxRef.current;
      if (ctx && ctx.state !== "closed") {
        if (ctx.state === "suspended") {
          void ctx.resume().then(() => {
            rampFadeGain(ctx, fadeGainRef.current, 1, RESUME_FADE_MS);
          }).catch(() => {});
        } else {
          rampFadeGain(ctx, fadeGainRef.current, 1, RESUME_FADE_MS);
        }
      }
      setIsPlaying(true);
      const track = currentRef.current;
      if (track) persistPlaybackSession(track, contextKeyRef.current, currentTimeRef.current);
    };
    const handlePause = () => {
      flushWrappedSeconds(true);
      setIsPlaying(false);
      // If we are currently resolving a stream track, this is an internal source switch,
      // not a user-initiated pause; do not schedule AudioContext suspension.
      if (isResolvingRef.current) {
        window.clearTimeout(graphSuspendTimerRef.current);
        const track = currentRef.current;
        if (track) persistPlaybackSession(track, contextKeyRef.current, currentTimeRef.current);
        return;
      }
      // A paused element still feeds a running AudioContext, which keeps an
      // output stream open and burning CPU. Suspending closes the stream;
      // ensureAudioGraph and handlePlay resume it on the next play.
      window.clearTimeout(graphSuspendTimerRef.current);
      graphSuspendTimerRef.current = window.setTimeout(() => {
        const ctx = audioCtxRef.current;
        if (!ctx || ctx.state !== "running" || !el.paused) return;
        try {
          void ctx.suspend().catch(() => {
            // ignore
          });
        } catch {
          // ignore
        }
      }, GRAPH_SUSPEND_DELAY_MS);
      const track = currentRef.current;
      if (track) persistPlaybackSession(track, contextKeyRef.current, currentTimeRef.current);
    };

    const handleEnded = () => {
      flushWrappedSeconds(true);
      let q = queueRef.current;
      const cur = currentRef.current;
      if (!cur) {
        setIsPlaying(false);
        return;
      }

      // Loop single: seamlessly restart current track without tearing down the audio pipeline
      if (repeatModeRef.current === "one") {
        // A new pass is a new listen: without this the flags stay set from the
        // first loop and the repeat never counts again.
        listeningSessionRef.current = { seconds: 0, counted: false, started: false };
        try {
          el.currentTime = 0;
          currentTimeRef.current = 0;
          setCurrentTime(0);
          const p = el.play();
          if (p && typeof p.catch === "function") {
            p.catch(() => {
              startPlaybackRef.current(cur, q, 0);
            });
          }
          return;
        } catch {
          startPlaybackRef.current(cur, q, 0);
          return;
        }
      }

      // The queue goes first, in its own order: no shuffle, no suggestions.
      const pending = playQueueRef.current;
      if (hasUpcoming(pending)) {
        playQueueEntryRef.current(upcomingIndex(pending));
        return;
      }
      // A finished queue hands back to the list song it interrupted.
      const listCur = finishQueueRef.current() ?? cur;

      // A restored one-track queue is expanded from the live list before the
      // normal order/sequential logic below decides whether it may wrap.
      if (q.length <= 1) {
        const expanded = rehydrateRestoredQueueRef.current();
        if (expanded) q = expanded;
      }

      // Shuffled progress owns the order; never fall into natural logic.
      if (orderIdsRef.current) {
        if (orderIdsRef.current.length <= 0 || q.length <= 0) {
          setIsPlaying(false);
          return;
        }
        stepOrderedRef.current(1, listCur);
        return;
      }

      const idx = q.findIndex((t) => t.id === listCur.id);
      const rest = idx >= 0 ? q.slice(idx + 1) : [];
      const next = rest.find((t) => canPlayTrack(t));
      if (next) {
        startPlaybackRef.current(next, q);
        return;
      }

      if (isSearchRadioContextKey(contextKeyRef.current)) {
        // Radio is continuous in repeat-off and repeat-context. Repeat-one was
        // handled above; reaching the end refills instead of wrapping a short
        // queue back onto the song that just ended.
        if (tryRefillRef.current()) return;
        setIsPlaying(false);
        return;
      }

      if (repeatModeRef.current === "context") {
        if (restartSmartListRef.current(listCur)) return;
        const first = contextRepeatTarget(q, listCur.id, standaloneContextRef.current, contextKeyRef.current);
        if (first) {
          startPlaybackRef.current(first, q);
          return;
        }
      } else if (
        shuffleModeRef.current === "smart" &&
        !standaloneContextRef.current &&
        isListContextKey(contextKeyRef.current)
      ) {
        // Queue end in smart mode: one trailing suggestion, then a real stop.
        // Falling back to a random library song would break the 2+1 rhythm
        // and seed irrelevant suggestions, so repeat-off ends here.
        if (tryRefillRef.current()) return;
      } else {
        const fallback = fallbackQueueRef.current;
        const fallbackIndex = fallback.findIndex((t) => t.id === listCur.id);
        const outside = nextPlayableFallback(fallback, fallbackIndex, listCur.id);
        if (outside) {
          contextKeyRef.current = "fallback";
          setContextKey("fallback");
          startPlaybackRef.current(outside, fallback);
          return;
        }
      }
      setIsPlaying(false);
    };

    const handleError = () => {
      // After source cleanup (active track removed / emptied), an empty-source
      // error event is never shown to the user as an error.
      try {
        if (!el.currentSrc && !el.getAttribute("src")) return;
      } catch {
        // ignore
      }
      const track = currentRef.current;
      if (!track) return;
      // A late error from the previous source, while this track is still
      // resolving, belongs to no current load and must not spend its retry.
      if (loadedTrackIdRef.current !== track.id) return;
      if (retryStreamOnceRef.current(track)) return;
      setIsPlaying(false);
      setPlayerError(getUnplayableMessage(track, errorsRef.current));
    };

    el.addEventListener("timeupdate", handleTimeUpdate);
    el.addEventListener("loadedmetadata", handleLoadedMetadata);
    el.addEventListener("play", handlePlay);
    el.addEventListener("pause", handlePause);
    el.addEventListener("ended", handleEnded);
    el.addEventListener("error", handleError);

    return () => {
      window.clearInterval(listeningTimer);
      if (listeningTimerRef.current === listeningTimer) listeningTimerRef.current = null;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
      flushWrappedSeconds(true);
      el.pause();
      el.removeEventListener("timeupdate", handleTimeUpdate);
      el.removeEventListener("loadedmetadata", handleLoadedMetadata);
      el.removeEventListener("play", handlePlay);
      el.removeEventListener("pause", handlePause);
      el.removeEventListener("ended", handleEnded);
      el.removeEventListener("error", handleError);
      el.removeAttribute("src");
      el.load();
      loadedTrackIdRef.current = null;
      try {
        chainRef.current?.dispose();
      } catch {
        // ignore
      }
      chainRef.current = null;
      sourceRef.current = null;
      fadeGainRef.current = null;
      levelGainRef.current = null;
      cancelPendingPause(pendingPauseRef);
      window.clearTimeout(graphSuspendTimerRef.current);
      const graphCtx = audioCtxRef.current;
      audioCtxRef.current = null;
      if (graphCtx) {
        try {
          void graphCtx.close();
        } catch {
          // ignore
        }
      }
      audioRef.current = null;
    };
  }, [recordListening, recordPlaylistFromContext, flushWrappedSeconds, recordNonMusicSeconds]);

  // Pulled settings must not be considered until both stored choices are read.
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => [readStoredRemix(), readStoredEq()] as const)
      .then(([storedRemix, storedEq]) => {
        if (cancelled) return;
        if (storedRemix !== null) {
          generalRemixRef.current = storedRemix;
          entryRemixRef.current = storedRemix;
          remixRef.current = storedRemix;
          setRemixState(storedRemix);
          const el = audioRef.current;
          if (el) applySpeedToElement(el, storedRemix.speed, isVideoTrack(currentRef.current));
          const chain = chainRef.current;
          if (chain) {
            try {
              chain.apply(storedRemix);
            } catch {
              // ignore
            }
          }
        }
        if (storedEq !== null) {
          eqRef.current = storedEq;
          setEqState(storedEq);
          const chain = chainRef.current;
          if (chain) {
            try {
              chain.applyEq(storedEq);
            } catch {
              // ignore
            }
          }
        }
        setSettingsHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // On every active-setting change (stored setting from hydration included)
  // apply to sound: even when a state change misses the imperative timing,
  // sound stays in sync. No state writes, only the live element/chain.
  useEffect(() => {
    const el = audioRef.current;
    if (el) applySpeedToElement(el, remix.speed, isVideoTrack(currentRef.current));
    const chain = chainRef.current;
    if (chain) {
      try {
        chain.apply(remix);
      } catch {
        // ignore
      }
    }
  }, [remix]);

  useEffect(() => {
    const chain = chainRef.current;
    if (chain) {
      try {
        chain.applyEq(eq);
      } catch {
        // ignore
      }
    }
  }, [eq]);

  // The leveler comes back the way it was left. With no graph yet, the next
  // play builds one (needsAudioGraph counts the leveler).
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => readStoredLeveler())
      .then((stored) => {
        if (cancelled || stored === null) return;
        levelerRef.current = stored;
        setLevelerState(stored);
        chainRef.current?.setLeveler(stored).catch(failLeveler);
      });
    return () => {
      cancelled = true;
    };
  }, [failLeveler]);

  /** Expands a standalone Search song only while repeat is off. */
  const buildPlaybackContext = useCallback((
    context: Track[],
    startId: string,
    shuffle: ShuffleMode,
    repeat: RepeatMode,
  ): Track[] => {
    if (!standaloneContextRef.current || repeat !== "off") return context;
    const current = context.find((track) => track.id === startId) ?? currentRef.current;
    if (!current) return context;
    const expanded = buildStandaloneContext(
      current,
      fallbackQueueRef.current.filter(canPlayTrack),
    );
    // Search never takes the smart path: shuffle means plain green shuffle
    // through every song, sequential means library order.
    const effective = effectiveShuffleForContext(shuffle, contextKeyRef.current, true);
    if (effective !== "smart") return expanded;
    const ids = buildShuffleOrder(
      expanded.map((track) => track.id),
      current.id,
      listeningHistoryRef.current,
    );
    const byId = new Map(expanded.map((track) => [track.id, track]));
    return ids.map((id) => byId.get(id)).filter((track): track is Track => track !== undefined);
  }, []);

  /** A queue + order is built in the new context; the playing track starts separately. */
  const setupContext = useCallback((context: Track[], startId: string) => {
    contextTracksRef.current = context;
    // A new context starts with a clean suggestion memory; rebuilds of the
    // same context keep it so fresh batches differ from earlier ones.
    if (suggestedMemoryRef.current.key !== contextKeyRef.current) {
      suggestedMemoryRef.current = { key: contextKeyRef.current, ids: new Set() };
    }
    const effectiveMode = effectiveShuffleForContext(
      shuffleModeRef.current,
      contextKeyRef.current,
      standaloneContextRef.current,
    );
    if (isSearchRadioContextKey(contextKeyRef.current)) {
      const start = context.find((track) => track.id === startId) ?? currentRef.current;
      if (start && isRadioEligibleTrack(start)) {
        radioSeedRef.current = start;
        const built = buildSearchRadioQueue(
          start,
          similarityRef.current.pool.filter(canPlayTrack),
          radioExternalPoolRef.current,
          effectiveMode === "smart" ? "smart" : "off",
          radioSimilarityContext(),
          {
            limit: 31,
            driftAnchor: radioAnchorRef.current ?? undefined,
            relatedArtists: radioRelatedArtistsRef.current,
            externalArtists: radioExternalPoolRef.current.map((track) => track.artist),
            skippedArtists: [...radioSkippedArtistsRef.current],
          },
        );
        contextTracksRef.current = [start];
        queueRef.current = built.queue;
        setQueue(built.queue);
        applySmartIds(built.smartIds.filter((id) => built.queue.some((track) => track.id === id)));
        applyOrder(null, built.queue.findIndex((track) => track.id === start.id));
        radioFallbackIndexRef.current = built.fallbackStartIndex;
        return;
      }
    }
    const playbackContext = buildPlaybackContext(
      context,
      startId,
      effectiveMode,
      repeatModeRef.current,
    );
    const smartContext = effectiveMode === "smart" && isListContextKey(contextKeyRef.current)
      ? buildShuffledContext(playbackContext, startId, listeningHistoryRef.current)
      : playbackContext;
    // "Add to queue" songs are not part of the list; they wait in their own
    // queue, which survives a new list.
    const { queue: effective, smartIds: ids } = buildEffectiveQueue(smartContext, effectiveMode);
    applySmartIds(ids);
    queueRef.current = effective;
    setQueue(effective);
    if (effectiveMode !== "on") {
      // Sequential playback follows the prepared queue. Smart mode prepares a
      // shuffled base context before suggestions are interleaved, preserving
      // both random playlist order and the 2+1 suggestion rhythm.
      applyOrder(null, effective.findIndex((t) => t.id === startId));
      return;
    }
    const playableIds = effective.filter(canPlayTrack).map((t) => t.id);
    const order = buildShuffleOrder(playableIds, startId, listeningHistoryRef.current);
    applyOrder(order, Math.max(0, order.indexOf(startId)));
  }, [applyOrder, applySmartIds, buildEffectiveQueue, buildPlaybackContext, radioSimilarityContext]);

  const playTracks = useCallback(
    (
      tracks: Track[],
      startId: string,
      fallbackTracks: Track[] = tracks,
      contextKey = "default",
      standalone = false,
    ) => {
      if (dataDeletedRef.current) return;
      cancelDelayedToggle();
      const start = tracks.find((t) => t.id === startId);
      if (!start) return;
      fallbackQueueRef.current = fallbackTracks;
      setFallbackQueue(fallbackTracks);
      standaloneContextRef.current = standalone;
      contextKeyRef.current = contextKey;
      setContextKey(contextKey);
      if (isSearchRadioContextKey(contextKey) && isRadioEligibleTrack(start)) {
        const previousSeed = radioSeedRef.current;
        radioSeedRef.current = start;
        if (previousSeed?.id !== start.id) {
          radioExternalPoolRef.current = [];
          radioRelatedArtistsRef.current = [];
        }
        radioAnchorRef.current = null;
        radioSkippedArtistsRef.current = new Set();
        radioFallbackIndexRef.current = -1;
        radioFallbackNotifiedRef.current = false;
        radioRefillGuardRef.current = "";
        radioFetchKeyRef.current = "";
        radioRequestRef.current += 1;
      } else {
        radioSeedRef.current = null;
        radioFallbackIndexRef.current = -1;
        radioFetchKeyRef.current = "";
        radioAbortRef.current?.abort();
        radioAbortRef.current = null;
        radioRequestRef.current += 1;
      }
      // Purple stays selected outside a playlist; setupContext plays it as
      // plain shuffle there and suggestions return in the next playlist.
      if (!canPlayTrack(start)) {
        requestRef.current += 1;
        resolveAbortRef.current?.abort();
        resolveAbortRef.current = null;
        isResolvingRef.current = false;
        setIsResolving(false);
        cancelAllFormatWork();
        loadedTrackIdRef.current = null;
        pendingSeekRef.current = null;
        const staleEl = audioRef.current;
        if (staleEl) {
          try {
            staleEl.pause();
          } catch {
            // ignore
          }
          staleEl.removeAttribute("src");
          staleEl.load();
        }
        setQueue(tracks);
        queueRef.current = tracks;
        contextTracksRef.current = tracks;
        applySmartIds([]);
        applyOrder(null, tracks.findIndex((t) => t.id === startId));
        setCurrentTrack(start);
        currentRef.current = start;
        currentTimeRef.current = 0;
        setCurrentTime(0);
        setDuration(start.duration);
        setIsPlaying(false);
        setPlayerError(
          start.source === "local"
            ? errorsRef.current.missingSource
            : errorsRef.current.noAudio,
        );
        return;
      }
      setupContext(tracks, startId);
      startPlayback(start, queueRef.current);
    },
    [applyOrder, applySmartIds, startPlayback, setupContext],
  );

  /**
   * Puts the last track back into the UI and the OS media session, but never
   * starts sound by itself on page load. A later Play on the headphones opens
   * the same source.
   */
  const preparePlayback = useCallback(
    (track: Track, position: number, storedContextKey: string, pool: Track[]) => {
      if (!modesLoadedRef.current) {
        const storedShuffle = loadShuffleMode();
        shuffleModeRef.current = storedShuffle;
        setShuffleMode(storedShuffle);
        const storedRepeat = loadRepeatMode();
        repeatModeRef.current = storedRepeat;
        setRepeatMode(storedRepeat);
        modesLoadedRef.current = true;
      }
      resolveAbortRef.current?.abort();
      resolveAbortRef.current = null;
      requestRef.current += 1;
      const resumeAt = track.duration > 0 && position >= track.duration - 2
        ? 0
        : Math.max(0, position);
      // A restored session used to keep only the single track as its queue,
      // while the context key still said `playlist:<id>`. The moment that one
      // track ended the queue was empty, so playback dropped into the library
      // fallback and the key became "fallback" for the rest of the session.
      // From there every song still counted for itself but the list it came
      // from counted for nothing, so lists fell behind songs in Most Listened
      // after every restart. Rebuilding the list's own queue keeps the
      // restored session inside the list, and keeps crediting it.
      const nextQueue = restoreQueueForContext(
        track,
        storedContextKey,
        pool,
        similarityRef.current.playlists,
        {
          likedIds: options.likedIds,
          idMapping: options.idMapping,
          resolveContextTracks: options.resolveContextTracks,
        },
      );
      restoredContextRef.current = { contextKey: storedContextKey, trackId: track.id };
      fallbackQueueRef.current = pool;
      standaloneContextRef.current =
        storedContextKey.startsWith("search:") ||
        storedContextKey.startsWith("stream:") ||
        storedContextKey.startsWith("local:");
      contextKeyRef.current = storedContextKey;
      currentRef.current = track;
      currentTimeRef.current = resumeAt;
      pendingSeekRef.current = resumeAt;
      persistedTimeBucketRef.current = Math.floor(resumeAt / 5);
      // Built the way a tap builds it, so shuffle (and purple's shuffled
      // base) survives a reload; the list used to come back in plain order
      // under a lit shuffle button.
      if (isSearchRadioContextKey(storedContextKey) && isRadioEligibleTrack(track)) {
        radioSeedRef.current = track;
        radioAnchorRef.current = null;
        radioSkippedArtistsRef.current = new Set();
        radioFallbackIndexRef.current = -1;
        radioFallbackNotifiedRef.current = false;
        radioFetchKeyRef.current = "";
      } else {
        radioSeedRef.current = null;
        radioFallbackIndexRef.current = -1;
      }
      setupContext(nextQueue, track.id);
      setFallbackQueue(pool);
      setContextKey(storedContextKey);
      setCurrentTrack(track);
      setCurrentTime(resumeAt);
      setDuration(track.duration);
      setIsPlaying(false);
      setPlayerError(null);

      // The restored track resolves its own remix exactly as a fresh start
      // would; without this the general preset played instead, and a song
      // could even start past its own 1.5x ceiling.
      const resolvedRemix = readTrackRemixForTrack(track) ?? generalRemixRef.current;
      const nextRemix = capSongPlaybackSpeed(resolvedRemix, track);
      remixRef.current = nextRemix;
      setRemixState(nextRemix);

      const el = audioRef.current;
      const url = getPlayableUrl(track);
      if (!el || !url) return;
      try {
        el.pause();
        el.removeAttribute("src");
        el.load();
        loadedTrackIdRef.current = null;
        // Do not start stream resolution on page load. When a physical Play
        // command arrives, startPlayback takes the cancellable resolve path.
        if (url.startsWith("/api/stream")) return;
        el.src = url;
        loadedTrackIdRef.current = track.id;
        applySpeedToElement(el, remixRef.current.speed, isVideoTrack(currentRef.current));
        el.load();
      } catch {
        loadedTrackIdRef.current = null;
      }
    },
    [setupContext, options.likedIds, options.idMapping, options.resolveContextTracks],
  );

  const rehydrateRestoredQueue = useCallback((): Track[] | null => {
    const restored = restoredContextRef.current;
    if (!restored) return null;
    const current = currentRef.current;
    if (!current || current.id !== restored.trackId) return null;
    if (contextKeyRef.current !== restored.contextKey) return null;
    if (!isExpandableContextKey(restored.contextKey)) return null;
    if (queueRef.current.length > 1) return queueRef.current;
    const resolved = restoreQueueForContext(
      current,
      restored.contextKey,
      options.pool ?? [],
      options.playlists ?? [],
      {
        likedIds: options.likedIds,
        idMapping: options.idMapping,
        resolveContextTracks: options.resolveContextTracks,
      },
    );
    if (resolved.length <= 1) return null;
    setupContext(resolved, current.id);
    return queueRef.current.length > 1 ? queueRef.current : null;
  }, [
    options.pool,
    options.playlists,
    options.likedIds,
    options.idMapping,
    options.resolveContextTracks,
    setupContext,
  ]);
  rehydrateRestoredQueueRef.current = rehydrateRestoredQueue;

  useEffect(() => {
    if (restoredSessionRef.current || options.restoreReady === false) return;
    // Something already started while the library was still loading: the
    // restore would pause it and load the old session in its place.
    if (currentRef.current) {
      restoredSessionRef.current = true;
      return;
    }
    const stored = loadPlaybackSession();
    if (!stored) {
      restoredSessionRef.current = true;
      return;
    }
    const pool = options.pool ?? [];
    const track = resolvePlaybackTrack(stored, pool, options.idMapping);
    if (!track) {
      clearPlaybackSession();
      restoredSessionRef.current = true;
      return;
    }
    // Synchronous restore: a cancelled microtask used to leave the permanent
    // guard set while no session was restored, so the next render never tried.
    preparePlayback(track, stored.position, stored.contextKey, pool);
    restoredSessionRef.current = true;
  }, [
    options.pool,
    options.restoreReady,
    options.playlists,
    options.likedIds,
    options.idMapping,
    options.resolveContextTracks,
    preparePlayback,
  ]);

  // Playlists can arrive after the library says it is hydrated (slow API,
  // mobile wake). A one-track restored queue expands silently as soon as the
  // real list is available; playback is not paused or seeked.
  useEffect(() => {
    const restored = restoredContextRef.current;
    if (!restored) return;
    const current = currentRef.current;
    if (!current || current.id !== restored.trackId) return;
    if (contextKeyRef.current !== restored.contextKey) return;
    if (queueRef.current.length > 1) return;
    if (!isExpandableContextKey(restored.contextKey)) return;
    const resolved = restoreQueueForContext(
      current,
      restored.contextKey,
      options.pool ?? [],
      options.playlists ?? [],
      {
        likedIds: options.likedIds,
        idMapping: options.idMapping,
        resolveContextTracks: options.resolveContextTracks,
      },
    );
    if (resolved.length <= 1) return;
    setupContext(resolved, current.id);
  }, [
    options.pool,
    options.playlists,
    options.likedIds,
    options.idMapping,
    options.resolveContextTracks,
    setupContext,
  ]);

  const toggle = useCallback(() => {
    if (dataDeletedRef.current) return;
    cancelDelayedToggle();
    const el = audioRef.current;
    const track = currentRef.current;
    if (!el || !track) return;
    if (!canPlayTrack(track)) return;
    if (el.paused) {
      // Replaying a finished song is a new listen, not the old counted one.
      if (el.ended) {
        startPlayback(track, queueRef.current, 0);
        return;
      }
      if (loadedTrackIdRef.current !== track.id || !el.getAttribute("src")) {
        const nextQueue = queueRef.current.length > 0 ? queueRef.current : [track];
        startPlayback(track, nextQueue, currentTimeRef.current);
        return;
      }
      ensureAudioGraph();
      setPlayerError(null);
      const myRequest = requestRef.current;
      const promise = el.play();
      if (promise && typeof promise.catch === "function") {
        promise.catch((err: unknown) => {
          if (requestRef.current !== myRequest) return;
          const name = getPlayErrorName(err);
          if (name === "AbortError") return;
          if (name === "NotSupportedError") {
            if (retryStreamOnceRef.current(track)) return;
            setIsPlaying(false);
            setPlayerError(getUnplayableMessage(track, errorsRef.current));
            return;
          }
          // A source error (handleError) already present must not be
          // overwritten with the generic message.
          try {
            if (el.error) return;
          } catch {
            // ignore
          }
          setIsPlaying(false);
          setPlayerError(
            name === "NotAllowedError"
              ? errorsRef.current.blocked
              : errorsRef.current.startFailed,
          );
        });
      }
    } else if (pendingPauseRef.current) {
      // Tapped again during the fade-out: keep playing.
      cancelPendingPause(pendingPauseRef);
      rampFadeGain(audioCtxRef.current, fadeGainRef.current, 1, RESUME_FADE_MS);
    } else {
      pauseWithFade(el, audioCtxRef.current, fadeGainRef.current, pendingPauseRef);
    }
  }, [ensureAudioGraph, startPlayback]);

  /**
   * Runs a toggle after a delay, but only if nothing else takes over playback
   * first. A new play action or a playing/track state change cancels it.
   */
  const scheduleDelayedToggle = useCallback((delayMs: number) => {
    if (!delayedToggleRef.current) {
      delayedToggleRef.current = createTrackedTimeout<number>(
        (callback, ms) => window.setTimeout(callback, ms),
        (handle) => window.clearTimeout(handle),
      );
    }
    delayedToggleRef.current.schedule(() => {
      toggle();
    }, delayMs);
  }, [toggle]);

  useEffect(() => {
    cancelDelayedToggle();
  }, [isPlaying, currentTrack?.id, cancelDelayedToggle]);

  useEffect(() => () => cancelDelayedToggle(), [cancelDelayedToggle]);

  const seekTo = useCallback((seconds: number) => {
    if (dataDeletedRef.current) return;
    const el = audioRef.current;
    if (!el) return;
    const track = currentRef.current;
    if (!track && !(Number.isFinite(el.duration) && el.duration > 0)) return;
    const plan = planSeek(seconds, el.duration, track?.duration);
    if (!plan) return;
    const { position, applyToElement } = plan;
    pendingSeekRef.current = position;
    currentTimeRef.current = position;
    setCurrentTime(position);
    if (track) persistPlaybackSession(track, contextKeyRef.current, position);
    if (!applyToElement) return;
    try {
      el.currentTime = position;
    } catch {
      // pass silently when seeking is unsupported
    }
  }, []);

  const setVolume = useCallback((value: number) => {
    const el = audioRef.current;
    const clamped = Math.max(0, Math.min(1, value));
    volumeRef.current = clamped;
    setVolumeState(clamped);
    const gain = volumeToGain(clamped);
    const level = sourceRef.current ? levelGainRef.current : null;
    if (level) {
      // A short glide, so dragging the bar does not click.
      level.gain.setTargetAtTime(gain, level.context.currentTime, 0.015);
    } else if (pendingPauseRef.current && pendingPauseRef.current.volume !== null) {
      pendingPauseRef.current.volume = gain;
    }
    if (el) {
      if (!level) el.volume = gain;
      if (clamped > 0 && el.muted) {
        el.muted = false;
        setMuted(false);
      }
    }
  }, []);

  const toggleMute = useCallback(() => {
    const el = audioRef.current;
    setMuted((prev) => {
      const next = !prev;
      if (el) el.muted = next;
      return next;
    });
  }, []);

  const playableQueue = useMemo(() => queue.filter((t) => canPlayTrack(t)), [queue]);
  const playableFallbackQueue = useMemo(
    () => fallbackQueue.filter((t) => canPlayTrack(t)),
    [fallbackQueue],
  );

  // While a queue song plays the list stays where it was: its positions
  // count from the song the queue interrupted.
  const listTrack = playQueue.active ? playQueue.resume : currentTrack;

  const currentIndex = useMemo(() => {
    if (!listTrack) return -1;
    return playableQueue.findIndex((t) => t.id === listTrack.id);
  }, [playableQueue, listTrack]);

  const fallbackIndex = useMemo(() => {
    if (!listTrack) return -1;
    return playableFallbackQueue.findIndex((t) => t.id === listTrack.id);
  }, [playableFallbackQueue, listTrack]);

  const canWrapContext =
    listTrack !== null &&
    playableQueue.some((t) => t.id !== listTrack.id);
  const radioActive = isSearchRadioContextKey(contextKey) && listTrack !== null;
  /** Whether a queue-end refill could add a suggestion right now. */
  const smartMayRefill = useMemo(() => {
    if (radioActive) return true;
    if (shuffleMode !== "smart" || queue.length === 0) return false;
    if (!isListContextKey(contextKey)) return false;
    // Same question the refill asks, with the same suggestion memory.
    return refillSuggestion(
      queue,
      new Set(smartIds),
      poolForContext(similarPool, contextKey).filter(canPlayTrack),
      options.pool ?? [],
      new Set(suggestedSnapshot),
    ) !== undefined;
  }, [radioActive, shuffleMode, contextKey, options.pool, queue, smartIds, similarPool, suggestedSnapshot]);
  const orderedActive = orderIds !== null;
  // Purple outside a playlist/radio plays as plain shuffle, so only those
  // contexts count as "smart" for the buttons below.
  const smartInPlaylist = shuffleMode === "smart" && isListContextKey(contextKey);
  // Repeat-one restarts the same song on next/previous, so both stay enabled.
  const repeatOneActive = repeatMode === "one" && currentTrack !== null;
  // Repeat-all wraps a list onto itself, a one-song list included; the ended
  // handler restarts that song, so Next has to be able to do the same.
  const canRepeatContext = repeatMode === "context" && listTrack !== null;
  const canGoNext = repeatOneActive || canRepeatContext || radioActive || hasUpcoming(playQueue) || (orderedActive
    ? repeatMode !== "off" || orderPos < orderIds.length - 1 || smartMayRefill
    : repeatMode === "off"
      ? (currentIndex >= 0 && currentIndex < playableQueue.length - 1) ||
        (smartInPlaylist
          ? smartMayRefill
          : hasPlayableFallbackAfter(playableFallbackQueue, fallbackIndex, listTrack?.id))
      : canWrapContext);
  // A queue song can always step back: to the queue song before it, or to the list.
  const canGoPrev = repeatOneActive || playQueue.active || (orderedActive
    ? repeatMode !== "off" || orderPos > 0
    : repeatMode === "off"
      ? currentIndex > 0 || (!smartInPlaylist && fallbackIndex > 0)
      : canWrapContext);

  /**
   * The next song: the queue's, else the list's. `afterDelete` skips
   * repeat-one, since a deleted song cannot start over.
   */
  const advance = useCallback((afterDelete = false) => {
    if (dataDeletedRef.current) return;
    if (!afterDelete && isSearchRadioContextKey(contextKeyRef.current)) {
      const current = currentRef.current;
      const started = playStartedAtRef.current;
      if (current && started?.id === current.id) {
        const elapsed = (performance.now() - started.at) / 1000;
        if (elapsed >= 0 && elapsed < 15) {
          const artist = cleanSeedArtistAndTitle(current).artist;
          if (artist) radioSkippedArtistsRef.current.add(artist);
        }
      }
    }
    // Repeat-one (purple) keeps the same song: next restarts it from the top.
    if (!afterDelete && repeatModeRef.current === "one" && currentRef.current) {
      startPlayback(currentRef.current, queueRef.current);
      return;
    }
    // The queue goes first, in its own order: no shuffle, no suggestions.
    const pending = playQueueRef.current;
    if (hasUpcoming(pending)) {
      playQueueEntry(upcomingIndex(pending));
      return;
    }
    // A restored one-track queue is expanded from the live list first. The
    // fresh queue and order decide the next song, never the stale render.
    if (queueRef.current.length <= 1) {
      const expanded = rehydrateRestoredQueueRef.current();
      if (expanded) {
        const freshQueue = queueRef.current;
        const freshOrder = orderIdsRef.current;
        const current = currentRef.current;
        const currentId = current?.id ?? "";
        if (freshOrder) {
          if (freshOrder.length <= 0 || freshQueue.length <= 0) return;
          stepOrdered(1, finishQueue());
          return;
        }
        const index = freshQueue.findIndex((entry) => entry.id === currentId);
        const next = index >= 0
          ? freshQueue.slice(index + 1).find(canPlayTrack)
          : undefined;
        if (next) {
          finishQueue();
          startPlayback(next, freshQueue);
          return;
        }
        // Wrap to an earlier track only when repeat allows it.
        if (repeatModeRef.current !== "off") {
          const first = freshQueue.find(
            (entry) => entry.id !== currentId && canPlayTrack(entry),
          );
          if (first) {
            finishQueue();
            startPlayback(first, freshQueue);
            return;
          }
        }
      }
    }
    if (!canGoNext) return;
    // A finished queue hands back to the list song it interrupted.
    const from = finishQueue();
    if (orderIdsRef.current) {
      if (orderIdsRef.current.length <= 0 || queueRef.current.length <= 0) return;
      stepOrdered(1, from);
      return;
    }
    const nextInContext = currentIndex >= 0
      ? playableQueue[currentIndex + 1]
      : undefined;
    if (nextInContext) {
      startPlayback(nextInContext, queueRef.current);
      return;
    }
    if (isSearchRadioContextKey(contextKeyRef.current)) {
      // Radio never wraps the current queue: the refill appends a fresh batch,
      // or playback stops when every source is exhausted.
      tryRefill();
      return;
    }
    if (repeatModeRef.current !== "off") {
      if (restartSmartList(from)) return;
      // A one-song list wraps onto itself; `find` alone would come back empty.
      const first = playableQueue.find((t) => t.id !== from?.id) ??
        contextRepeatTarget(playableQueue, from?.id ?? "", standaloneContextRef.current, contextKeyRef.current);
      if (first) startPlayback(first, queueRef.current);
      return;
    }
    // Queue end in smart mode: one trailing suggestion, then a real stop.
    // Falling back to a random library song would break the 2+1 rhythm
    // and seed irrelevant suggestions, so repeat-off ends here.
    if (
      shuffleModeRef.current === "smart" &&
      !standaloneContextRef.current &&
      isListContextKey(contextKeyRef.current)
    ) {
      tryRefill();
      return;
    }
    const next = nextPlayableFallback(playableFallbackQueue, fallbackIndex, from?.id ?? "");
    if (next) {
      contextKeyRef.current = "fallback";
      setContextKey("fallback");
      startPlayback(next, fallbackQueueRef.current);
    }
  }, [
    canGoNext,
    playableQueue,
    currentIndex,
    playableFallbackQueue,
    fallbackIndex,
    startPlayback,
    stepOrdered,
    tryRefill,
    restartSmartList,
    playQueueEntry,
    finishQueue,
  ]);

  const playNext = useCallback(() => advance(), [advance]);

  const playPrev = useCallback(() => {
    // Repeat-one (purple) keeps the same song: previous restarts it too.
    if (repeatModeRef.current === "one" && currentRef.current) {
      startPlayback(currentRef.current, queueRef.current);
      return;
    }
    const el = audioRef.current;
    // More than a few seconds in: rewind to the start first.
    if (el && el.currentTime > 3) {
      seekTo(0);
      return;
    }
    // Inside the queue, previous walks back through it and then to the list song.
    const pending = playQueueRef.current;
    if (pending.active) {
      const stepped = pending.pos > 0 ? playQueueEntry(pending.pos - 1) : backToList();
      if (!stepped) seekTo(0);
      return;
    }
    if (!canGoPrev) {
      seekTo(0);
      return;
    }
    if (orderIdsRef.current) {
      if (orderIdsRef.current.length <= 0 || queueRef.current.length <= 0) {
        seekTo(0);
        return;
      }
      stepOrdered(-1);
      return;
    }
    const prevInContext = currentIndex > 0
      ? playableQueue[currentIndex - 1]
      : undefined;
    if (prevInContext) {
      startPlayback(prevInContext, queueRef.current);
      return;
    }
    if (repeatModeRef.current !== "off") {
      const last = [...playableQueue]
        .reverse()
        .find((t) => t.id !== currentRef.current?.id);
      if (last) startPlayback(last, queueRef.current);
      return;
    }
    const smartActive = shuffleModeRef.current === "smart" &&
      !standaloneContextRef.current &&
      isListContextKey(contextKeyRef.current);
    const prev = smartActive
      ? undefined
      : fallbackIndex > 0
        ? playableFallbackQueue[fallbackIndex - 1]
        : undefined;
    if (prev) startPlayback(prev, fallbackQueueRef.current);
  }, [
    canGoPrev,
    playableQueue,
    currentIndex,
    playableFallbackQueue,
    fallbackIndex,
    startPlayback,
    seekTo,
    stepOrdered,
    playQueueEntry,
    backToList,
  ]);

  const mediaActionsRef = useRef<{
    play: () => void;
    pause: () => void;
    next: () => void;
    previous: () => void;
    seek: (seconds: number) => void;
  }>({
    play: () => {},
    pause: () => {},
    next: () => {},
    previous: () => {},
    seek: () => {},
  });

  useEffect(() => {
    mediaActionsRef.current = {
      play: () => {
        const el = audioRef.current;
        if (pendingPauseRef.current) {
          // Play during the fade-out: keep playing.
          cancelPendingPause(pendingPauseRef);
          rampFadeGain(audioCtxRef.current, fadeGainRef.current, 1, RESUME_FADE_MS);
          return;
        }
        if (el?.paused) toggle();
      },
      pause: () => {
        const el = audioRef.current;
        if (el && !el.paused) pauseWithFade(el, audioCtxRef.current, fadeGainRef.current, pendingPauseRef);
      },
      // Rendered at once, so a second press reads the song this one started.
      // Otherwise two quick media-key presses both moved from the same song
      // and counted as one.
      next: () => flushSync(playNext),
      previous: () => flushSync(playPrev),
      seek: seekTo,
    };
  }, [playNext, playPrev, seekTo, toggle]);

  // Wire physical headphone/keyboard keys to player actions. Handlers stay
  // fresh via ref; no global listener is installed per queue change.
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;
    const setHandler = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler,
    ) => {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // Browsers need not support every Media Session action.
      }
    };

    setHandler("play", () => mediaActionsRef.current.play());
    setHandler("pause", () => mediaActionsRef.current.pause());
    setHandler("stop", () => mediaActionsRef.current.pause());
    setHandler("nexttrack", () => mediaActionsRef.current.next());
    setHandler("previoustrack", () => mediaActionsRef.current.previous());
    setHandler("seekbackward", (details) => {
      const offset = details.seekOffset ?? 10;
      mediaActionsRef.current.seek(currentTimeRef.current - offset);
    });
    setHandler("seekforward", (details) => {
      const offset = details.seekOffset ?? 10;
      mediaActionsRef.current.seek(currentTimeRef.current + offset);
    });
    setHandler("seekto", (details) => {
      if (typeof details.seekTime === "number") mediaActionsRef.current.seek(details.seekTime);
    });

    return () => {
      const actions: MediaSessionAction[] = [
        "play",
        "pause",
        "stop",
        "nexttrack",
        "previoustrack",
        "seekbackward",
        "seekforward",
        "seekto",
      ];
      for (const action of actions) {
        try {
          session.setActionHandler(action, null);
        } catch {
          // An unsupported action was never installed.
        }
      }
      try {
        session.playbackState = "none";
        session.metadata = null;
      } catch {
        // The browser may have released the session before page close.
      }
    };
  }, []);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;
    try {
      session.playbackState = currentTrack
        ? (isPlaying ? "playing" : "paused")
        : "none";
    } catch {
      // Audio still plays fine when playback state reporting is unsupported.
    }
    if (!currentTrack || typeof MediaMetadata === "undefined") {
      try { session.metadata = null; } catch { /* ignore */ }
      return;
    }
    // The cover may be a relative path ("/covers/demo-06.svg"); the OS media
    // notice (Windows SMTC / Android) expects an absolute address, otherwise
    // the session counts as "no playing media" and hardware keys may go to
    // another stream.
    const artwork = (() => {
      if (!currentTrack.cover) return undefined;
      try {
        const src = new URL(currentTrack.cover, window.location.href).href;
        return [{ src, sizes: "512x512" }];
      } catch {
        return [{ src: currentTrack.cover, sizes: "512x512" }];
      }
    })();
    const metadata = {
      title: currentTrack.title,
      artist: currentTrack.artist,
      album: currentTrack.album,
      ...(artwork ? { artwork } : {}),
    };
    try {
      session.metadata = new MediaMetadata(metadata);
    } catch {
      try {
        session.metadata = new MediaMetadata({
          title: currentTrack.title,
          artist: currentTrack.artist,
          album: currentTrack.album,
        });
      } catch {
        // Broken/incompatible artwork must not disable OS media keys.
      }
    }
  }, [currentTrack, isPlaying]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;
    const total = duration > 0 ? duration : (currentTrack?.duration ?? 0);
    try {
      if (!currentTrack || !Number.isFinite(total) || total <= 0) {
        session.setPositionState();
        return;
      }
      session.setPositionState({
        duration: total,
        position: Math.max(0, Math.min(currentTime, total)),
        // Zero is a spec error; a paused session is already reported by
        // playbackState, so the rate stays non-zero.
        playbackRate: remix.speed || 1,
      });
    } catch {
      // Some browsers do not support the full position state.
    }
  }, [currentTime, currentTrack, duration, isPlaying, remix.speed]);

  useEffect(() => {
    const persist = () => {
      const track = currentRef.current;
      if (track) persistPlaybackSession(track, contextKeyRef.current, currentTimeRef.current);
    };
    window.addEventListener("pagehide", persist);
    return () => window.removeEventListener("pagehide", persist);
  }, []);

  /**
   * Cycles gray -> green -> purple -> gray everywhere. Purple outside a
   * playlist plays as green shuffle; the returned notices tell the player bar
   * why no suggestions come (not a playlist, or repeat-one is on).
   */
  const cycleShuffle = useCallback((): SmartNotice[] => {
    const previous = shuffleModeRef.current;
    const next: ShuffleMode = previous === "off"
      ? "on"
      : previous === "on"
        ? "smart"
        : "off";
    shuffleModeRef.current = next;
    setShuffleMode(next);
    saveShuffleMode(next);
    const notices = smartShuffleNotices(
      next,
      contextKeyRef.current,
      standaloneContextRef.current,
      repeatModeRef.current,
    );
    if (isSearchRadioContextKey(contextKeyRef.current)) {
      const cur = listCurrent();
      if (cur) refreshRadioQueue(next, true);
      const modeNotice: SmartNotice[] = next === "smart"
        ? ["smart-on"]
        : previous === "smart"
          ? ["smart-off"]
          : [];
      return [...new Set([...notices, ...modeNotice])];
    }
    const effective = effectiveShuffleForContext(next, contextKeyRef.current, standaloneContextRef.current);
    const previousEffective = effectiveShuffleForContext(previous, contextKeyRef.current, standaloneContextRef.current);
    // Green to purple outside a playlist plays the same: keep the order as it is.
    if (effective === previousEffective) return notices;
    const context = contextTracksRef.current;
    // A queue song is not in the list; the list rebuilds around the song it interrupted.
    const cur = listCurrent();
    if (!cur || context.length === 0) return notices;
    const rawContext = standaloneContextRef.current ? [cur] : context;
    const playbackContext = buildPlaybackContext(
      rawContext,
      cur.id,
      effective,
      repeatModeRef.current,
    );
    const smartContext = effective === "smart" && isListContextKey(contextKeyRef.current)
      ? buildShuffledContext(playbackContext, cur.id, listeningHistoryRef.current)
      : playbackContext;
    const built = buildEffectiveQueue(smartContext, effective);
    let nextEffective = built.queue;
    let nextIds = built.smartIds;
    // When stepping the mode down, a playing suggestion dropped from the queue
    // is kept so the sound never cuts.
    if (!nextEffective.some((t) => t.id === cur.id)) {
      nextEffective = [...nextEffective, cur];
      if (smartIdsRef.current.includes(cur.id)) nextIds = [...nextIds, cur.id];
    }
    queueRef.current = nextEffective;
    setQueue(nextEffective);
    applySmartIds(nextIds);
    if (effective !== "on") {
      // Sequential modes (off and smart) follow the queue in order. Smart
      // relies on queue positions for its 2+1 suggestion rhythm, which any
      // shuffle would destroy.
      applyOrder(null, nextEffective.findIndex((t) => t.id === cur.id));
      return notices;
    }
    const playableIds = nextEffective.filter(canPlayTrack).map((t) => t.id);
    const order = buildShuffleOrder(playableIds, cur.id, listeningHistoryRef.current);
    applyOrder(order, Math.max(0, order.indexOf(cur.id)));
    return notices;
  }, [applyOrder, applySmartIds, buildEffectiveQueue, buildPlaybackContext, listCurrent, refreshRadioQueue]);

  const cycleRepeatMode = useCallback((): SmartNotice[] => {
    const next: RepeatMode = repeatModeRef.current === "off"
      ? "context"
      : repeatModeRef.current === "context"
        ? "one"
        : "off";
    repeatModeRef.current = next;
    setRepeatMode(next);
    saveRepeatMode(next);
    // Repeat-one inside a playlist with purple on: suggestions stop until it is off.
    const notices: SmartNotice[] = next === "one" &&
      effectiveShuffleForContext(shuffleModeRef.current, contextKeyRef.current, standaloneContextRef.current) === "smart"
      ? ["repeat-one"]
      : [];
    if (isSearchRadioContextKey(contextKeyRef.current)) {
      // The queue stays continuous; repeat-one is enforced by the ended
      // handler, while off/context both advance through radio refills.
      return notices;
    }
    const cur = listCurrent();
    if (!standaloneContextRef.current || !cur) return notices;
    if (next !== "off") {
      const currentIndex = queueRef.current.findIndex((track) => track.id === cur.id);
      const queuedSuggestions = new Set(smartIdsRef.current);
      for (const track of queueRef.current.slice(Math.max(0, currentIndex + 1))) {
        if (queuedSuggestions.has(track.id)) suggestedMemoryRef.current.ids.delete(track.id);
      }
    }
    const rawContext = [cur];
    contextTracksRef.current = rawContext;
    const effective = effectiveShuffleForContext(shuffleModeRef.current, contextKeyRef.current, true);
    const playbackContext = buildPlaybackContext(rawContext, cur.id, effective, next);
    const built = buildEffectiveQueue(playbackContext, effective);
    queueRef.current = built.queue;
    setQueue(built.queue);
    applySmartIds(built.smartIds);
    if (effective !== "on") {
      applyOrder(null, built.queue.findIndex((track) => track.id === cur.id));
      return notices;
    }
    const playableIds = built.queue.filter(canPlayTrack).map((track) => track.id);
    const order = buildShuffleOrder(playableIds, cur.id, listeningHistoryRef.current);
    applyOrder(order, Math.max(0, order.indexOf(cur.id)));
    return notices;
  }, [applyOrder, applySmartIds, buildEffectiveQueue, buildPlaybackContext, setRepeatMode, listCurrent]);

  /**
   * "Add to queue": the song waits behind anything queued before it and
   * plays before the list goes on. With nothing loaded yet the caller starts
   * the song itself ("idle").
   */
  const addToQueue = useCallback((track: Track): QueueResult => {
    if (!canPlayTrack(track)) return "unplayable";
    const cur = currentRef.current;
    if (!cur) return "idle";
    if (cur.id === track.id) return "current";
    queueKeyRef.current += 1;
    applyPlayQueue(enqueue(playQueueRef.current, track, queueKeyRef.current, (queued) => queued.id));
    return "queued";
  }, [applyPlayQueue]);

  const dismissError = useCallback(() => setPlayerError(null), []);

  const setRemix = useCallback((next: RemixSettings) => {
    const sanitized = sanitizeRemix(next);
    remixRef.current = sanitized;
    setRemixState(sanitized);
    if (!currentRef.current || !readTrackRemixForTrack(currentRef.current)) {
      generalRemixRef.current = sanitized;
      writeStoredRemix(sanitized);
    }
    const el = audioRef.current;
    if (el) applySpeedToElement(el, sanitized.speed, isVideoTrack(currentRef.current));
    // Turning an effect on is the moment the graph has to exist.
    if (needsAudioGraph(sanitized, eqRef.current, levelerRef.current)) ensureAudioGraph();
    const chain = chainRef.current;
    if (chain) {
      try {
        chain.apply(sanitized);
      } catch {
        // ignore
      }
    }
  }, [ensureAudioGraph]);

  /**
   * A general remix preset another device handed over. It becomes this
   * device's preset; the song playing now changes with it only when it has no
   * remix of its own, exactly as a preset picked here would.
   */
  const adoptGeneralRemix = useCallback((next: RemixSettings) => {
    const sanitized = sanitizeRemix(next);
    const current = currentRef.current;
    if (current && readTrackRemixForTrack(current)) {
      generalRemixRef.current = sanitized;
      writeStoredRemix(sanitized);
      return;
    }
    entryRemixRef.current = sanitized;
    setRemix(current ? capSongPlaybackSpeed(sanitized, current) : sanitized);
  }, [setRemix]);

  const setEq = useCallback((next: EqSettings) => {
    const sanitized = sanitizeEq(next);
    eqRef.current = sanitized;
    setEqState(sanitized);
    writeStoredEq(sanitized);
    if (needsAudioGraph(remixRef.current, sanitized, levelerRef.current)) ensureAudioGraph();
    const chain = chainRef.current;
    if (chain) {
      try {
        chain.applyEq(sanitized);
      } catch {
        // ignore
      }
    }
  }, [ensureAudioGraph]);

  const setLeveler = useCallback((on: boolean) => {
    levelerRef.current = on;
    setLevelerState(on);
    setLevelerFailed(false);
    writeStoredLeveler(on);
    // ensureAudioGraph builds the graph if needed and hands it the flag.
    if (on) ensureAudioGraph();
    else chainRef.current?.setLeveler(false).catch(failLeveler);
  }, [ensureAudioGraph, failLeveler]);

  const saveTrackRemix = useCallback((): boolean => {
    const track = currentRef.current;
    if (!track || !writeTrackRemixForTrack(track, remixRef.current)) return false;
    // Saving a song override must not turn its edits into the general preset.
    generalRemixRef.current = entryRemixRef.current;
    writeStoredRemix(generalRemixRef.current);
    window.dispatchEvent(new CustomEvent("turkify-track-remix-saved"));
    return true;
  }, []);

  /** A removed local file must not stick in queue/current and replay. */
  const removeTrack = useCallback((trackId: string) => {
    // Deleting the song playing moves on as if it had ended: the queue's next
    // song, else the list's. Only when nothing follows does the player stop.
    if (currentRef.current?.id === trackId) advance(true);
    // A queue handing back to the deleted song hands back to the one before
    // it instead, so the list still goes on with the song after it.
    const pending = playQueueRef.current;
    if (pending.resume?.id === trackId) {
      const order = orderIdsRef.current;
      const list = queueRef.current;
      const at = order ? order.indexOf(trackId) : list.findIndex((track) => track.id === trackId);
      const beforeId = at > 0 ? (order ? order[at - 1] : list[at - 1]?.id) : undefined;
      applyPlayQueue({ ...pending, resume: list.find((track) => track.id === beforeId) ?? null });
    }
    // Only the playing song's own load is cut short. Bumping this for any
    // removed row made a stream that was still resolving ignore its own
    // answer: it never played and the spinner never stopped.
    if (currentRef.current?.id === trackId) requestRef.current += 1;
    applyPlayQueue(removeQueueTrackPreservingResume(playQueueRef.current, trackId));
    const nextQueue = queueRef.current.filter((t) => t.id !== trackId);
    queueRef.current = nextQueue;
    setQueue(nextQueue);
    contextTracksRef.current = contextTracksRef.current.filter((t) => t.id !== trackId);
    applySmartIds(smartIdsRef.current.filter((id) => id !== trackId));
    if (orderIdsRef.current) {
      const order = orderIdsRef.current;
      const removedAt = order.indexOf(trackId);
      const nextOrder = order.filter((id) => id !== trackId);
      if (nextOrder.length <= 0) {
        applyOrder(null, 0);
      } else {
        // Positions after the deleted song move up by one.
        const playingAt = nextOrder.indexOf(currentRef.current?.id ?? "");
        const shifted = removedAt >= 0 && removedAt < orderPosRef.current
          ? orderPosRef.current - 1
          : orderPosRef.current;
        applyOrder(nextOrder, playingAt >= 0 ? playingAt : Math.min(Math.max(0, shifted), Math.max(0, nextOrder.length - 1)));
      }
    }
    const nextFallback = fallbackQueueRef.current.filter((t) => t.id !== trackId);
    fallbackQueueRef.current = nextFallback;
    setFallbackQueue(nextFallback);
    if (currentRef.current?.id === trackId) {
      // Clear the reference first to suppress the error: the empty-source
      // load() error must not land on the old track.
      currentRef.current = null;
      currentTimeRef.current = 0;
      pendingSeekRef.current = null;
      loadedTrackIdRef.current = null;
      clearPlaybackSession();
      // A stream still resolving for it is dropped too, server side included.
      resolveAbortRef.current?.abort();
      resolveAbortRef.current = null;
      isResolvingRef.current = false;
      setIsResolving(false);
      const el = audioRef.current;
      if (el) {
        try {
          el.pause();
        } catch {
          // ignore
        }
        try {
          el.currentTime = 0;
        } catch {
          // ignore
        }
        el.removeAttribute("src");
        el.load();
      }
      setCurrentTrack(null);
      setIsPlaying(false);
      setCurrentTime(0);
      setDuration(0);
      setPlayerError(null);
    }
  }, [applyOrder, applySmartIds, applyPlayQueue, advance]);

  const removeTrackFromContext = useCallback(
    (trackId: string, contextKey: string) => {
      if (contextKeyRef.current !== contextKey) return;
      applyPlayQueue(removeQueueTrackPreservingResume(playQueueRef.current, trackId));
      const nextQueue = queueRef.current.filter((t) => t.id !== trackId);
      queueRef.current = nextQueue;
      setQueue(nextQueue);
      contextTracksRef.current = contextTracksRef.current.filter((t) => t.id !== trackId);
      applySmartIds(smartIdsRef.current.filter((id) => id !== trackId));
      if (orderIdsRef.current) {
        const order = orderIdsRef.current;
        const removedAt = order.indexOf(trackId);
        const nextOrder = order.filter((id) => id !== trackId);
        if (nextOrder.length <= 0) {
          applyOrder(null, 0);
        } else {
          // Positions after the deleted song move up by one, so the playing
          // song's own index has to follow rather than just be clamped.
          const playingAt = nextOrder.indexOf(currentRef.current?.id ?? "");
          const shifted = removedAt >= 0 && removedAt < orderPosRef.current
            ? orderPosRef.current - 1
            : orderPosRef.current;
          applyOrder(nextOrder, playingAt >= 0 ? playingAt : Math.min(Math.max(0, shifted), Math.max(0, nextOrder.length - 1)));
        }
      }
    },
    [applyOrder, applySmartIds, applyPlayQueue],
  );

  const flushListeningMetrics = useCallback(() => flushWrappedSeconds(true), [flushWrappedSeconds]);

  // Desktop only: a removed headphone jack, Bluetooth speaker or USB DAC must
  // not leak the rest of the song to the laptop speakers. The packaged shell
  // forwards the OS notification; devicechange covers WebViews that expose
  // real device ids.
  useEffect(() => {
    if (typeof window === "undefined" || typeof navigator === "undefined") return;
    const tauri = (window as unknown as {
      __TAURI__?: {
        event?: { listen?: (event: string, handler: () => void) => Promise<() => void> };
      };
    }).__TAURI__;
    const tauriListen = tauri?.event?.listen
      ? (event: string, handler: () => void) => tauri.event!.listen!(event, handler)
      : undefined;
    return attachAudioOutputGuard({
      mediaDevices: navigator.mediaDevices,
      events: window,
      tauriListen,
      pollMs: 4_000,
      onOutputLost: () => {
        const el = audioRef.current;
        if (!el || el.paused) return;
        cancelPendingPause(pendingPauseRef);
        window.clearTimeout(graphSuspendTimerRef.current);
        const ctx = audioCtxRef.current;
        const gain = fadeGainRef.current;
        if (ctx && gain) {
          try {
            gain.gain.cancelScheduledValues(ctx.currentTime);
            gain.gain.setValueAtTime(0, ctx.currentTime);
          } catch {
            // A closed context needs no silence ramp.
          }
        }
        pauseIfPlaying(el);
        setIsPlaying(false);
      },
    });
  }, []);

  const isSmartSuggestion = useMemo(() => {
    if (!currentTrack || !smartIds.includes(currentTrack.id)) return false;
    const aliases = new Set(
      [currentTrack.id, currentTrack.externalId].filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      ),
    );
    const owned = (options.pool ?? []).some(
      (track) => aliases.has(track.id) || (track.externalId !== undefined && aliases.has(track.externalId)),
    );
    return !owned;
  }, [currentTrack, smartIds, options.pool]);

  return {
    listeningHistory,
    flushListeningMetrics,
    mergeListeningHistory,
    queue,
    currentTrack,
    currentTrackId: currentTrack?.id ?? null,
    isPlaying,
    currentTime,
    duration,
    volume,
    muted,
    playerError,
    isResolving,
    repeatMode,
    shuffleMode,
    smartIds,
    similarError,
    radioNotice,
    isSmartSuggestion,
    contextKey,
    remix,
    setRemix,
    adoptGeneralRemix,
    eq,
    setEq,
    settingsHydrated,
    leveler,
    setLeveler,
    levelerFailed,
    saveTrackRemix,
    canGoNext,
    canGoPrev,
    playTracks,
    toggle,
    seekTo,
    scheduleDelayedToggle,
    cancelDelayedToggle,
    setVolume,
    toggleMute,
    playNext,
    playPrev,
    cycleRepeatMode,
    cycleShuffle,
    dismissError,
    removeTrack,
    removeTrackFromContext,
    addToQueue,
    playQueue,
  };
}
