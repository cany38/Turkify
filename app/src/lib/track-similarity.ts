import type { ListeningHistory } from "./listening-history";
import { isVideoTrack } from "./podcast";
import type { Playlist, Track } from "./types";
import { wrappedMetaKey, type WrappedMeta, type WrappedMetaCache } from "./wrapped-meta";

/** Minimum score a library song needs before the radio may call it similar. */
export const MIN_LOCAL_SIMILARITY_SCORE = 12;

/** A recent play keeps a song out of the next radio batch. */
export const SIMILARITY_RECENT_MS = 30 * 60 * 1000;

export type StyleToken =
  | "slowed"
  | "super slowed"
  | "reverb"
  | "sped up"
  | "phonk"
  | "montagem"
  | "lofi"
  | "acoustic"
  | "piano"
  | "live"
  | "instrumental"
  | "remix"
  | "prod"
  | "type beat";

/** Everything the local similarity model may know; every field is optional. */
export interface SimilarityContext {
  likedIds?: string[];
  playlists?: Playlist[];
  pool?: Track[];
  listeningHistory?: ListeningHistory;
  wrappedMetaCache?: WrappedMetaCache;
  /** Network related-artist hints. They only boost owned songs. */
  relatedArtists?: string[] | ReadonlySet<string>;
  /** Artists from the external suggestion pool; also used only for owned songs. */
  externalArtists?: string[] | ReadonlySet<string>;
  /** Artists skipped in under 15 seconds during this radio session. */
  skippedArtists?: string[] | ReadonlySet<string>;
  now?: number;
  /** Last fully heard song; ranking blends 70% seed + 30% anchor. */
  driftAnchor?: SimilarityTrack;
}

export interface SimilarityTrack {
  id: string;
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  source?: string;
  origin?: string;
  podcast?: boolean;
  hasVideo?: boolean;
  videoHeight?: number;
  fileName?: string;
  externalId?: string;
  previousLibraryIds?: string[];
}

export interface CleanedSeed {
  artist: string;
  title: string;
  /** The values the caller supplied, kept for cache lookups. */
  originalArtist: string;
  originalTitle: string;
}

export interface RankSimilarOptions {
  limit?: number;
  maxResults?: number;
  /** Ids that must not appear in the result (the seed, the queue, ...). */
  excludeIds?: Iterable<string>;
  /** Full records to drop, including their aliases and same-song variants. */
  excludeTracks?: SimilarityTrack[];
  /** Include tracks played in the last 30 minutes (last-resort continuity). */
  includeRecent?: boolean;
  relatedArtists?: string[] | ReadonlySet<string>;
  /** Artists from the external suggestion pool; only boosts owned songs. */
  externalArtists?: string[] | ReadonlySet<string>;
  skippedArtists?: string[] | ReadonlySet<string>;
  now?: number;
  /** Avoid two consecutive songs by the same artist when the pool allows it. */
  artistDiversity?: boolean;
}

const CHANNEL_NOISE =
  /(?:\s*[-–—]\s*topic|\s*[-–—]\s*official(?:\s+channel)?|\s+official(?:\s+channel)?|\s*vevo|\s+records)\s*$/i;
const TITLE_NOISE_BRACKET =
  /[([{][^)\]}]*\b(?:prod\.?|official|lyrics?|visuali[sz]er|audio only|music video)\b[^)\]}]*[)\]}]/gi;
const FEATURING = /\s+(?:feat\.?|ft\.?|featuring)\s+/i;
const ARTIST_SPLIT = /,|&|;|\/|\s+(?:feat\.?|ft\.?|featuring|x|ve|and|with)\s+/i;
const TITLE_SPLIT = /\s+[-–—|:]\s+/;
const DESCRIPTOR_SEGMENT = /^(?:official|lyrics?|audio|video|visuali[sz]er|remaster(?:ed)?|slowed|reverb|sped up|speed up|nightcore|live|acoustic|remix|mix|edit|version|prod\.?|from|taken from)\b/i;

function fold(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .toLocaleLowerCase("en-US")
    .replace(/[\u2019']/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function stripChannelNoise(value: string): string {
  let artist = value.trim();
  let previous = "";
  while (artist && artist !== previous) {
    previous = artist;
    artist = artist.replace(CHANNEL_NOISE, "").trim();
  }
  return artist || value.trim();
}

function isYouTubeLike(track: Pick<SimilarityTrack, "source" | "origin">): boolean {
  return track.source === "youtube" || track.origin === "youtube";
}

function cleanTitleText(value: string): string {
  return value
    .replace(TITLE_NOISE_BRACKET, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([-–—|:])\s+/g, " $1 ")
    .trim();
}

function cleanArtistName(value: string): string {
  return stripChannelNoise(value)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * YouTube channels are not performers. A title such as
 * `playboi carti - cathedral (slowed)` carries the real artist and title;
 * `- Topic`, VEVO, Official and Records are channel decoration.
 */
export function cleanSeedArtistAndTitle(
  track: Pick<SimilarityTrack, "artist" | "title"> & Partial<SimilarityTrack>,
): CleanedSeed {
  const originalArtist = track.artist ?? "";
  const originalTitle = track.title ?? "";
  let artist = cleanArtistName(originalArtist);
  let title = cleanTitleText(originalTitle);

  const parts = title.split(TITLE_SPLIT).map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const left = parts[0]!;
    const right = parts.slice(1).join(" - ");
    const leftKey = fold(left);
    const artistKey = fold(artist);
    const looksLikeChannel =
      isYouTubeLike(track) ||
      /\b(?:topic|vevo|official|records|channel)\b/i.test(originalArtist);
    if (
      leftKey &&
      right &&
      !DESCRIPTOR_SEGMENT.test(left) &&
      // "Yesterday - Remastered 2009" is one song, not artist "Yesterday".
      !DESCRIPTOR_SEGMENT.test(right) &&
      (looksLikeChannel || leftKey === artistKey)
    ) {
      artist = cleanArtistName(left);
      title = cleanTitleText(right);
    }
  }

  return {
    artist: artist || cleanArtistName(originalArtist),
    title: title || cleanTitleText(originalTitle),
    originalArtist,
    originalTitle,
  };
}

const STYLE_PATTERNS: [StyleToken, RegExp][] = [
  ["super slowed", /\bsuper\s+slow(?:ed)?\b/i],
  ["slowed", /\bslow(?:ed)?\b/i],
  ["reverb", /\breverb(?:ed)?\b/i],
  ["sped up", /\bsped\s+up\b|\bspeed\s+up\b/i],
  ["phonk", /\bphonk\b/i],
  ["montagem", /\bmontagem\b/i],
  ["lofi", /\blo[\s-]?fi\b/i],
  ["acoustic", /\bacoustic\b/i],
  ["piano", /\bpiano\b/i],
  ["live", /\blive\b/i],
  ["instrumental", /\binstrumental\b/i],
  ["remix", /\bremix(?:ed)?\b/i],
  ["prod", /\bprod\.?\b/i],
  ["type beat", /\btype\s+beat\b/i],
];

/** Style/mood decorations found on the original title and album. */
export function extractStyleTokens(
  track: Pick<SimilarityTrack, "title"> & Partial<Pick<SimilarityTrack, "album">>,
): Set<StyleToken> {
  const haystack = `${track.title ?? ""} ${track.album ?? ""}`;
  const tokens = new Set<StyleToken>();
  for (const [token, pattern] of STYLE_PATTERNS) {
    if (pattern.test(haystack)) tokens.add(token);
  }
  // "super slowed" also contains "slowed"; both are intentional style signals.
  return tokens;
}

type Alphabet = "latin" | "cyrillic" | "japanese" | "korean" | "arabic" | "";

function alphabetOf(value: string): Alphabet {
  if (/[\u0400-\u04FF]/.test(value)) return "cyrillic";
  if (/[\u3040-\u30FF\u3400-\u9FFF]/.test(value)) return "japanese";
  if (/[\uAC00-\uD7AF]/.test(value)) return "korean";
  if (/[\u0600-\u06FF]/.test(value)) return "arabic";
  if (/\p{Script=Latin}/u.test(value)) return "latin";
  return "";
}

const MEANING_STOPWORDS = new Set([
  "the", "and", "feat", "ft", "featuring", "with", "from", "official", "video",
  "audio", "music", "ve", "bir", "ile", "de", "da", "mi", "mu", "vs",
]);

function meaningfulWords(value: string): Set<string> {
  const words = new Set<string>();
  for (const raw of fold(value).split(" ")) {
    if (raw.length < 3 || MEANING_STOPWORDS.has(raw)) continue;
    words.add(raw);
  }
  return words;
}

/**
 * Language/alphabet proximity and shared title/artist words. One +12 signal:
 * the two hints are alternatives, not additive, so a same-language song with
 * one common word does not outrank a real artist/metadata match.
 */
function languageAndWordProximity(
  seed: CleanedSeed,
  candidate: CleanedSeed,
): number {
  const seedText = `${seed.title} ${seed.artist}`;
  const candidateText = `${candidate.title} ${candidate.artist}`;
  const seedAlphabet = alphabetOf(seedText);
  const candidateAlphabet = alphabetOf(candidateText);
  if (seedAlphabet && seedAlphabet === candidateAlphabet) return 12;
  const seedWords = meaningfulWords(seedText);
  const candidateWords = meaningfulWords(candidateText);
  for (const word of seedWords) {
    if (candidateWords.has(word)) return 12;
  }
  return 0;
}

function artistParts(value: string): { primary: string; all: string[]; guests: string[] } {
  const cleaned = cleanArtistName(value);
  const featured = FEATURING.test(cleaned);
  const parts = cleaned
    .split(ARTIST_SPLIT)
    .map((part) => fold(part))
    .filter(Boolean);
  if (parts.length === 0) return { primary: "", all: [], guests: [] };
  return {
    primary: parts[0]!,
    all: [...new Set(parts)],
    guests: featured ? [...new Set(parts.slice(1))] : [],
  };
}

function sameArtistName(a: string, b: string): boolean {
  if (!a || !b) return false;
  return a === b || ` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `);
}

function artistsOverlap(a: string[], b: string[]): boolean {
  return a.some((left) => b.some((right) => sameArtistName(left, right)));
}

function canonicalTitle(value: string): string {
  const unbracketed = value.replace(/[([{][^)\]}]*[)\]}]/g, " ");
  const whole = fold(unbracketed.replace(/\b(?:feat\.?|ft\.?|featuring)\b.*$/i, " "));
  const segments = unbracketed.split(TITLE_SPLIT);
  if (segments.length <= 1) return whole;
  const meaningful = segments.filter(
    (part, index) => index === 0 || !DESCRIPTOR_SEGMENT.test(part.trim()),
  );
  return fold(meaningful.join(" ").replace(/\b(?:feat\.?|ft\.?|featuring)\b.*$/i, " ")) || whole;
}

function aliases(track: SimilarityTrack): Set<string> {
  const values = [
    track.id,
    track.externalId,
    ...(track.previousLibraryIds ?? []),
  ];
  return new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0));
}

function sharedId(a: SimilarityTrack, b: SimilarityTrack): boolean {
  const right = aliases(b);
  for (const id of aliases(a)) if (right.has(id)) return true;
  return false;
}

/** Same recording identity even when one side is a slowed upload or another id. */
export function sameSong(a: SimilarityTrack, b: SimilarityTrack): boolean {
  if (a.id === b.id || sharedId(a, b)) return true;
  const leftSeed = cleanSeedArtistAndTitle(a);
  const rightSeed = cleanSeedArtistAndTitle(b);
  const leftTitle = canonicalTitle(leftSeed.title);
  const rightTitle = canonicalTitle(rightSeed.title);
  if (!leftTitle || leftTitle !== rightTitle) return false;
  const leftArtists = artistParts(leftSeed.artist).all;
  const rightArtists = artistParts(rightSeed.artist).all;
  if (artistsOverlap(leftArtists, rightArtists)) return true;
  // A channel and a parsed performer may not share a name; one title is still
  // enough when at least one side is a YouTube upload.
  return isYouTubeLike(a) || isYouTubeLike(b);
}

export function isRadioEligibleTrack(track: SimilarityTrack | null | undefined): track is SimilarityTrack {
  if (!track || typeof track.id !== "string" || !track.id) return false;
  if (track.podcast === true || track.source === "podcast") return false;
  return !isVideoTrack(track);
}

function toSet(value: string[] | ReadonlySet<string> | undefined): Set<string> {
  if (!value) return new Set();
  return value instanceof Set ? new Set(value) : new Set(value);
}

function artistMatchesAny(artist: string, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  const parts = artistParts(artist);
  return [...names].some((raw) => {
    const hint = artistParts(raw);
    return artistsOverlap(parts.all, hint.all);
  });
}

function playlistAliasSet(playlist: Playlist): Set<string> {
  const ids = new Set<string>(playlist.trackIds);
  for (const imported of playlist.importedTracks ?? []) {
    for (const value of [
      imported.id,
      imported.localTrackId,
      imported.spotifyId,
      imported.youtubeId,
      imported.externalId,
    ]) {
      if (value) ids.add(value);
    }
  }
  return ids;
}

function hasPlaylistCooccurrence(
  seed: SimilarityTrack,
  candidate: SimilarityTrack,
  playlists: Playlist[] | undefined,
): boolean {
  if (!playlists || playlists.length === 0) return false;
  const candidateIds = aliases(candidate);
  for (const playlist of playlists) {
    const ids = playlistAliasSet(playlist);
    let seedInside = false;
    for (const id of aliases(seed)) {
      if (ids.has(id)) {
        seedInside = true;
        break;
      }
    }
    if (!seedInside) continue;
    for (const id of candidateIds) if (ids.has(id)) return true;
  }
  return false;
}

function metaFor(
  track: SimilarityTrack,
  cleaned: CleanedSeed,
  cache: WrappedMetaCache | undefined,
): WrappedMeta | undefined {
  if (!cache) return undefined;
  const keys = [
    wrappedMetaKey(track.artist, track.title),
    wrappedMetaKey(cleaned.artist, cleaned.title),
    wrappedMetaKey(cleaned.originalArtist, cleaned.originalTitle),
  ];
  for (const key of keys) {
    const entry = cache.entries[key];
    if (entry?.meta) return entry.meta;
  }
  return undefined;
}

function metadataMatches(a: WrappedMeta | undefined, b: WrappedMeta | undefined): boolean {
  if (!a || !b) return false;
  if (a.genre && b.genre && fold(a.genre) === fold(b.genre)) return true;
  return false;
}

interface PreparedContext {
  relatedArtists: Set<string>;
  skippedArtists: Set<string>;
  now: number;
  seed: SimilarityTrack;
  seedClean: CleanedSeed;
  seedStyles: Set<StyleToken>;
  seedMeta: WrappedMeta | undefined;
  seedPlaylistIds: Set<string>;
  listeningHistory?: ListeningHistory;
  wrappedMetaCache?: WrappedMetaCache;
}

function prepareContext(seed: SimilarityTrack, ctx: SimilarityContext): PreparedContext {
  const seedClean = cleanSeedArtistAndTitle(seed);
  const seedPlaylistIds = new Set<string>();
  for (const playlist of ctx.playlists ?? []) {
    const ids = playlistAliasSet(playlist);
    let seedInside = false;
    for (const id of aliases(seed)) {
      if (ids.has(id)) {
        seedInside = true;
        break;
      }
    }
    if (seedInside) for (const id of ids) seedPlaylistIds.add(id);
  }
  return {
    relatedArtists: new Set([
      ...toSet(ctx.relatedArtists),
      ...toSet(ctx.externalArtists),
    ]),
    skippedArtists: toSet(ctx.skippedArtists),
    now: ctx.now ?? Date.now(),
    seed,
    seedClean,
    seedStyles: extractStyleTokens(seed),
    seedMeta: metaFor(seed, seedClean, ctx.wrappedMetaCache),
    seedPlaylistIds,
    listeningHistory: ctx.listeningHistory,
    wrappedMetaCache: ctx.wrappedMetaCache,
  };
}

function scorePrepared(
  candidate: SimilarityTrack,
  prepared: PreparedContext,
): number {
  if (!isRadioEligibleTrack(candidate)) return Number.NEGATIVE_INFINITY;
  if (sameSong(prepared.seed, candidate)) return Number.NEGATIVE_INFINITY;

  let score = 0;
  const seedArtists = artistParts(prepared.seedClean.artist);
  const candidateClean = cleanSeedArtistAndTitle(candidate);
  const candidateArtists = artistParts(candidateClean.artist);

  if (sameArtistName(seedArtists.primary, candidateArtists.primary)) score += 50;
  else if (
    artistsOverlap(seedArtists.all, candidateArtists.all) ||
    artistsOverlap(seedArtists.guests, candidateArtists.all) ||
    artistsOverlap(seedArtists.all, candidateArtists.guests)
  ) score += 35;

  if (artistMatchesAny(candidateClean.artist, prepared.relatedArtists)) score += 42;

  let cooccurrence = false;
  for (const id of aliases(candidate)) {
    if (prepared.seedPlaylistIds.has(id)) {
      cooccurrence = true;
      break;
    }
  }
  if (cooccurrence) score += 30;

  const candidateMeta = metaFor(candidate, candidateClean, prepared.wrappedMetaCache);
  if (metadataMatches(prepared.seedMeta, candidateMeta)) score += 22;
  if (
    prepared.seedMeta?.album &&
    candidateMeta?.album &&
    fold(prepared.seedMeta.album) === fold(candidateMeta.album)
  ) score += 12;
  if (
    typeof prepared.seedMeta?.releaseYear === "number" &&
    typeof candidateMeta?.releaseYear === "number" &&
    Math.abs(prepared.seedMeta.releaseYear - candidateMeta.releaseYear) <= 6
  ) score += 8;

  const candidateStyles = extractStyleTokens(candidate);
  if ([...prepared.seedStyles].some((token) => candidateStyles.has(token))) score += 20;

  score += languageAndWordProximity(prepared.seedClean, candidateClean);

  const recent = prepared.listeningHistory?.[candidate.id];
  if (recent && prepared.now - recent.lastPlayed >= 0 && prepared.now - recent.lastPlayed < SIMILARITY_RECENT_MS) {
    score -= 25;
  }
  if (artistMatchesAny(candidateClean.artist, prepared.skippedArtists)) score -= 40;

  return score;
}

/** Local similarity score; excluded video/podcast/same-song candidates are -Infinity. */
export function scoreLocalTrackSimilarity(
  seed: SimilarityTrack,
  candidate: SimilarityTrack,
  ctx: SimilarityContext = {},
): number {
  if (!isRadioEligibleTrack(seed) || !isRadioEligibleTrack(candidate)) {
    return Number.NEGATIVE_INFINITY;
  }
  return scorePrepared(candidate, prepareContext(seed, ctx));
}

function artistKeyFor(track: SimilarityTrack): string {
  return artistParts(cleanSeedArtistAndTitle(track).artist).primary;
}

interface IdentityKeys {
  title: string;
  artists: string[];
  youtube: boolean;
  ids: string[];
}

interface SeenIdentities {
  ids: Set<string>;
  titles: Set<string>;
  youtubeTitles: Set<string>;
  artists: Set<string>;
}

function identityKeys(track: SimilarityTrack): IdentityKeys {
  const cleaned = cleanSeedArtistAndTitle(track);
  return {
    title: canonicalTitle(cleaned.title),
    artists: artistParts(cleaned.artist).all,
    youtube: isYouTubeLike(track),
    ids: [...aliases(track)],
  };
}

function emptySeenIdentities(): SeenIdentities {
  return { ids: new Set(), titles: new Set(), youtubeTitles: new Set(), artists: new Set() };
}

function addIdentity(seen: SeenIdentities, keys: IdentityKeys): void {
  for (const id of keys.ids) seen.ids.add(id);
  if (!keys.title) return;
  seen.titles.add(keys.title);
  if (keys.youtube) seen.youtubeTitles.add(keys.title);
  for (const artist of keys.artists) seen.artists.add(`${keys.title}\n${artist}`);
}

function hasIdentity(seen: SeenIdentities, keys: IdentityKeys): boolean {
  if (keys.ids.some((id) => seen.ids.has(id))) return true;
  if (!keys.title) return false;
  if (keys.youtube && seen.titles.has(keys.title)) return true;
  if (seen.youtubeTitles.has(keys.title)) return true;
  return keys.artists.some((artist) => seen.artists.has(`${keys.title}\n${artist}`));
}

/**
 * Highest-scoring owned songs first. One pass builds the seed's identity and
 * playlist indexes; the library scan itself is linear, which keeps 939+ song
 * libraries responsive. A diversity pass then avoids equal-artist neighbours.
 */
export function rankSimilarOwnedTracks(
  seed: Track | SimilarityTrack,
  library: Track[],
  ctx: SimilarityContext = {},
  opts: RankSimilarOptions = {},
): Track[] {
  if (!isRadioEligibleTrack(seed)) return [];
  const context: SimilarityContext = {
    ...ctx,
    relatedArtists: opts.relatedArtists ?? ctx.relatedArtists,
    externalArtists: opts.externalArtists ?? ctx.externalArtists,
    skippedArtists: opts.skippedArtists ?? ctx.skippedArtists,
    now: opts.now ?? ctx.now,
  };
  const prepared = prepareContext(seed, context);
  const anchor = context.driftAnchor && isRadioEligibleTrack(context.driftAnchor)
    ? context.driftAnchor
    : undefined;
  const anchorPrepared = anchor ? prepareContext(anchor, context) : undefined;
  const seen = emptySeenIdentities();
  for (const id of opts.excludeIds ?? []) seen.ids.add(id);
  addIdentity(seen, identityKeys(seed));
  for (const track of opts.excludeTracks ?? []) addIdentity(seen, identityKeys(track));

  const scored: { track: Track; score: number; index: number }[] = [];
  for (let index = 0; index < library.length; index += 1) {
    const candidate = library[index]!;
    const identity = identityKeys(candidate);
    if (hasIdentity(seen, identity)) continue;
    const score = scorePrepared(candidate, prepared);
    if (!Number.isFinite(score) || score < MIN_LOCAL_SIMILARITY_SCORE) continue;
    let blended = score;
    if (anchor && anchorPrepared) {
      if (sameSong(anchor, candidate)) continue;
      const anchorScore = scorePrepared(candidate, anchorPrepared);
      if (!Number.isFinite(anchorScore)) continue;
      blended = score * 0.7 + anchorScore * 0.3;
    }
    if (blended < MIN_LOCAL_SIMILARITY_SCORE) continue;
    addIdentity(seen, identity);
    scored.push({ track: candidate, score: blended, index });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);

  const limit = Math.max(0, opts.limit ?? opts.maxResults ?? scored.length);
  const picked: Track[] = [];
  const remaining = scored.slice();
  let previousArtist = "";
  while (remaining.length > 0 && picked.length < limit) {
    let index = 0;
    if (opts.artistDiversity !== false && previousArtist) {
      const different = remaining.findIndex(
        (entry) => artistKeyFor(entry.track) !== previousArtist,
      );
      if (different >= 0) index = different;
    }
    const [next] = remaining.splice(index, 1);
    if (!next) break;
    picked.push(next.track);
    previousArtist = artistKeyFor(next.track);
  }
  return picked;
}

/**
 * Tier-2 radio continuity pool. When no strong similar song exists, purple
 * radio still needs an owned song between two external suggestions. This
 * ranks every other playable library song by freshness, language and duration
 * proximity. Tracks played in the last 30 minutes are excluded outright: a
 * radio that just played a song must not immediately pull it back in as a
 * "fallback".
 */
export function rankFallbackOwnedTracks(
  seed: Track | SimilarityTrack,
  library: Track[],
  ctx: SimilarityContext = {},
  opts: RankSimilarOptions = {},
): Track[] {
  if (!isRadioEligibleTrack(seed)) return [];
  const now = opts.now ?? ctx.now ?? Date.now();
  const history = ctx.listeningHistory;
  const seen = emptySeenIdentities();
  for (const id of opts.excludeIds ?? []) seen.ids.add(id);
  addIdentity(seen, identityKeys(seed));
  for (const track of opts.excludeTracks ?? []) addIdentity(seen, identityKeys(track));
  const seedClean = cleanSeedArtistAndTitle(seed);
  const seedAlphabet = alphabetOf(`${seedClean.title} ${seedClean.artist}`);
  const seedDuration = seed.duration ?? 0;
  const scored: { track: Track; score: number; index: number }[] = [];
  for (let index = 0; index < library.length; index += 1) {
    const candidate = library[index]!;
    const identity = identityKeys(candidate);
    if (hasIdentity(seen, identity)) continue;
    if (!isRadioEligibleTrack(candidate)) continue;
    const candidateClean = cleanSeedArtistAndTitle(candidate);
    let score = 0;
    const candidateAlphabet = alphabetOf(`${candidateClean.title} ${candidateClean.artist}`);
    if (seedAlphabet && seedAlphabet === candidateAlphabet) score += 4;
    const candidateDuration = candidate.duration ?? 0;
    if (seedDuration > 0 && candidateDuration > 0) {
      const difference = Math.abs(seedDuration - candidateDuration);
      if (difference <= 30) score += 3;
      else if (difference <= 60) score += 1;
    }
    const record = history?.[candidate.id];
    if (record) {
      const age = now - record.lastPlayed;
      if (!opts.includeRecent && age >= 0 && age < SIMILARITY_RECENT_MS) continue;
      score -= Math.min(record.count, 20) * 0.1;
    }
    addIdentity(seen, identity);
    scored.push({ track: candidate, score, index });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const limit = Math.max(0, opts.limit ?? opts.maxResults ?? scored.length);
  const picked: Track[] = [];
  const remaining = scored.slice();
  let previousArtist = "";
  while (remaining.length > 0 && picked.length < limit) {
    let index = 0;
    if (opts.artistDiversity !== false && previousArtist) {
      const different = remaining.findIndex(
        (entry) => artistKeyFor(entry.track) !== previousArtist,
      );
      if (different >= 0) index = different;
    }
    const [next] = remaining.splice(index, 1);
    if (!next) break;
    picked.push(next.track);
    previousArtist = artistKeyFor(next.track);
  }
  return picked;
}