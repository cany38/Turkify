import type { ExternalTrack } from "./types";
import type { VideoWatch } from "./video-history";

/** A block of the Discover feed: two video rows, or two song rows. */
export interface DiscoverBlock {
  kind: "videos" | "songs";
  items: ExternalTrack[];
}

/**
 * Which side of the feed the next page should fill. An enabled but empty side
 * has paging rights too; otherwise its first failed request would stay
 * invisible until the other side ran dry.
 */
/**
 * True only when a provider actually returned usable rows. An empty fulfilled
 * answer is not a search that can be skipped: a later pass should retry it.
 */
export function hasUsableItems<T>(answer: PromiseSettledResult<readonly T[]> | undefined): boolean {
  return answer?.status === "fulfilled" && answer.value.length > 0;
}

/** YouTube equivalents carry their rows under tracks; podcasts do not seed songs. */
export function hasUsableYoutubeTracks(
  answer: PromiseSettledResult<{ tracks: readonly ExternalTrack[] }> | undefined,
  usable: (track: ExternalTrack) => boolean = () => true,
): boolean {
  return answer?.status === "fulfilled" && answer.value.tracks.some(usable);
}

/** A song seed still needs a pass while either wanted provider has not covered it. */
export function needsSongSeedSearch(
  artist: string,
  sources: { spotify: boolean; youtube: boolean },
  seeded: { spotify: ReadonlySet<string>; youtube: ReadonlySet<string> },
): boolean {
  return (sources.spotify && !seeded.spotify.has(artist)) || (sources.youtube && !seeded.youtube.has(artist));
}

export function selectDiscoverShortSide(
  videos: readonly unknown[],
  songs: readonly unknown[],
  more: { videos: boolean; songs: boolean },
): "videos" | "songs" {
  if (more.videos && videos.length === 0) return "videos";
  if (more.songs && songs.length === 0) return "songs";
  if (videos.length === 0) return "songs";
  if (songs.length === 0) return "videos";
  return 3 * videos.length <= 2 * songs.length ? "videos" : "songs";
}

/**
 * Splits `items` into blocks of `size`, dropping a row that does not fill so
 * the two-row pattern never breaks. A list too short to fill even one row is
 * handled by the caller, which shows it rather than an empty feed.
 */
function wholeRowBlocks(items: ExternalTrack[], size: number, row: number): ExternalTrack[][] {
  const usable = items.length - (items.length % row);
  const out: ExternalTrack[][] = [];
  for (let index = 0; index < usable; index += size) out.push(items.slice(index, Math.min(index + size, usable)));
  return out;
}

/**
 * The feed's shape: two video rows, then two song rows, repeating. A row holds
 * `perRow` cards, so a block is two rows' worth; the caller passes the row size
 * its layout is using.
 *
 * Only whole rounds are laid out, so the pattern never breaks: while more can
 * still arrive (`finished` false), what does not fill a round waits for the
 * next page. Once nothing more is coming, every whole row left on either side
 * is drawn, so nothing is held back; a partial row is dropped, except when no
 * row at all fills, where a short list is still shown so the feed is never
 * empty. A side the user switched off (empty) leaves the other side laid out
 * alone, in whole rows.
 */
export function buildDiscoverBlocks(
  videos: ExternalTrack[],
  songs: ExternalTrack[],
  videosPerRow: number,
  songsPerRow: number,
  finished = true,
): DiscoverBlock[] {
  const videoRow = Math.max(1, videosPerRow);
  const songRow = Math.max(1, songsPerRow);
  const videoSize = videoRow * 2;
  const songSize = songRow * 2;

  if (videos.length === 0 || songs.length === 0) {
    const kind = videos.length > 0 ? "videos" : "songs";
    const items = kind === "videos" ? videos : songs;
    const size = kind === "videos" ? videoSize : songSize;
    const row = kind === "videos" ? videoRow : songRow;
    const ready = finished ? items : items.slice(0, items.length - (items.length % size));
    const blocks: DiscoverBlock[] = wholeRowBlocks(ready, size, row).map((block) => ({ kind, items: block }));
    // No row filled: show the short list rather than an empty feed. A partial
    // row after a full one is still dropped.
    if (blocks.length === 0 && items.length > 0) blocks.push({ kind, items: items.slice(0, size) });
    return blocks;
  }

  const blocks: DiscoverBlock[] = [];
  const rounds = Math.min(Math.floor(videos.length / videoSize), Math.floor(songs.length / songSize));
  for (let index = 0; index < rounds; index += 1) {
    blocks.push({ kind: "videos", items: videos.slice(index * videoSize, (index + 1) * videoSize) });
    blocks.push({ kind: "songs", items: songs.slice(index * songSize, (index + 1) * songSize) });
  }
  if (finished) {
    for (const chunk of wholeRowBlocks(videos.slice(rounds * videoSize), videoSize, videoRow)) blocks.push({ kind: "videos", items: chunk });
    for (const chunk of wholeRowBlocks(songs.slice(rounds * songSize), songSize, songRow)) blocks.push({ kind: "songs", items: chunk });
  }
  // Nothing filled a row: show what there is rather than an empty feed.
  if (blocks.length === 0) {
    if (videos.length > 0) blocks.push({ kind: "videos", items: videos.slice(0, videoSize) });
    if (songs.length > 0) blocks.push({ kind: "songs", items: songs.slice(0, songSize) });
  }
  return blocks;
}

/** A song the music side is built from: the artist, and their song to leave out. */
export interface DiscoverSeed {
  artist: string;
  title: string;
}

/** How many seeds a feed is built from. */
export const DISCOVER_SEED_LIMIT = 6;
/** Fewer listened songs than this and there is too little to go on. */
const MIN_LISTENED_SONGS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The video side leans on what was watched; the rest is filled from music. The
 * share is rounded to whole seeds, so a limit of 6 gives 4 watched and 2 music
 * (about 70/30).
 */
const VIDEO_HISTORY_SHARE = 0.7;

const PLACEHOLDER_ARTISTS = new Set([
  "",
  "bilinmeyen sanatci",
  "unknown artist",
  "youtube",
  "various artists",
  "cesitli sanatcilar",
]);

/** Letters NFKD leaves alone; folded to their ASCII spelling so names match. */
const FOLD_LETTERS: Record<string, string> = {
  ß: "ss", ø: "o", ł: "l", æ: "ae", œ: "oe", đ: "d", ð: "d", þ: "th", ħ: "h", ŧ: "t",
};

function foldName(value: string): string {
  return value
    .toLocaleLowerCase("tr-TR")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[ßøłæœđðþħŧ]/g, (letter) => FOLD_LETTERS[letter] ?? letter)
    .replace(/ı/g, "i")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** A guest-list split: "feat." and the like are never names. */
const ARTIST_SEPARATORS = /,|&|\s+\/\s+|;|\s+(?:feat\b\.?|ft\b\.?|featuring)\s*/i;
/** Loose joiners, lowercase only, so "Malcolm X" and "The X Factor" stay whole. */
const ARTIST_JOINERS = /\s+(?:x|and|with|ve)\s+/;
/** Leftover separator words that must never become an artist. */
const SEPARATOR_WORDS = new Set(["feat", "ft", "featuring"]);

/** "A, B & C feat. D" -> the people on the track, folded for comparison. */
function artistNames(artist: string): string[] {
  const names: string[] = [];
  for (const part of artist.split(ARTIST_SEPARATORS)) {
    for (const name of part.split(ARTIST_JOINERS)) {
      const folded = foldName(name.replace(/\s*-\s*topic\s*$/i, "").replace(/vevo\s*$/i, ""));
      if (!folded || SEPARATOR_WORDS.has(folded) || PLACEHOLDER_ARTISTS.has(folded)) continue;
      names.push(folded);
    }
  }
  return names;
}

/** A decoration that names the upload, not the song: "official video", "lyric video"... */
const NOISE_PHRASE = "(?:(?:official|lyric|lyrics|music|hd|hq|uhd|4k|8k)\\s+)+(?:video|audio|visualizer|mv)";
/**
 * Trailing decorations only. A bare "music", "video", "lyrics" or "remastered"
 * is left alone, so a song actually called "Night Music", "Video Games" or
 * "Lyrics" keeps its name.
 */
const TRAILING_NOISE = new RegExp(`(?:\\s+(?:${NOISE_PHRASE}))+\\s*$`, "i");

/** Bracketed upload decorations, never a song's own name. */
const BRACKET_NOISE_WORDS = new Set([
  "official", "lyric", "lyrics", "music", "video", "audio", "visualizer", "mv",
  "hd", "hq", "uhd", "4k", "8k", "remaster", "remastered",
]);

/** Drops "(Official Video)" and "[HD]" but keeps "(Part 1)", "(Remix)", "(Live)". */
function dropBracketNoise(title: string): string {
  return title.replace(/\(([^)]*)\)|\[([^\]]*)\]/g, (whole, paren: string | undefined, square: string | undefined) => {
    const words = foldName(paren ?? square ?? "").split(" ").filter(Boolean);
    return words.length > 0 && words.every((word) => BRACKET_NOISE_WORDS.has(word)) ? " " : whole;
  });
}

/** A title with its decorative bracketed parts and trailing decorations dropped. */
function normalizeTitle(title: string): string {
  return foldName(dropBracketNoise(title)).replace(TRAILING_NOISE, "").trim();
}

/**
 * A YouTube "Artist - Song" upload: the leading segment is the artist list, so
 * it is dropped when it names someone the channel already credits. "A & B -
 * Song" then folds like Spotify's "Song" by "A, B".
 */
function stripArtistPrefix(title: string, names: string[]): string {
  const segment = title.match(/^(.*?)\s+[-–\u2014]\s+(.+)$/);
  if (!segment) return title;
  const head = segment[1] ?? "";
  const rest = segment[2] ?? "";
  const headNames = artistNames(head);
  if (headNames.length === 0 || !headNames.some((name) => names.includes(name))) return title;
  return rest;
}

/**
 * A tireless "Artist Song" upload: the artist's name opens the title. Only a
 * multi-word name is trusted as a prefix, because a single word ("Queen",
 * "Live") is easily the song's own opening word: "Umur Doma Gel" loses "Umur
 * Doma", while "Queen Of My Heart" by Queen keeps its title. The dashed
 * "Artist - Song" form is already handled by `stripArtistPrefix`; this is the
 * fallback for uploads that lack the dash.
 */
function stripLeadingArtistName(title: string, artist: string): string {
  if (!artist.includes(" ") || !title.startsWith(`${artist} `)) return title;
  return title.slice(artist.length + 1);
}

/**
 * One song's identity across services: its cleaned title and lead artist. A
 * YouTube upload's "Artist - Song" prefix is dropped when the channel already
 * names the artist, so the Spotify and YouTube copies of one song fold to the
 * same key. Null when there is no title or no artist to match on.
 */
export function songIdentity(track: { title: string; artist: string }): string | null {
  const names = artistNames(track.artist);
  const artist = names[0] ?? "";
  // A placeholder artist cannot tell two songs apart: keep the track rather
  // than folding every unknown artist's "Intro" onto one key.
  if (!artist) return null;
  const title = stripLeadingArtistName(normalizeTitle(stripArtistPrefix(track.title, names)), artist);
  if (!title) return null;
  return `${title}::${artist}`;
}

/** A seed's comparable form, so one artist is never searched twice. */
export function seedKey(value: string): string {
  return foldName(value);
}

/** A track's lead artist as a search seed (folded), or null for a placeholder. */
export function leadArtist(track: { artist: string }): string | null {
  return artistNames(track.artist)[0] ?? null;
}

/** Keeps the first copy of each song; a later one on another service is dropped. */
export function dedupeBySong<T extends { title: string; artist: string }>(tracks: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const track of tracks) {
    const key = songIdentity(track);
    if (key !== null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(track);
  }
  return out;
}

/** Recent listening counts more: this week fully, this month half, older a fifth. */
function recencyWeight(lastPlayed: number, now: number): number {
  const age = now - lastPlayed;
  if (age <= 7 * DAY_MS) return 1;
  if (age <= 30 * DAY_MS) return 0.5;
  return 0.2;
}

/**
 * The music side's seeds: the artists most listened to lately, most first, each
 * with their most played song so the lookup can leave that song out. Kept apart
 * from the weekly picks so the feed can grow its own taste later. Empty when too
 * little has been played; the caller then falls back to the library's artists.
 */
export function pickDiscoverSeeds(
  tracks: { id: string; title: string; artist: string }[],
  history: Record<string, { count: number; lastPlayed: number } | undefined>,
  now: number,
  limit = DISCOVER_SEED_LIMIT,
): DiscoverSeed[] {
  const byArtist = new Map<string, { artist: string; title: string; score: number; best: number }>();
  const listened = new Set<string>();
  for (const track of tracks) {
    const record = history[track.id];
    if (!record || record.count <= 0 || listened.has(track.id)) continue;
    listened.add(track.id);
    const lead = artistNames(track.artist)[0];
    if (!lead) continue;
    const weight = record.count * recencyWeight(record.lastPlayed, now);
    const entry = byArtist.get(lead);
    if (!entry) {
      byArtist.set(lead, { artist: track.artist.split(",")[0].trim(), title: track.title, score: weight, best: weight });
    } else {
      entry.score += weight;
      if (weight > entry.best) {
        entry.best = weight;
        entry.title = track.title;
      }
    }
  }
  if (listened.size < MIN_LISTENED_SONGS) return [];
  return [...byArtist.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ artist, title }) => ({ artist, title }));
}

/** The library's own artists, in order, for when nothing has been listened to yet. */
export function libraryArtistSeeds(
  tracks: { artist: string }[],
  limit = DISCOVER_SEED_LIMIT,
): DiscoverSeed[] {
  const seen = new Set<string>();
  const out: DiscoverSeed[] = [];
  for (const track of tracks) {
    const artist = track.artist?.trim();
    if (!artist) continue;
    const lead = artistNames(artist)[0];
    if (!lead || seen.has(lead)) continue;
    seen.add(lead);
    out.push({ artist, title: "" });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * The video side's seeds: mostly what the user actually watched (their channel,
 * or the title when the channel says nothing), the rest from music so a fresh
 * install still gets a feed. Deduped and capped at `limit`.
 */
export function pickVideoSeeds(
  history: VideoWatch[],
  music: DiscoverSeed[],
  limit = DISCOVER_SEED_LIMIT,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: string): void => {
    const clean = value.trim();
    if (!clean) return;
    const key = foldName(clean);
    if (key.length === 0 || PLACEHOLDER_ARTISTS.has(key) || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };

  const historyTarget = Math.max(1, Math.round(limit * VIDEO_HISTORY_SHARE));
  for (const watch of history) {
    if (out.length >= historyTarget) break;
    push(watch.artist || watch.title);
  }
  // Too few watched videos: the rest of the room goes to music.
  for (const seed of music) {
    if (out.length >= limit) break;
    push(seed.artist);
  }
  // Still short: watched titles fill what the channels could not.
  for (const watch of history) {
    if (out.length >= limit) break;
    push(watch.title);
  }
  return out.slice(0, limit);
}
