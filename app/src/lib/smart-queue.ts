import type { Playlist, RepeatMode, Track } from "./types";
import { PLAYLIST_HISTORY_PREFIX, type ListeningHistory } from "./listening-history";
import { ensureWellFormed } from "./spotify-similar";

/** The shuffle button cycles three states: off, in-list, smart. */
export type ShuffleMode = "off" | "on" | "smart";

export const SHUFFLE_KEY = "turkify:shuffle-mode:v1";
export const REPEAT_KEY = "turkify:repeat-mode:v1";

/** Two list songs play, then one suggestion. */
export const SMART_EVERY = 2;
/** Max suggestions in one context (iOS keeps its own smaller cap). */
export const SMART_MAX = 6;
/** Follow-up suggestions added in one go when the list ends. */
export const SMART_REFILL = 1;
/** Candidates kept for one playlist: the playing song's first, earlier ones as a reserve. */
export const SMART_POOL_CAP = 90;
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
 *
 * iOS keeps the library sets as lists, unlike the desktop copies which open
 * smart shuffle only inside a playlist; the iOS unit test locks this in.
 */
const LIST_CONTEXT_KEYS = new Set(["featured", "all", "home:liked", "liked", "local"]);

export function isListContextKey(contextKey: string): boolean {
  if (contextKey.startsWith(PLAYLIST_HISTORY_PREFIX)) return true;
  return LIST_CONTEXT_KEYS.has(contextKey);
}

/**
 * Contexts that can grow from a persisted current track back into a list.
 * Search, streams and `local:<file>` are intentionally standalone.
 */
export function isExpandableContextKey(contextKey: string): boolean {
  return contextKey === "liked"
    || contextKey === "home:liked"
    || contextKey === "all"
    || contextKey === "local"
    || contextKey.startsWith(PLAYLIST_HISTORY_PREFIX);
}

export interface RestoreQueueOptions {
  likedIds?: string[];
  /** `disk-<file>` -> `download-<id>` renames. */
  idMapping?: Record<string, string>;
  /** App-side resolver that reuses the live playlist/liked/all/local builder. */
  resolveContextTracks?: (contextKey: string) => Track[];
}

function uniqueTracks(tracks: Track[]): Track[] {
  const seen = new Set<string>();
  return tracks.filter((track) => {
    if (seen.has(track.id)) return false;
    seen.add(track.id);
    return true;
  });
}

function idsForRestore(id: string, idMapping?: Record<string, string>): string[] {
  const ids = new Set<string>([id]);
  const mapped = idMapping?.[id];
  if (mapped) ids.add(mapped);
  for (const [from, to] of Object.entries(idMapping ?? {})) {
    if (to === id) ids.add(from);
  }
  return [...ids];
}

interface RestoreIdentity {
  id: string;
  source: Track["source"];
  externalId?: string;
  fileName?: string;
}

function identityOf(track: Track): RestoreIdentity {
  return {
    id: track.id,
    source: track.source,
    externalId: track.source === "local" ? track.externalId : undefined,
    fileName: track.source === "local" ? track.fileName : undefined,
  };
}

function findRestoredTrackByIds(
  ids: string[],
  pool: Track[],
): Track | undefined {
  const byId = new Map(pool.map((entry) => [entry.id, entry]));
  const byExternal = new Map<string, Track>();
  for (const entry of pool) {
    const external = entry.source === "local" ? entry.externalId : undefined;
    if (external) byExternal.set(external, entry);
  }
  for (const id of ids) {
    const hit = byId.get(id) ?? byExternal.get(id);
    if (hit) return hit;
  }
  return undefined;
}

function resolveStoredId(
  id: string,
  track: Track,
  pool: Track[],
  idMapping?: Record<string, string>,
): Track | undefined {
  const identity = identityOf(track);
  if (idsForRestore(identity.id, idMapping).includes(id)) return track;
  if (
    identity.externalId
    && idsForRestore(identity.externalId, idMapping).includes(id)
  ) {
    return track;
  }
  // A different id resolves only through its own mapping: the restored
  // track's external/file identity must not leak into another song's lookup.
  return findRestoredTrackByIds(idsForRestore(id, idMapping), pool);
}

function alignRestoredQueue(
  context: Track[],
  track: Track,
  options: RestoreQueueOptions,
  prependWhenMissing: boolean,
): Track[] {
  const identity = identityOf(track);
  const cleaned = uniqueTracks(context);
  if (cleaned.length === 0) return [track];
  const byFile = identity.source === "local" && identity.fileName
    ? cleaned.findIndex((entry) => entry.source === "local" && entry.fileName === identity.fileName)
    : -1;
  const trackIds = idsForRestore(identity.id, options.idMapping);
  const externalIds = identity.externalId
    ? idsForRestore(identity.externalId, options.idMapping)
    : [];
  const index = cleaned.findIndex((entry) => {
    const entryExternal = entry.source === "local" ? entry.externalId : undefined;
    return trackIds.includes(entry.id)
      || (entryExternal !== undefined && trackIds.includes(entryExternal))
      || externalIds.includes(entry.id)
      || (entryExternal !== undefined && externalIds.includes(entryExternal));
  });
  const slot = index >= 0 ? index : byFile;
  if (slot >= 0) {
    const next = [...cleaned];
    next[slot] = track;
    return uniqueTracks(next);
  }
  return prependWhenMissing ? uniqueTracks([track, ...cleaned]) : [track];
}

/**
 * Queue a restored session continues with. A session stores only the playing
 * track, so the list is rebuilt from the live resolver first and from the
 * playlist/liked/all/local records second. Catalog ids (`spotify-*`,
 * `youtube-*`), legacy `disk-*` ids and imported playlist rows all resolve to
 * the restored playable track, so the first track ending advances to the next
 * list song instead of looping it.
 */
export function restoreQueueForContext(
  track: Track,
  storedContextKey: string,
  pool: Track[],
  playlists: Playlist[],
  options: RestoreQueueOptions = {},
): Track[] {
  const resolved = options.resolveContextTracks?.(storedContextKey) ?? [];
  if (resolved.length > 0) {
    // A playlist resolver is authoritative: a track that is no longer in the
    // list must not drag the current list back into the restored queue.
    return alignRestoredQueue(resolved, track, options, !isListContextKey(storedContextKey));
  }

  if (storedContextKey === "all") {
    return alignRestoredQueue(pool, track, options, true);
  }
  if (storedContextKey === "local") {
    return alignRestoredQueue(pool.filter((entry) => entry.source === "local"), track, options, true);
  }
  if (storedContextKey === "liked" || storedContextKey === "home:liked") {
    const liked = (options.likedIds ?? [])
      .map((id) => resolveStoredId(id, track, pool, options.idMapping))
      .filter((entry): entry is Track => entry !== undefined);
    return alignRestoredQueue(liked, track, options, true);
  }
  if (!isListContextKey(storedContextKey)) return [track];

  const playlistId = storedContextKey.slice(PLAYLIST_HISTORY_PREFIX.length);
  const playlist = playlists.find((entry) => entry.id === playlistId);
  if (!playlist) return [track];

  const tracks: Track[] = [];
  for (const id of playlist.trackIds) {
    const hit = resolveStoredId(id, track, pool, options.idMapping);
    if (hit) tracks.push(hit);
  }
  for (const imported of playlist.importedTracks ?? []) {
    const candidates = [
      imported.localTrackId,
      imported.id,
      imported.spotifyId,
      imported.youtubeId,
    ].filter((value): value is string => typeof value === "string" && value.length > 0);
    for (const id of candidates) {
      const hit = resolveStoredId(id, track, pool, options.idMapping);
      if (hit) {
        tracks.push(hit);
        break;
      }
    }
  }
  return alignRestoredQueue(tracks, track, options, false);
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
 * Version decorations that do not make a different song. They only count at
 * the end of a title ("X Slowed Reverb", "X Sped Up"): inside a title they
 * are ordinary words, so "Video Games" stays apart from "Games".
 *
 * Scanned word by word from the end rather than a `(?:\s+X)+$` regex: the
 * nested quantifier backtracked quadratically on long titles (ReDoS).
 */
const TRAILING_VERSION_WORDS = new Set([
  "slowed", "reverb", "nightcore", "daycore", "remix", "remixed", "remaster", "remastered",
  "live", "acoustic", "edit", "version", "instrumental", "karaoke", "cover", "8d", "boost",
  "boosted", "lofi", "extended", "radio", "mix", "original", "demo", "official", "audio",
  "video", "lyric", "lyrics", "visualizer", "tiktok", "super", "ultra", "phonk", "and",
]);
/** Two-word decorations ("Sped Up", "Bass Boost", "Music Video"). */
const TRAILING_VERSION_PHRASES = new Set([
  "sped up", "speed up", "8d audio", "bass boost", "bass boosted", "lo fi", "music video", "lyric video",
]);

/** Drops trailing version words in one backward pass (no backtracking). */
function stripTrailingVersion(value: string): string {
  const words = value.split(" ").filter((word) => word.length > 0);
  let end = words.length;
  while (end > 0) {
    const phrase = end >= 2 ? `${words[end - 2]} ${words[end - 1]}` : "";
    if (phrase && TRAILING_VERSION_PHRASES.has(phrase)) {
      end -= 2;
      continue;
    }
    if (TRAILING_VERSION_WORDS.has(words[end - 1]!)) {
      end -= 1;
      continue;
    }
    break;
  }
  return words.slice(0, end).join(" ");
}
/** "X feat. Y" / "X ft Y" outside brackets: the guest list is not the title. */
const FEATURING = /\s+(?:feat|ft|featuring)\s.*$/;
/** Words a later " - ..." part may hold without naming a song ("- Remastered 2009", "- Single Version"). */
const DESCRIPTOR_WORDS = new Set([
  "slowed", "reverb", "sped", "speed", "up", "nightcore", "daycore", "remix", "remixed", "remaster",
  "remastered", "live", "acoustic", "edit", "version", "instrumental", "karaoke", "cover", "8d", "bass",
  "boost", "boosted", "lo", "fi", "lofi", "extended", "radio", "mix", "original", "demo", "official",
  "audio", "video", "music", "lyric", "lyrics", "visualizer", "tiktok", "super", "ultra", "phonk", "and",
  "single", "mono", "stereo", "bonus", "track", "deluxe", "edition", "anniversary", "expanded", "the",
  "mixed", "explicit", "clean", "session", "take",
]);
const SEGMENT_SPLIT = /\s+[-–—|:~]\s+/;

function foldTitle(value: string): string {
  return ensureWellFormed(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    // Turkish dotless i has no decomposition; map it or titles won't match.
    .replace(/ı/g, "i");
}

function lettersOnly(value: string): string {
  return value.replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
}

function cleanTitlePart(value: string): string {
  return stripTrailingVersion(` ${lettersOnly(value)}`.replace(FEATURING, "")).trim();
}

/** A later " - ..." part that only describes a release, never a song name. */
function isDescriptorSegment(part: string): boolean {
  const words = lettersOnly(part);
  if (!words) return true;
  if (/^(?:from|taken from|live at|live from|recorded)\b/.test(words)) return true;
  return words.split(" ").every((word) => /^\d+$/.test(word) || DESCRIPTOR_WORDS.has(word));
}

interface TitleInfo {
  keys: string[];
  /** No brackets, no " - " parts and no stripped decoration: just a song name. */
  plain: boolean;
}

function songTitleInfo(title: string): TitleInfo {
  const folded = foldTitle(title);
  const unbracketed = folded.replace(/[([{][^)\]}]*[)\]}]/g, " ");
  const keys = new Set<string>();
  const whole = cleanTitlePart(unbracketed);
  if (whole) keys.add(whole);
  const segments = unbracketed.split(SEGMENT_SPLIT);
  if (segments.length > 1) {
    segments.forEach((part, index) => {
      const cleaned = cleanTitlePart(part);
      if (!cleaned || (index > 0 && isDescriptorSegment(part))) return;
      keys.add(cleaned);
    });
  }
  // A title made only of decoration words ("Up", "Super Bass") keeps its
  // own letters as the key instead of vanishing from every comparison.
  if (keys.size === 0) {
    const raw = lettersOnly(unbracketed) || lettersOnly(folded);
    if (raw) keys.add(raw);
  }
  const plain = unbracketed === folded && segments.length === 1 && whole === lettersOnly(folded);
  return { keys: [...keys], plain };
}

/**
 * Comparison keys for a song title: the title without bracketed parts and
 * trailing version words ("X (Slowed + Reverb)" -> "x"), plus every
 * " - " / "|" / ":" part that names a song, so a YouTube "Artist - Song"
 * upload still matches "Song" while "- Remastered 2009" adds nothing.
 */
export function songTitleKeys(title: string): string[] {
  return songTitleInfo(title).keys;
}

/** What song matching needs from a track. */
export interface SongLike {
  title: string;
  artist: string;
  source?: string;
  origin?: string;
  /** The artist field is a guess (a channel, a seed typed elsewhere): match by title alone. */
  artistUnverified?: boolean;
}

const PLACEHOLDER_ARTISTS = new Set(["", "bilinmeyen sanatci", "unknown artist", "youtube", "various artists", "cesitli sanatcilar"]);

/** Artist names on a track: "A, B & C feat. D" -> [a, b, c, d]; channel suffixes dropped. */
function artistNames(artist: string): string[] {
  return foldTitle(artist)
    .split(/,|&|\/|;|\s+(?:feat\.?|ft\.?|featuring|x|ve|and|with)\s+/)
    .map((name) => lettersOnly(name.replace(/\s*-\s*topic\s*$/, "").replace(/vevo\s*$/, "")))
    .filter((name) => !PLACEHOLDER_ARTISTS.has(name));
}

function artistTrusted(track: SongLike): boolean {
  if (track.artistUnverified) return false;
  // A YouTube artist is the uploading channel, not the performer.
  if (track.source === "youtube" || track.origin === "youtube") return false;
  return artistNames(track.artist).length > 0;
}

function artistsOverlap(a: string[], b: string[]): boolean {
  return a.some((left) => b.some((right) =>
    left === right || ` ${left} `.includes(` ${right} `) || ` ${right} `.includes(` ${left} `)));
}

interface KnownSong {
  plain: boolean;
  trusted: boolean;
  artists: string[];
}

/**
 * Songs already known, matched by title keys. A decorated title (slowed,
 * "Artist - Song" upload, remaster...) or an unverified artist matches by
 * title alone; two plain titles by known artists must share an artist, so
 * Adele's "Hello" is not Lionel Richie's "Hello".
 */
class KnownSongs {
  private byKey = new Map<string, KnownSong[]>();

  add(track: SongLike): void {
    const info = songTitleInfo(track.title);
    const entry: KnownSong = { plain: info.plain, trusted: artistTrusted(track), artists: artistNames(track.artist) };
    for (const key of info.keys) {
      const list = this.byKey.get(key);
      if (list) list.push(entry);
      else this.byKey.set(key, [entry]);
    }
  }

  has(track: SongLike): boolean {
    const info = songTitleInfo(track.title);
    const trusted = artistTrusted(track);
    const artists = artistNames(track.artist);
    return info.keys.some((key) => (this.byKey.get(key) ?? []).some((known) =>
      !info.plain || !known.plain || !trusted || !known.trusted || artistsOverlap(artists, known.artists)));
  }
}

/**
 * Drops similar tracks that are the same song as one already known (library,
 * the playing list, earlier suggestions) - including other versions such as
 * slowed, sped up, remix or live uploads by another channel - and keeps only
 * one version when the similar list itself repeats a song.
 */
export function excludeLibrarySongs<T extends SongLike>(similar: T[], known: SongLike[]): T[] {
  const songs = new KnownSongs();
  for (const track of known) songs.add(track);
  const kept: T[] = [];
  for (const track of similar) {
    if (!track.title.trim() || songs.has(track)) continue;
    songs.add(track);
    kept.push(track);
  }
  return kept;
}

/**
 * Candidate pool for one playlist: the playing song's fresh answer goes first,
 * earlier answers stay behind it as a reserve (no duplicate ids), capped.
 */
export function mergeSimilarPools(fresh: Track[], previous: Track[], cap = SMART_POOL_CAP): Track[] {
  const seen = new Set<string>();
  const merged: Track[] = [];
  for (const track of [...fresh, ...previous]) {
    if (seen.has(track.id)) continue;
    seen.add(track.id);
    merged.push(track);
    if (merged.length >= cap) break;
  }
  return merged;
}

/**
 * Other artists to borrow suggestions from when the playing song's artist has
 * nothing new left: distinct artists of the upcoming list songs, in play order
 * from the current position (wrapping), skipping the current artist.
 */
export function upcomingOtherArtists(
  context: Track[],
  currentId: string,
  currentArtist: string,
  count: number,
): string[] {
  if (count <= 0 || context.length === 0) return [];
  const start = Math.max(0, context.findIndex((track) => track.id === currentId));
  const skip = currentArtist.toLowerCase().trim();
  const seen = new Set<string>();
  const artists: string[] = [];
  for (let step = 1; step <= context.length && artists.length < count; step += 1) {
    const artist = context[(start + step) % context.length]!.artist.trim();
    const key = artist.toLowerCase();
    if (!artist || key === skip || seen.has(key)) continue;
    seen.add(key);
    artists.push(artist);
  }
  return artists;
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

/** Similar candidates together with the playlist they were fetched for. */
export interface SimilarPool {
  contextKey: string;
  tracks: Track[];
}

export const EMPTY_SIMILAR_POOL: SimilarPool = { contextKey: "", tracks: [] };

/**
 * Candidates usable in a context. Another playlist's pool never leaks in:
 * a new list waits for its own answer instead of opening with a suggestion
 * meant for the previous one.
 */
export function poolForContext(pool: SimilarPool, contextKey: string): Track[] {
  return pool.contextKey === contextKey ? pool.tracks : [];
}

/**
 * The suggestion a queue-end refill would play, or undefined when none may
 * come. The Next button and the refill itself both ask this, so the button
 * is never enabled for a suggestion the refill then refuses.
 */
/**
 * Songs handed out as suggestions, keyed by their track id. The caller only
 * remembers ids, so the queue keeps each suggestion's title/artist: the same
 * song uploaded under another id (a different channel, a sped up version) must
 * never come back a second time.
 */
const suggestedSongMemory = new Map<string, SongLike>();

function rememberSuggestion(track: Track): void {
  if (!track.title.trim()) return;
  suggestedSongMemory.set(track.id, {
    title: track.title,
    artist: track.artist,
    source: track.source,
    ...("origin" in track && track.origin ? { origin: track.origin } : {}),
  });
  // Bounded: the oldest entries leave once the map grows past one queue's worth.
  while (suggestedSongMemory.size > 500) {
    const oldest = suggestedSongMemory.keys().next();
    if (oldest.done) break;
    suggestedSongMemory.delete(oldest.value);
  }
}

export function refillSuggestion(
  queue: Track[],
  smartIds: Set<string>,
  candidates: Track[],
  library: Track[],
  suggested: Set<string>,
): Track | undefined {
  if (!canAppendSmartSuggestion(queue, smartIds)) return undefined;
  // A new context passes an empty set; its stale identities must not suppress
  // suggestions there.
  for (const id of [...suggestedSongMemory.keys()]) {
    if (!suggested.has(id)) suggestedSongMemory.delete(id);
  }
  const exclude = new Set([...queue.map((track) => track.id), ...suggested]);
  const previouslySuggested = [...suggested]
    .map((id) => suggestedSongMemory.get(id))
    .filter((track): track is SongLike => track !== undefined);
  const outside = excludeLibrarySongs(candidates, [...library, ...queue, ...previouslySuggested]);
  const picked = takeFreshSimilar(outside, exclude, 1)[0];
  if (picked) rememberSuggestion(picked);
  return picked;
}

/** Queue without its suggestions: a repeated list starts over with fresh ones. */
export function withoutSuggestions(queue: Track[], smartIds: Set<string>): Track[] {
  return queue.filter((track) => !smartIds.has(track.id));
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

/*
 * iOS-only suggestion picker. The desktop copies fetch similar tracks from the
 * server per playing song; the iOS player scores its own library pool instead,
 * so it keeps these helpers alongside the shared smart-shuffle surface above.
 */

/** Small token set for title similarity; under-3-letter tokens and fillers dropped. */
const TITLE_STOPWORDS = new Set([
  "ve", "bir", "ile", "the", "de", "da", "mi", "mu", "feat", "ft", "vs",
]);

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
