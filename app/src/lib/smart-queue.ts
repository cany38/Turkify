import type { Playlist, RepeatMode, Track } from "./types";
import { PLAYLIST_HISTORY_PREFIX, type ListeningHistory } from "./listening-history";
import { ensureWellFormed } from "./spotify-similar";
import {
  MIN_LOCAL_SIMILARITY_SCORE,
  cleanSeedArtistAndTitle,
  isRadioEligibleTrack,
  rankFallbackOwnedTracks,
  rankSimilarOwnedTracks,
  sameSong,
  type RankSimilarOptions,
  type SimilarityContext as TrackSimilarityContext,
} from "./track-similarity";

/** The shuffle button cycles three states: off, in-list, smart. */
export type ShuffleMode = "off" | "on" | "smart";

export const SHUFFLE_KEY = "turkify:shuffle-mode:v1";
export const REPEAT_KEY = "turkify:repeat-mode:v1";

/** Two list songs play, then one suggestion. */
export const SMART_EVERY = 2;
/**
 * Similar tracks fetched per playing song (the server caps at 30). Suggestions
 * keep coming 2+1 until the playlist ends; each song change refreshes the
 * next suggestion so it follows the song that is playing.
 */
export const SMART_MAX = 30;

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
 * Smart shuffle works in real lists: playlists, Liked and All Songs. Radio
 * contexts are handled separately by `isSearchRadioContextKey`.
 */
export function isListContextKey(contextKey: string): boolean {
  return contextKey.startsWith(PLAYLIST_HISTORY_PREFIX)
    || contextKey === "liked"
    || contextKey === "home:liked"
    || contextKey === "all";
}

/** Search, Discover and single-seed Most Played song cards. */
export function isSearchRadioContextKey(contextKey: string): boolean {
  return contextKey.startsWith("search:") || contextKey.startsWith("featured:track:");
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

/**
 * Ids that belong to the user's library, including external-id aliases. A
 * purple suggestion badge is only for music that came from outside it.
 */
export function libraryIdAliases(library: Track[]): Set<string> {
  const ids = new Set<string>();
  for (const track of library) {
    ids.add(track.id);
    if (track.externalId) ids.add(track.externalId);
  }
  return ids;
}

/** Drops every owned/library id from a suggestion-badge list. */
export function onlyExternalSmartIds(
  smartIds: Iterable<string>,
  library: Track[],
): string[] {
  const owned = libraryIdAliases(library);
  return [...smartIds].filter((id) => !owned.has(id));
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

function findRestoredTrackByIds(
  ids: string[],
  pool: Track[],
): Track | undefined {
  const byId = new Map(pool.map((entry) => [entry.id, entry]));
  const byExternal = new Map<string, Track>();
  for (const entry of pool) {
    if (entry.externalId) byExternal.set(entry.externalId, entry);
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
  if (idsForRestore(track.id, idMapping).includes(id)) return track;
  if (track.externalId && idsForRestore(track.externalId, idMapping).includes(id)) {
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
  const cleaned = uniqueTracks(context);
  if (cleaned.length === 0) return [track];
  const byFile = track.source === "local" && track.fileName
    ? cleaned.findIndex((entry) => entry.source === "local" && entry.fileName === track.fileName)
    : -1;
  const trackIds = idsForRestore(track.id, options.idMapping);
  const externalIds = track.externalId
    ? idsForRestore(track.externalId, options.idMapping)
    : [];
  const index = cleaned.findIndex((entry) =>
    trackIds.includes(entry.id)
    || (entry.externalId !== undefined && trackIds.includes(entry.externalId))
    || externalIds.includes(entry.id)
    || (entry.externalId !== undefined && externalIds.includes(entry.externalId)),
  );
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
      imported.externalId,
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
export type SmartNotice =
  | "list-only"
  | "repeat-one"
  | "radio-general"
  | "smart-on"
  | "smart-off";

/**
 * Why a selected purple shuffle brings no suggestions right now. Search / Most
 * Played radio is a first-class smart context, so it never gets the old
 * playlist-only notice. Repeat-one still pauses suggestions everywhere.
 */
export function smartShuffleNotices(
  mode: ShuffleMode,
  contextKey: string,
  standalone: boolean,
  repeat: string,
): SmartNotice[] {
  if (mode !== "smart") return [];
  const notices: SmartNotice[] = [];
  const supported = isListContextKey(contextKey) || isSearchRadioContextKey(contextKey);
  if (standalone && !isSearchRadioContextKey(contextKey)) notices.push("list-only");
  else if (!supported) notices.push("list-only");
  if (repeat === "one") notices.push("repeat-one");
  return notices;
}

/**
 * Effective shuffle mode for the context. Purple works in playlists, Liked,
 * All Songs and the Search / Most Played radio; elsewhere it stays plain
 * green shuffle.
 */
export function effectiveShuffleForContext(
  mode: ShuffleMode,
  contextKey: string,
  standalone: boolean,
): ShuffleMode {
  if (mode !== "smart") return mode;
  if (isSearchRadioContextKey(contextKey)) return "smart";
  if (standalone || !isListContextKey(contextKey)) return "on";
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
const SEGMENT_SPLIT = /\s+[-–\u2014|:~]\s+/;

function foldTitle(value: string): string {
  return ensureWellFormed(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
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

/**
 * A one-song standalone context loops that song; list contexts wrap normally.
 * Search / Most Played radio is the exception: repeat-context advances to a
 * different queued song and never replays the one that just ended.
 */
export function contextRepeatTarget(
  queue: Track[],
  currentId: string,
  standalone: boolean,
  contextKey = "",
): Track | undefined {
  if (isSearchRadioContextKey(contextKey)) {
    return queue.find((track) => track.id !== currentId);
  }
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

/** Options for building a Search / Discover / Most Played radio queue. */
export interface SearchRadioOptions {
  /** Total queue length including the seed. */
  limit?: number;
  /** Tracks (queue history) that must not return. */
  excludeTracks?: Track[];
  /** Already consumed ids, including earlier suggestions. */
  recentIds?: Iterable<string>;
  /** Ids of external suggestions already in the queue (for continuation). */
  smartIds?: Iterable<string>;
  relatedArtists?: string[] | ReadonlySet<string>;
  /** Artists from external suggestions; boosts owned matching without playing them. */
  externalArtists?: string[] | ReadonlySet<string>;
  skippedArtists?: string[] | ReadonlySet<string>;
  now?: number;
  rand?: () => number;
  startWith?: "external" | "owned";
  artistDiversity?: boolean;
  /** Last fully heard song; ranking blends 70% seed + 30% anchor. */
  driftAnchor?: Track;
}

export interface SearchRadioResult {
  queue: Track[];
  /** External suggestions, used by the queue's purple radio badge. */
  smartIds: string[];
  ownedExhausted: boolean;
  externalExhausted: boolean;
  /** True when general-library songs were appended after the similar pool. */
  usedGeneralFallback: boolean;
  /** Alias kept explicit for UI callers. */
  generalFallback: boolean;
  /** Queue index of the first general-library fallback track, or -1. */
  fallbackStartIndex: number;
}

function radioIdentity(track: Track): string {
  const clean = cleanSeedArtistAndTitle(track);
  const normalize = (value: string) => value
    .toLocaleLowerCase("en-US")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return `${normalize(clean.artist)}\n${normalize(clean.title.replace(/[([{][^)\]}]*[)\]}]/g, " "))}`;
}

function uniqueRadioTracks(tracks: Track[], known: Track[]): Track[] {
  const ids = new Set<string>();
  const identities = new Set<string>();
  for (const track of known) {
    ids.add(track.id);
    identities.add(radioIdentity(track));
  }
  const out: Track[] = [];
  for (const track of tracks) {
    if (!isRadioEligibleTrack(track)) continue;
    const identity = radioIdentity(track);
    if (ids.has(track.id) || identities.has(identity)) continue;
    if (known.some((entry) => sameSong(entry, track))) continue;
    ids.add(track.id);
    identities.add(identity);
    out.push(track);
  }
  return out;
}

function shuffledFreshTracks(
  tracks: Track[],
  known: Track[],
  rand: () => number,
  history: ListeningHistory | undefined,
  now: number,
): Track[] {
  const fresh = uniqueRadioTracks(tracks, known);
  for (let i = fresh.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [fresh[i], fresh[j]] = [fresh[j]!, fresh[i]!];
  }
  // "Fresh" means not played in the recent-history window; those tracks are
  // moved to the end rather than removed, so an exhausted library still plays.
  return fresh
    .map((track, index) => ({ track, index }))
    .sort((a, b) => {
      const aRecent = history?.[a.track.id];
      const bRecent = history?.[b.track.id];
      const aPenalty = aRecent && now - aRecent.lastPlayed < 30 * 60 * 1000 ? 1 : 0;
      const bPenalty = bRecent && now - bRecent.lastPlayed < 30 * 60 * 1000 ? 1 : 0;
      return aPenalty - bPenalty || a.index - b.index;
    })
    .map((entry) => entry.track);
}

function takeAlternating(
  external: Track[],
  owned: Track[],
  startWith: "external" | "owned",
  limit: number,
): { queue: Track[]; smartIds: string[]; usedExternal: number; usedOwned: number } {
  const queue: Track[] = [];
  const smartIds: string[] = [];
  let externalIndex = 0;
  let ownedIndex = 0;
  let side = startWith;
  while (queue.length < limit && (externalIndex < external.length || ownedIndex < owned.length)) {
    if (side === "external") {
      const track = external[externalIndex];
      if (track) {
        queue.push(track);
        smartIds.push(track.id);
        externalIndex += 1;
      } else if (ownedIndex < owned.length) {
        queue.push(owned[ownedIndex]!);
        ownedIndex += 1;
      }
      side = "owned";
    } else {
      const track = owned[ownedIndex];
      if (track) {
        queue.push(track);
        ownedIndex += 1;
      } else if (externalIndex < external.length) {
        const fallback = external[externalIndex]!;
        queue.push(fallback);
        smartIds.push(fallback.id);
        externalIndex += 1;
      }
      side = "external";
    }
  }
  return { queue, smartIds, usedExternal: externalIndex, usedOwned: ownedIndex };
}

/**
 * Builds a Search / Discover / Most Played radio queue.
 *
 * Smart (purple) alternates one external suggestion with one similar owned
 * song after the seed. With no similar owned songs left it continues as pure
 * external radio rather than inserting unrelated library rows. Smart off/on
 * plays only similar owned songs; once that pool is exhausted it appends fresh
 * general-library songs and points `fallbackStartIndex` at the first one.
 */
export function buildSearchRadioQueue(
  seed: Track,
  library: Track[],
  external: Track[],
  mode: ShuffleMode,
  context: TrackSimilarityContext = {},
  options: SearchRadioOptions = {},
): SearchRadioResult {
  const limit = Math.max(1, options.limit ?? 31);
  const rand = options.rand ?? Math.random;
  const now = options.now ?? context.now ?? Date.now();
  const baseContext: TrackSimilarityContext = {
    ...context,
    relatedArtists: options.relatedArtists ?? context.relatedArtists,
    externalArtists: options.externalArtists ?? context.externalArtists,
    skippedArtists: options.skippedArtists ?? context.skippedArtists,
    now,
    driftAnchor: options.driftAnchor ?? context.driftAnchor,
  };
  const history = context.listeningHistory;
  const excludedTracks = [...(options.excludeTracks ?? [])];
  const known = [seed, ...excludedTracks];
  const recentIds = new Set(options.recentIds ?? []);
  for (const track of known) recentIds.add(track.id);

  const rankOptions: RankSimilarOptions = {
    limit: Math.max(0, limit - 1),
    excludeIds: recentIds,
    excludeTracks: [seed, ...excludedTracks],
    relatedArtists: baseContext.relatedArtists,
    externalArtists: baseContext.externalArtists,
    skippedArtists: baseContext.skippedArtists,
    now,
    artistDiversity: options.artistDiversity,
  };
  const similarOwned = rankSimilarOwnedTracks(seed, library, baseContext, rankOptions);
  let owned = similarOwned;
  if (mode === "smart" && owned.length < Math.max(0, limit - 1)) {
    // Kademe 2: keep the 1:1 rhythm alive even when no strong similar song
    // exists. Any playable library song is better than a run of external
    // suggestions; fresh/language/duration proximity orders the fallback.
    const missing = Math.max(0, limit - 1 - owned.length);
    const fallback = rankFallbackOwnedTracks(seed, library, baseContext, {
      limit: missing,
      excludeIds: recentIds,
      excludeTracks: [seed, ...excludedTracks, ...owned],
      now,
      artistDiversity: options.artistDiversity,
    });
    owned = [...owned, ...fallback];
    if (owned.length < Math.max(0, limit - 1)) {
      // The whole library may have been played recently. Keep the 1:1 rhythm
      // rather than collapsing into a full external queue; fresh songs still
      // come first, and this last-resort pass only fills the remaining holes.
      const stillMissing = Math.max(0, limit - 1 - owned.length);
      const recent = rankFallbackOwnedTracks(seed, library, baseContext, {
        limit: stillMissing,
        excludeIds: recentIds,
        excludeTracks: [seed, ...excludedTracks, ...owned],
        now,
        artistDiversity: options.artistDiversity,
        includeRecent: true,
      });
      owned = [...owned, ...recent];
    }
  }
  const externalTracks = uniqueRadioTracks(external, [...known, ...library]).slice(0, Math.max(0, limit - 1));

  if (mode === "smart") {
    const alternation = takeAlternating(
      externalTracks,
      owned,
      options.startWith ?? "external",
      limit - 1,
    );
    const queue = [seed, ...alternation.queue];
    // A badge means "came from outside the library". Owned songs may be
    // interleaved as local suggestions, but never wear the purple badge.
    const smartIds = onlyExternalSmartIds(alternation.smartIds, library);
    return {
      queue,
      smartIds,
      ownedExhausted: alternation.usedOwned >= owned.length,
      externalExhausted: alternation.usedExternal >= externalTracks.length,
      usedGeneralFallback: false,
      generalFallback: false,
      fallbackStartIndex: -1,
    };
  }

  const similar = owned.slice(0, Math.max(0, limit - 1));
  const fallbackKnown = [seed, ...similar, ...excludedTracks];
  const remaining = Math.max(0, limit - 1 - similar.length);
  const general = remaining > 0
    ? shuffledFreshTracks(library, fallbackKnown, rand, history, now).slice(0, remaining)
    : [];
  const queue = [seed, ...similar, ...general];
  const usedGeneralFallback = general.length > 0;
  return {
    queue,
    smartIds: [],
    ownedExhausted: owned.length <= similar.length,
    externalExhausted: true,
    usedGeneralFallback,
    generalFallback: usedGeneralFallback,
    fallbackStartIndex: usedGeneralFallback ? 1 + similar.length : -1,
  };
}

/**
 * Appends the next radio batch to an existing queue. The seed is only used to
 * rank the continuation; it is never inserted twice. Alternation resumes from
 * the side opposite the current tail, so two external songs never meet.
 */
export function refillSearchRadio(
  currentQueue: Track[],
  seed: Track,
  library: Track[],
  external: Track[],
  mode: ShuffleMode,
  context: TrackSimilarityContext = {},
  options: SearchRadioOptions = {},
): SearchRadioResult {
  const current = currentQueue.length > 0 ? currentQueue : [seed];
  // A refill's badge list is the smartIds it was given. Falling back to
  // recentIds would badge library songs that merely played a while ago.
  const currentSmart = new Set<string>(options.smartIds ?? []);
  const tailIsExternal = current.length > 0 && currentSmart.has(current[current.length - 1]!.id);
  const desiredTotal = Math.max(current.length, options.limit ?? 31);
  const needed = Math.max(0, desiredTotal - current.length);
  const built = buildSearchRadioQueue(seed, library, external, mode, context, {
    ...options,
    limit: needed + 1,
    excludeTracks: [...(options.excludeTracks ?? []), ...current],
    recentIds: new Set([...currentSmart, ...current.map((track) => track.id)]),
    startWith: options.startWith ?? (mode === "smart" && tailIsExternal ? "owned" : "external"),
  });
  const continuation = built.queue.filter(
    (track, index) => !(index === 0 && track.id === seed.id),
  );
  const appended = continuation.filter(
    (track) => !current.some((existing) => sameSong(existing, track)),
  );
  const newSmartIds = built.smartIds.filter((id) =>
    appended.some((track) => track.id === id),
  );
  const libraryIds = libraryIdAliases(library);
  const baseSmartIds = [...currentSmart].filter((id) =>
    current.some((track) => track.id === id) && !libraryIds.has(id),
  );
  const externalSmartIds = onlyExternalSmartIds(newSmartIds, library);
  const fallbackInAppend = built.fallbackStartIndex >= 0
    ? built.fallbackStartIndex - (built.queue.length - continuation.length)
    : -1;
  return {
    queue: [...current, ...appended],
    smartIds: [...baseSmartIds, ...externalSmartIds],
    ownedExhausted: built.ownedExhausted,
    externalExhausted: built.externalExhausted,
    usedGeneralFallback: built.usedGeneralFallback,
    generalFallback: built.generalFallback,
    fallbackStartIndex: fallbackInAppend >= 0 && fallbackInAppend < appended.length
      ? current.length + Math.max(0, fallbackInAppend)
      : -1,
  };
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

/** iOS-compatible refill batch size. Kept as a shared export for parity. */
export const SMART_REFILL = 1;

const TITLE_STOPWORDS = new Set([
  "ve", "bir", "ile", "the", "de", "da", "mi", "mu", "feat", "ft", "vs",
]);

/** Small token set for title similarity; under-3-letter tokens and fillers dropped. */
export function titleTokens(title: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of title.toLocaleLowerCase("tr-TR").split(/[^a-zçğıöşü0-9]+/)) {
    if (raw.length < 3 || TITLE_STOPWORDS.has(raw)) continue;
    tokens.add(raw);
  }
  return tokens;
}

/** Legacy local-connectivity context still used by the iOS player. */
export interface SimilarityContext {
  likedIds: string[];
  playlists: Playlist[];
  history: ListeningHistory;
  now?: number;
}

/** How connected a candidate is to the songs in the seed list. */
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

/** Picks the pool candidates most connected to the seeds. */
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