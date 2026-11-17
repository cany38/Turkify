import type { ListeningHistory } from "./listening-history";
import { excludeLibrarySongs, type SongLike } from "./smart-queue";
import type { ExternalTrack } from "./types";

// v2: liked and listed songs joined the name check; v1 lists may hold them.
export const WEEKLY_PICKS_KEY = "turkify:weekly-picks:v2";
export const WEEKLY_PICK_COUNT = 8;
/** Songs from artists already in the library; the rest are new names. */
const KNOWN_ARTIST_SLOTS = 3;
const PER_ARTIST = 2;
/** Artists the picks are drawn from. */
export const WEEKLY_SEED_COUNT = 4;
/** Fewer listened songs than this and there is too little to go on. */
const MIN_LISTENED_SONGS = 3;
/** Picks from this many past weeks are not offered again. */
const REMEMBERED_WEEKS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Local midnight that opens the week: Sunday night turning into Monday. */
export function weekStart(now: Date): Date {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // getDay(): Sunday 0, Monday 1.
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return start;
}

export function weekKey(now: Date): string {
  const start = weekStart(now);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
}

export function nextWeekStart(now: Date): Date {
  const next = weekStart(now);
  next.setDate(next.getDate() + 7);
  return next;
}

function foldName(value: string): string {
  return value
    .toLocaleLowerCase("tr-TR")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ı/g, "i")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const PLACEHOLDER_ARTISTS = new Set(["", "bilinmeyen sanatci", "unknown artist", "youtube", "various artists", "cesitli sanatcilar"]);

/** "A, B & C feat. D" -> the people on the track, folded for comparison. */
function artistNames(artist: string): string[] {
  return artist
    .split(/,|&|\/|;|\s+(?:feat\.?|ft\.?|featuring|x|ve|and|with)\s+/i)
    .map((name) => foldName(name.replace(/\s*-\s*topic\s*$/i, "").replace(/vevo\s*$/i, "")))
    .filter((name) => !PLACEHOLDER_ARTISTS.has(name));
}

/**
 * A seed artist as people know it: a YouTube channel's " - Topic", "VEVO"
 * or "Official" tail is the channel's, not the artist's name.
 */
export function seedDisplayName(artist: string): string {
  const cleaned = artist
    .trim()
    .replace(/\s*-\s*topic$/i, "")
    .replace(/\s*vevo$/i, "")
    .replace(/\s+(?:official|resmi)(?:\s+(?:channel|kanal[ıi]?))?$/i, "")
    .trim();
  return cleaned || artist.trim();
}

export interface WeeklySeed {
  /** The artist as the library writes it; this name goes to the lookup. */
  artist: string;
  /** Their most played song, which the lookup leaves out of its answer. */
  title: string;
}

interface SeedTrack {
  id: string;
  title: string;
  artist: string;
}

/**
 * Recent listening counts more: a song played this week weighs fully, one
 * from this month half, anything older a fifth.
 */
function recencyWeight(lastPlayed: number, now: number): number {
  const age = now - lastPlayed;
  if (age <= 7 * DAY_MS) return 1;
  if (age <= 30 * DAY_MS) return 0.5;
  return 0.2;
}

/**
 * The artists this week's picks start from, most listened first. Empty when
 * fewer than three songs have been listened to, since a single song says
 * little about someone's taste.
 */
export function pickWeeklySeeds(
  tracks: SeedTrack[],
  history: ListeningHistory,
  now: number,
  limit = WEEKLY_SEED_COUNT,
): WeeklySeed[] {
  const byArtist = new Map<string, { artist: string; score: number; title: string; best: number }>();
  const listened = new Set<string>();
  for (const track of tracks) {
    const record = history[track.id];
    if (!record || record.count <= 0 || listened.has(track.id)) continue;
    // Counted before the artist check: the threshold is about listened songs,
    // and a missing artist tag must not hide a song that was heard.
    listened.add(track.id);
    const lead = artistNames(track.artist)[0];
    if (!lead) continue;
    const weight = record.count * recencyWeight(record.lastPlayed, now);
    const entry = byArtist.get(lead);
    if (!entry) {
      byArtist.set(lead, { artist: track.artist.split(",")[0].trim(), score: weight, title: track.title, best: weight });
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

/** Small seeded generator, so a week's order is the same every time it is built. */
function seededRandom(seed: string): () => number {
  let state = 2166136261;
  for (const char of seed) state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Eight songs from the seeds' answers: nothing already in the library or
 * offered in the last two weeks, at most two by one artist, and up to three
 * by artists the library already has so most of the list is new names. The
 * answers are taken in turns so one seed cannot fill the list; the week key
 * fixes the final order.
 */
export function composeWeeklyPicks(
  answers: ExternalTrack[][],
  library: SongLike[],
  previous: SongLike[],
  week: string,
  count = WEEKLY_PICK_COUNT,
): ExternalTrack[] {
  const libraryArtists = new Set(library.flatMap((track) => artistNames(track.artist)));
  const longest = Math.max(0, ...answers.map((answer) => answer.length));
  const turns: ExternalTrack[] = [];
  for (let index = 0; index < longest; index += 1) {
    for (const answer of answers) {
      if (answer[index]) turns.push(answer[index]);
    }
  }
  const candidates = excludeLibrarySongs(turns, [...library, ...previous]);

  const picked: ExternalTrack[] = [];
  const perArtist = new Map<string, number>();
  let known = 0;
  const take = (track: ExternalTrack, knownSlots: number): boolean => {
    if (picked.includes(track)) return false;
    const names = artistNames(track.artist);
    const lead = names[0] ?? foldName(track.artist);
    if ((perArtist.get(lead) ?? 0) >= PER_ARTIST) return false;
    const isKnown = names.some((name) => libraryArtists.has(name));
    if (isKnown && known >= knownSlots) return false;
    picked.push(track);
    perArtist.set(lead, (perArtist.get(lead) ?? 0) + 1);
    if (isKnown) known += 1;
    return true;
  };
  for (const track of candidates) {
    if (picked.length >= count) break;
    take(track, KNOWN_ARTIST_SLOTS);
  }
  // Too few new names: known artists may fill the rest.
  for (const track of candidates) {
    if (picked.length >= count) break;
    take(track, count);
  }

  const random = seededRandom(week);
  for (let index = picked.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [picked[index], picked[swap]] = [picked[swap], picked[index]];
  }
  return picked;
}

export interface StoredWeeklyPicks {
  week: string;
  seeds: string[];
  tracks: ExternalTrack[];
  /** Earlier weeks' picks, newest first, kept so they are not offered again. */
  past: { week: string; songs: SongLike[] }[];
}

function isExternalTrack(value: unknown): value is ExternalTrack {
  if (typeof value !== "object" || value === null) return false;
  const track = value as Record<string, unknown>;
  return typeof track.id === "string" && typeof track.title === "string" &&
    typeof track.artist === "string" && (track.source === "spotify" || track.source === "youtube");
}

export function loadWeeklyPicks(): StoredWeeklyPicks | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = JSON.parse(window.localStorage.getItem(WEEKLY_PICKS_KEY) ?? "null") as Partial<StoredWeeklyPicks> | null;
    if (!raw || typeof raw.week !== "string" || !Array.isArray(raw.tracks)) return null;
    return {
      week: raw.week,
      seeds: Array.isArray(raw.seeds) ? raw.seeds.filter((seed): seed is string => typeof seed === "string") : [],
      tracks: raw.tracks.filter(isExternalTrack),
      past: Array.isArray(raw.past)
        ? raw.past.filter(
            (entry) =>
              typeof entry?.week === "string" &&
              Array.isArray(entry.songs) &&
              entry.songs.every((song) => typeof song?.title === "string" && typeof song?.artist === "string"),
          )
        : [],
    };
  } catch {
    return null;
  }
}

/** The new week replaces the old one, which moves into the remembered past. */
export function nextStoredWeeklyPicks(
  previous: StoredWeeklyPicks | null,
  week: string,
  seeds: string[],
  tracks: ExternalTrack[],
): StoredWeeklyPicks {
  const past = previous && previous.week !== week
    ? [{ week: previous.week, songs: previous.tracks.map(({ title, artist }) => ({ title, artist })) }, ...previous.past]
    : previous?.past ?? [];
  return { week, seeds, tracks, past: past.slice(0, REMEMBERED_WEEKS) };
}

export function saveWeeklyPicks(value: StoredWeeklyPicks): void {
  try {
    window.localStorage.setItem(WEEKLY_PICKS_KEY, JSON.stringify(value));
  } catch {
    // Storage full or blocked: the picks stay for this session only.
  }
}

/**
 * Songs `week` must not offer again: the two weeks before it. When the
 * stored list is an earlier week, that list is the week just gone and counts
 * first; `past` alone would skip it and let last week's picks straight back.
 */
export function rememberedWeeklySongs(stored: StoredWeeklyPicks | null, week: string): SongLike[] {
  if (!stored) return [];
  const weeks = stored.week === week
    ? stored.past
    : [{ week: stored.week, songs: stored.tracks.map(({ title, artist }) => ({ title, artist })) }, ...stored.past];
  return weeks.slice(0, REMEMBERED_WEEKS).flatMap((entry) => entry.songs);
}
