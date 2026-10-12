import type { Playlist, RepeatMode, Track } from "./types";
import { PLAYLIST_HISTORY_PREFIX, type ListeningHistory } from "./listening-history";

/** The shuffle button cycles three states: off, in-list, smart. */
export type ShuffleMode = "off" | "on" | "smart";

export const SHUFFLE_KEY = "turkify:shuffle-mode:v1";
export const REPEAT_KEY = "turkify:repeat-mode:v1";

/** Two list songs play, then one suggestion. */
export const SMART_EVERY = 2;
/** Max suggestions in one context. */
export const SMART_MAX = 6;
/** Follow-up suggestions added in one go when the list ends. */
export const SMART_REFILL = 1;
/** Played in the last 24h stays out of the suggestion pool. */
export const SMART_RECENT_MS = 24 * 60 * 60 * 1000;

const TITLE_STOPWORDS = new Set([
  "ve", "bir", "ile", "the", "de", "da", "mi", "mu", "feat", "ft", "vs",
]);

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

export function loadRepeatMode(): RepeatMode {
  try {
    const value = localStorage.getItem(REPEAT_KEY);
    if (value === "context" || value === "one" || value === "off") return value;
    return "off";
  } catch { return "off"; }
}

export function saveRepeatMode(mode: RepeatMode): void {
  try { localStorage.setItem(REPEAT_KEY, mode); } catch { /* Keep session mode if storage is unavailable. */ }
}
/**
 * Smart shuffle is a list-only feature. Real lists are playlists and the
 * browsable library sets (all / liked / home:liked / local / featured).
 * Anything else (search:, stream:, fallback, default, ...) plays standalone
 * and must never receive suggestions.
 */
const LIST_CONTEXT_KEYS = new Set(["featured", "all", "home:liked", "liked", "local"]);

export function isListContextKey(contextKey: string): boolean {
  if (contextKey.startsWith("playlist:")) return true;
  return LIST_CONTEXT_KEYS.has(contextKey);
}

/**
 * Queue a restored session continues with. A session stored only the playing
 * track, so inside a list the queue came back one track long: the track ended,
 * the queue was empty, and playback dropped out of the list into the library
 * fallback. Rebuilding the list's own tracks in order keeps the restored
 * session inside the list. Anywhere else the single track, as before.
 */
export function restoreQueueForContext(
  track: Track,
  storedContextKey: string,
  pool: Track[],
  playlists: Playlist[],
): Track[] {
  if (!storedContextKey.startsWith(PLAYLIST_HISTORY_PREFIX)) return [track];
  const playlistId = storedContextKey.slice(PLAYLIST_HISTORY_PREFIX.length);
  const playlist = playlists.find((entry) => entry.id === playlistId);
  if (!playlist) return [track];
  const byId = new Map(pool.map((entry) => [entry.id, entry]));
  // The restored track wins over the pool copy: it carries the resolved
  // source the session was actually playing.
  const tracks = playlist.trackIds
    .map((id) => (id === track.id ? track : byId.get(id)))
    .filter((entry): entry is Track => entry !== undefined);
  return tracks.some((entry) => entry.id === track.id) ? tracks : [track];
}

/**
 * Coerces the requested shuffle mode for the context: smart outside a list
 * becomes plain green shuffle, so Search keeps shuffling through all songs
 * without suggestions.
 */
export function effectiveShuffleForContext(
  mode: ShuffleMode,
  contextKey: string,
  standalone: boolean,
): ShuffleMode {
  if (mode === "smart" && (standalone || !isListContextKey(contextKey))) return "on";
  return mode;
}

/** Small token set for title similarity; under-3-letter tokens and fillers dropped. */
export function titleTokens(title: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of title.toLocaleLowerCase("tr-TR").split(/[^a-zçğıöşü0-9]+/)) {
    if (raw.length < 3 || TITLE_STOPWORDS.has(raw)) continue;
    tokens.add(raw);
  }
  return tokens;
}

export interface SimilarityContext {
  likedIds: string[];
  playlists: Playlist[];
  history: ListeningHistory;
  now?: number;
}

/**
 * How connected a candidate is to the songs in the seed list. Bigger score
 * means more connected: same artist weighs heaviest, sharing a list and
 * title overlap follow, likes and listen history add a light bonus.
 */
export function scoreCandidate(
  candidate: Track,
  seeds: Track[],
  ctx: SimilarityContext,
): number {
  const candidateArtist = candidate.title ? candidate.artist.trim().toLocaleLowerCase("tr-TR") : "";
  const candidateTokens = titleTokens(candidate.title);
  let score = 0;
  let playlistBonus = 0;
  let tokenBonus = 0;
  for (const seed of seeds) {
    if (
      candidateArtist &&
      seed.artist.trim().toLocaleLowerCase("tr-TR") === candidateArtist
    ) {
      score += 4;
    }
    const seedTokens = titleTokens(seed.title);
    for (const token of candidateTokens) {
      if (seedTokens.has(token)) tokenBonus += 1;
    }
  }
  for (const playlist of ctx.playlists) {
    const ids = new Set([
      ...playlist.trackIds,
      ...(playlist.importedTracks ?? []).map((track) => track.id),
    ]);
    if (!ids.has(candidate.id)) continue;
    if (seeds.some((seed) => ids.has(seed.id))) playlistBonus += 2;
  }
  score += Math.min(playlistBonus, 4) + Math.min(tokenBonus, 3);
  if (ctx.likedIds.includes(candidate.id)) score += 1;
  const record = ctx.history[candidate.id];
  if (record) score += Math.min(record.count, 2);
  return score;
}

/**
 * Picks the pool candidates most connected to the seeds. Seeds and anything
 * played in the last 24h are excluded (the recency filter relaxes when the
 * pool is too narrow). For variety the pick is random inside the top score
 * group.
 */
export function pickSuggestions(
  pool: Track[],
  seeds: Track[],
  count: number,
  ctx: SimilarityContext,
  rand: () => number = Math.random,
): Track[] {
  if (count <= 0) return [];
  const now = ctx.now ?? Date.now();
  const seedIds = new Set(seeds.map((track) => track.id));
  const fresh = pool.filter((track) => {
    if (seedIds.has(track.id)) return false;
    const record = ctx.history[track.id];
    if (record && now - record.lastPlayed < SMART_RECENT_MS) return false;
    return true;
  });
  const relaxed = fresh.length >= count
    ? fresh
    : pool.filter((track) => !seedIds.has(track.id));
  const ranked = relaxed
    .map((track) => ({ track, score: scoreCandidate(track, seeds, ctx) }))
    .sort((a, b) => b.score - a.score);
  const head = ranked.slice(0, Math.max(count * 2, 5));
  const picked: Track[] = [];
  const candidates = [...head];
  while (picked.length < count && candidates.length > 0) {
    const index = Math.floor(rand() * candidates.length);
    const next = candidates.splice(index, 1)[0];
    if (next) picked.push(next.track);
  }
  return picked;
}

/**
 * Blends suggestions into the context: one suggestion slips in every
 * SMART_EVERY songs. The returned smartIds mark which tracks are suggestions.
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

/** First slot at or after `from` that preserves the two-normal, one-suggestion rhythm. */
export function findRhythmSlot(queue: Track[], smartIds: Set<string>, from: number): number {
  for (let index = Math.max(from, 2); index <= queue.length; index += 1) {
    const previous = queue[index - 1];
    const secondPrevious = queue[index - 2];
    if (!previous || !secondPrevious || smartIds.has(previous.id) || smartIds.has(secondPrevious.id)) continue;
    const at = queue[index];
    if (at && smartIds.has(at.id)) continue;
    return index;
  }
  return -1;
}

/** A refill may extend the tail only when it completes the same 2+1 rhythm. */
export function canAppendSmartSuggestion(queue: Track[], smartIds: Set<string>): boolean {
  return findRhythmSlot(queue, smartIds, queue.length) === queue.length;
}

/** Keeps a song started outside a list first, followed by each fallback track once. */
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

/** A standalone context repeats its current song; list contexts wrap normally. */
export function contextRepeatTarget(
  queue: Track[],
  currentId: string,
  standalone: boolean,
): Track | undefined {
  if (standalone) return queue.find((track) => track.id === currentId);
  // A one-song list wraps onto itself: repeat-all keeps playing it.
  return queue.find((track) => track.id !== currentId) ??
    queue.find((track) => track.id === currentId);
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

/** Shuffles a playlist context while keeping the selected track first. */
export function buildShuffledContext(
  context: Track[],
  startId: string,
  history: ListeningHistory,
  samples = 4,
  rand: () => number = Math.random,
  now: number = Date.now(),
): Track[] {
  const byId = new Map(context.map((track) => [track.id, track]));
  const order = buildShuffleOrder(context.map((track) => track.id), startId, history, samples, rand, now);
  return order.map((id) => byId.get(id)).filter((track): track is Track => track !== undefined);
}
