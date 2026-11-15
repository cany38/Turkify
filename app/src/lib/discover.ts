import type { ExternalTrack } from "./types";
import type { VideoWatch } from "./video-history";

/** A block of the Discover feed: two video rows, or two song rows. */
export interface DiscoverBlock {
  kind: "videos" | "songs";
  items: ExternalTrack[];
}

/** Splits `items` into blocks of `size`, the last one cut to whole rows of `row`. */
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
 * next page. Once nothing more is coming, one last round is drawn from what is
 * left, in whole rows, and the rest is dropped rather than turning the end of
 * the page into a run of one kind. A side the user switched off (empty) leaves
 * the other side laid out alone, in whole rows.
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
    return wholeRowBlocks(ready, size, row).map((block) => ({ kind, items: block }));
  }

  const blocks: DiscoverBlock[] = [];
  const rounds = Math.min(Math.floor(videos.length / videoSize), Math.floor(songs.length / songSize));
  for (let index = 0; index < rounds; index += 1) {
    blocks.push({ kind: "videos", items: videos.slice(index * videoSize, (index + 1) * videoSize) });
    blocks.push({ kind: "songs", items: songs.slice(index * songSize, (index + 1) * songSize) });
  }
  if (finished) {
    const lastVideos = wholeRowBlocks(videos.slice(rounds * videoSize, (rounds + 1) * videoSize), videoSize, videoRow)[0];
    const lastSongs = wholeRowBlocks(songs.slice(rounds * songSize, (rounds + 1) * songSize), songSize, songRow)[0];
    if (lastVideos) blocks.push({ kind: "videos", items: lastVideos });
    if (lastSongs) blocks.push({ kind: "songs", items: lastSongs });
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
/** The video side leans on what was watched; the rest is filled from music. */
const VIDEO_HISTORY_SHARE = 0.7;

const PLACEHOLDER_ARTISTS = new Set([
  "",
  "bilinmeyen sanatci",
  "unknown artist",
  "youtube",
  "various artists",
  "cesitli sanatcilar",
]);

function foldName(value: string): string {
  return value
    .toLocaleLowerCase("tr-TR")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** "A, B & C feat. D" -> the people on the track, folded for comparison. */
function artistNames(artist: string): string[] {
  return artist
    .split(/,|&|\/|;|\s+(?:feat\.?|ft\.?|featuring|x|ve|and|with)\s+/i)
    .map((name) => foldName(name.replace(/\s*-\s*topic\s*$/i, "").replace(/vevo\s*$/i, "")))
    .filter((name) => !PLACEHOLDER_ARTISTS.has(name));
}

/** Words that decorate an upload's title without naming a different song. */
const NOISE_WORD =
  "(?:official|audio|video|lyrics?|lyric|hd|hq|uhd|4k|8k|mv|visualizer|remaster(?:ed)?|topic|vevo|prod|explicit|music)";
/** Trailing decorations only, so a song actually called "Video Games" is safe. */
const TRAILING_NOISE = new RegExp(`(?:\\s+${NOISE_WORD})+\\s*$`, "i");

/** A title with its bracketed parts and trailing decorations dropped. */
function normalizeTitle(title: string): string {
  return foldName(title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ")).replace(TRAILING_NOISE, "").trim();
}

/**
 * One song's identity across services: its cleaned title and lead artist. A
 * YouTube upload's "Artist - Song" prefix is dropped when the channel already
 * names the artist, so the Spotify and YouTube copies of one song fold to the
 * same key. Null when there is no title to go on.
 */
export function songIdentity(track: { title: string; artist: string }): string | null {
  const artist = artistNames(track.artist)[0] ?? "";
  let title = normalizeTitle(track.title);
  if (artist && title.startsWith(`${artist} `)) title = title.slice(artist.length + 1);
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
    const key = foldName(artist);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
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
