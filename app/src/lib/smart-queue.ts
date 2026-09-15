import type { Track } from "./types";
import type { ListeningHistory } from "./listening-history";

/** The shuffle button cycles three states: off, in-list, smart. */
export type ShuffleMode = "off" | "on" | "smart";

export const SHUFFLE_KEY = "turkify:shuffle-mode:v1";

/** Two list songs play, then one suggestion. */
export const SMART_EVERY = 2;
/**
 * Similar tracks fetched per playing song (the server caps at 12). Suggestions
 * keep coming 2+1 until the playlist ends; each song change feeds the next slot.
 */
export const SMART_MAX = 12;
/** Played in the last 24h stays out of the suggestion pool. */
export const SMART_RECENT_MS = 24 * 60 * 60 * 1000;

export function loadShuffleMode(): ShuffleMode {
  try {
    const value = localStorage.getItem(SHUFFLE_KEY);
    if (value === "on" || value === "smart" || value === "off") return value;
    return "off";
  } catch { return "off"; }
}

export function saveShuffleMode(mode: ShuffleMode): void {
  try { localStorage.setItem(SHUFFLE_KEY, mode); } catch { /* Keep session mode if storage is unavailable. */ }
}

/**
 * Smart shuffle works only inside a playlist. All songs, Liked songs, local
 * files, featured, Search and streams (search:, stream:, fallback, default,
 * ...) never receive suggestions.
 */
export function isListContextKey(contextKey: string): boolean {
  return contextKey.startsWith("playlist:");
}

/** Short notices the player bar shows above the shuffle/repeat buttons. */
export type SmartNotice = "list-only" | "repeat-one";

/**
 * Why a selected purple shuffle brings no suggestions right now. Purple may
 * stay selected anywhere; outside a playlist it plays as plain shuffle, and
 * repeat-one keeps replaying the same song. Both notices can apply at once.
 */
export function smartShuffleNotices(
  mode: ShuffleMode,
  contextKey: string,
  standalone: boolean,
  repeat: string,
): SmartNotice[] {
  if (mode !== "smart") return [];
  const notices: SmartNotice[] = [];
  if (standalone || !isListContextKey(contextKey)) notices.push("list-only");
  if (repeat === "one") notices.push("repeat-one");
  return notices;
}

/**
 * Effective shuffle mode for the context: a purple selection outside a
 * playlist plays as plain green shuffle, without suggestions. The selection
 * itself is kept, so starting a playlist turns suggestions back on.
 */
export function effectiveShuffleForContext(
  mode: ShuffleMode,
  contextKey: string,
  standalone: boolean,
): ShuffleMode {
  if (mode === "smart" && (standalone || !isListContextKey(contextKey))) return "on";
  return mode;
}

/** Normalized identity for title/artist comparison across id spaces. */
export function songIdentity(title: string, artist: string): string {
  const clean = (value: string): string => value.toLowerCase().replace(/\s+/g, " ").trim();
  return `${clean(title)}\n${clean(artist)}`;
}

/**
 * Drops similar tracks the user already has: a suggestion must be a song
 * outside the library, even when its catalog id differs from the local one.
 */
export function excludeLibrarySongs(similar: Track[], library: Track[]): Track[] {
  const owned = new Set(library.map((track) => songIdentity(track.title, track.artist)));
  return similar.filter((track) => !owned.has(songIdentity(track.title, track.artist)));
}

/**
 * First rhythm slot at or after `from`: an index whose two predecessors are
 * normal tracks and which holds no suggestion yet. Returns -1 when even the
 * tail cannot take a suggestion without breaking the 2+1 rhythm.
 */
export function findRhythmSlot(queue: Track[], smartIds: Set<string>, from: number): number {
  for (let j = Math.max(from, 2); j <= queue.length; j += 1) {
    const prev = queue[j - 1];
    const prev2 = queue[j - 2];
    if (!prev || !prev2 || smartIds.has(prev.id) || smartIds.has(prev2.id)) continue;
    const at = queue[j];
    if (at && smartIds.has(at.id)) continue;
    return j;
  }
  return -1;
}

/** A refill may extend the tail only when it completes the same 2+1 rhythm. */
export function canAppendSmartSuggestion(queue: Track[], smartIds: Set<string>): boolean {
  return findRhythmSlot(queue, smartIds, queue.length) === queue.length;
}

/**
 * First picks from server-side similar tracks (Spotify genre/artist based).
 * Already queued ids and duplicates inside the similar list are skipped, so
 * late arrivals can merge into a playing queue without repeats.
 */
export function takeFreshSimilar(
  similar: Track[],
  excludeIds: Set<string>,
  count: number,
): Track[] {
  if (count <= 0) return [];
  const picked: Track[] = [];
  const seen = new Set<string>();
  for (const track of similar) {
    if (picked.length >= count) break;
    if (excludeIds.has(track.id) || seen.has(track.id)) continue;
    seen.add(track.id);
    picked.push(track);
  }
  return picked;
}

/**
 * Blends suggestions into the context: two list songs, then one suggestion.
 * The returned smartIds mark which tracks are suggestions. Overflow
 * suggestions are dropped, never appended: trailing suggestions would play
 * back-to-back and break the 2+1 rhythm.
 */
export function interleaveSuggestions(
  context: Track[],
  suggestions: Track[],
): { queue: Track[]; smartIds: string[] } {
  const queue: Track[] = [];
  const smartIds: string[] = [];
  let used = 0;
  context.forEach((track, index) => {
    queue.push(track);
    if (
      used < suggestions.length &&
      suggestions.length > 0 &&
      (index + 1) % SMART_EVERY === 0
    ) {
      const suggestion = suggestions[used]!;
      used += 1;
      queue.push(suggestion);
      smartIds.push(suggestion.id);
    }
  });
  return { queue, smartIds };
}

/**
 * A song started outside a list stays first, then continues through the
 * library without replaying duplicate ids from the fallback pool.
 */
export function buildStandaloneContext(current: Track, pool: Track[]): Track[] {
  const seen = new Set([current.id]);
  const context = [current];
  for (const track of pool) {
    if (seen.has(track.id)) continue;
    seen.add(track.id);
    context.push(track);
  }
  return context;
}

/** A one-song standalone context loops that song; list contexts wrap normally. */
export function contextRepeatTarget(
  queue: Track[],
  currentId: string,
  standalone: boolean,
): Track | undefined {
  if (standalone) return queue.find((track) => track.id === currentId);
  return queue.find((track) => track.id !== currentId);
}

function shuffleInPlace(ids: string[], rand: () => number): void {
  for (let i = ids.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
  }
}

/**
 * Green shuffle order: the starting track is fixed, the rest shuffles via
 * Fisher-Yates. Local take on Spotify's "fewer repeats" idea: a few random
 * orders are generated, ones fronting recently played tracks are dropped,
 * the freshest order wins.
 */
export function buildShuffleOrder(
  ids: string[],
  startId: string,
  history: ListeningHistory,
  samples = 4,
  rand: () => number = Math.random,
  now: number = Date.now(),
): string[] {
  const rest = ids.filter((id) => id !== startId);
  if (rest.length <= 1) return [startId, ...rest];
  const recentPenalty = (order: string[]): number => {
    let penalty = 0;
    order.forEach((id, index) => {
      const record = history[id];
      if (!record) return;
      if (now - record.lastPlayed < 2 * SMART_RECENT_MS) {
        penalty += order.length - index;
      }
    });
    return penalty;
  };
  let best: string[] | null = null;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let s = 0; s < samples; s += 1) {
    const candidate = [...rest];
    shuffleInPlace(candidate, rand);
    const penalty = recentPenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      best = candidate;
    }
  }
  return [startId, ...(best ?? rest)];
}
