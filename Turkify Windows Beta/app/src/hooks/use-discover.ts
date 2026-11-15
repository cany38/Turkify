"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { dedupeBySong, leadArtist, pickVideoSeeds, seedKey, songIdentity, type DiscoverSeed } from "../lib/discover";
import { fetchSimilarTracks } from "../lib/spotify-similar";
import type { ExternalTrack, SearchApiResponse, YoutubeKey } from "../lib/types";
import { loadVideoHistory } from "../lib/video-history";

export type DiscoverState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "few-listens" }
  | { status: "error"; error: string }
  | { status: "ready"; videos: ExternalTrack[]; songs: ExternalTrack[]; warnings: string[]; builtAt: number };

/** How many seeds each side is built from. */
const SEED_LIMIT = 6;
/** A trending item is dropped in every this many personal picks. */
const TRENDING_EVERY = 5;
/** Each music seed's similar list is asked for in full; the merge trims it. */
const SONG_ANSWER_SIZE = 30;
/** YouTube searches in flight at once; a burst of a dozen invites a bot check. */
const YOUTUBE_CONCURRENCY = 3;
/** Spotify lookups in flight at once; the opening build asks for several. */
const SPOTIFY_CONCURRENCY = 3;
/** New artists searched each time a side asks for more. */
const NEW_SEEDS_PER_LOAD = 3;
/** Of those, how many the song side also asks Spotify about. */
const SPOTIFY_SEEDS_PER_LOAD = 2;
/** Asking for more this many times in a row with nothing new ends that side. */
const MAX_EMPTY_LOADS = 3;
/** A side stops growing here, so a long session cannot grow the feed without bound. */
const MAX_FEED_ITEMS = 240;

/** Each YouTube seed's next page, by side: where the feed carries on from. */
export interface DiscoverPages {
  videos: Record<string, string>;
  songs: Record<string, string>;
}

export type DiscoverSide = keyof DiscoverPages;

const NO_PAGES: DiscoverPages = { videos: {}, songs: {} };

/**
 * The feed of this run of the app. Held in memory only: leaving Discover and
 * coming back keeps it as it was, closing the app drops it.
 */
interface SessionFeed {
  /** Sources, key state and seeds the feed was built from; a change rebuilds it. */
  key: string;
  videos: ExternalTrack[];
  songs: ExternalTrack[];
  warnings: string[];
  builtAt: number;
  pages: DiscoverPages;
  seeded: { videos: string[]; songs: string[] };
  exhausted: { videos: boolean; songs: boolean };
}

let session: SessionFeed | null = null;

/** An earlier build kept the feed for the day in storage; it is not read any more. */
const OLD_FEED_STORAGE_KEY = "turkify:discover-feed:v1";

function dropOldStoredFeed(): void {
  try {
    window.localStorage.removeItem(OLD_FEED_STORAGE_KEY);
  } catch {
    // Storage blocked: there is nothing stored to drop either.
  }
}

interface Options {
  /** The library and history have loaded; before that nothing is decided. */
  ready: boolean;
  /** Discover is on screen. Nothing is fetched for a pane nobody opened. */
  active: boolean;
  /** The artists the music side starts from; empty when there is too little history. */
  musicSeeds: DiscoverSeed[];
  /** The services left ticked in Discover. */
  sources: { youtube: boolean; spotify: boolean };
  youtubeKey: YoutubeKey | null;
}

function dedupe(tracks: ExternalTrack[]): ExternalTrack[] {
  const seen = new Set<string>();
  const out: ExternalTrack[] = [];
  for (const track of tracks) {
    if (seen.has(track.id)) continue;
    seen.add(track.id);
    out.push(track);
  }
  return out;
}

/** Two lists woven together, so a row shows both services rather than one. */
function interleave(first: ExternalTrack[], second: ExternalTrack[]): ExternalTrack[] {
  const out: ExternalTrack[] = [];
  const longest = Math.max(first.length, second.length);
  for (let index = 0; index < longest; index += 1) {
    if (first[index]) out.push(first[index]);
    if (second[index]) out.push(second[index]);
  }
  return out;
}

/**
 * Personal picks with a trending item dropped in every `every` rows, so the
 * feed keeps a fresh edge instead of echoing only what is already known. The
 * trend list is capped to the personal list's length, and a leftover (a short
 * personal list) lands in the middle rather than piling up at the end.
 */
function sprinkle(personal: ExternalTrack[], trending: ExternalTrack[], every: number): ExternalTrack[] {
  if (trending.length === 0) return personal;
  if (personal.length === 0) return trending;
  const picks = trending.slice(0, Math.max(1, Math.ceil(personal.length / every)));
  const out: ExternalTrack[] = [];
  let next = 0;
  for (let index = 0; index < personal.length; index += 1) {
    out.push(personal[index]);
    if ((index + 1) % every === 0 && next < picks.length) {
      out.push(picks[next]);
      next += 1;
    }
  }
  if (next < picks.length) {
    out.splice(Math.floor(out.length / 2), 0, ...picks.slice(next));
  }
  return out;
}

function flatten(answers: PromiseSettledResult<ExternalTrack[]>[]): ExternalTrack[] {
  return answers.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []));
}

/**
 * A short, non-technical note for the user; the raw reason only goes to the
 * console, so an HTTP status or a server's own wording never reaches the screen.
 */
function simplifyReason(raw: string): string {
  if (raw) console.warn("[discover]", raw);
  return "network";
}

function reasonOf(answer: PromiseRejectedResult): string {
  const reason: unknown = answer.reason;
  return simplifyReason(reason instanceof Error ? reason.message : String(reason));
}

/** Runs at most `limit` of the jobs at a time, in order. */
function limiter(limit: number): <T>(job: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T,>(job: () => Promise<T>): Promise<T> => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    running += 1;
    try {
      return await job();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}

interface YoutubePage {
  tracks: ExternalTrack[];
  /** The token for the seed's next page; null on its last page. */
  next: string | null;
}

/** One page of YouTube hits for a seed; throws so a failed seed is counted, not hidden. */
async function fetchYoutube(seed: string, apiKey: string, signal: AbortSignal, pageToken?: string): Promise<YoutubePage> {
  const headers: Record<string, string> = {};
  if (apiKey) headers["x-youtube-api-key"] = apiKey;
  const params = new URLSearchParams({ q: seed, sources: "youtube" });
  if (pageToken) params.set("youtubePageToken", pageToken);
  const res = await fetch(`/api/search?${params.toString()}`, { signal, headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const raw = await res.text();
  const data = raw ? (JSON.parse(raw) as SearchApiResponse) : { results: [] };
  const results = Array.isArray(data.results) ? data.results : [];
  // The search answers 200 with its reason when YouTube refused; an empty list
  // with a reason is a failure, not a seed with nothing to offer.
  if (results.length === 0 && "errors" in data && data.errors?.length) throw new Error(data.errors[0]);
  const next = "nextYoutubePageToken" in data && data.nextYoutubePageToken ? data.nextYoutubePageToken : null;
  return { tracks: results, next };
}

/** Each seed's next-page token from a round of answers, in seed order. */
function pagesOf(seeds: string[], answers: PromiseSettledResult<YoutubePage>[]): Record<string, string> {
  const out: Record<string, string> = {};
  answers.forEach((answer, index) => {
    if (answer.status === "fulfilled" && answer.value.next) out[seeds[index]] = answer.value.next;
  });
  return out;
}

function flattenPages(answers: PromiseSettledResult<YoutubePage>[]): ExternalTrack[] {
  return answers.flatMap((answer) => (answer.status === "fulfilled" ? answer.value.tracks : []));
}

/**
 * A seed's comparable form, folded the same way `leadArtist` folds a track's
 * artist, so a channel is not searched again under a slightly different name.
 */
function seedToken(value: string): string {
  return leadArtist({ artist: value }) ?? seedKey(value);
}

/**
 * New hits added to a side: nothing already on either side comes back, by id
 * or as another copy of the same song.
 */
function appendFresh(side: ExternalTrack[], other: ExternalTrack[], fresh: ExternalTrack[]): ExternalTrack[] {
  const ids = new Set([...side, ...other].map((track) => track.id));
  const songs = new Set(
    [...side, ...other].map((track) => songIdentity(track)).filter((key): key is string => key !== null),
  );
  const out = [...side];
  for (const track of fresh) {
    if (ids.has(track.id)) continue;
    const key = songIdentity(track);
    if (key !== null && songs.has(key)) continue;
    ids.add(track.id);
    if (key !== null) songs.add(key);
    out.push(track);
  }
  return out;
}

/** Spotify's similar tracks for one seed; a silent empty answer counts as a failure. */
async function fetchSpotifySongs(seed: DiscoverSeed, signal: AbortSignal): Promise<ExternalTrack[]> {
  const answer = await fetchSimilarTracks(seed.artist, seed.title, SONG_ANSWER_SIZE, signal);
  if (answer.error && answer.tracks.length === 0) throw new Error(answer.error);
  return answer.tracks;
}

/** The chart's list, sprinkled through the feed and filling a thin one. */
async function fetchTrending(kind: "music" | "general", apiKey: string, signal: AbortSignal): Promise<ExternalTrack[]> {
  const headers: Record<string, string> = {};
  if (apiKey) headers["x-youtube-api-key"] = apiKey;
  const res = await fetch(`/api/youtube/trending?kind=${kind}`, { signal, headers });
  const data = (await res.json().catch(() => ({}))) as { results?: unknown; error?: unknown };
  if (!res.ok) throw new Error(typeof data.error === "string" && data.error ? data.error : `HTTP ${res.status}`);
  return Array.isArray(data.results) ? (data.results as ExternalTrack[]) : [];
}

/**
 * Discover's feed. Songs come from the music recommendation (Spotify's similar
 * tracks) plus YouTube songs for the same artists, so the rows are not one
 * service only. Videos come from what the user actually watched, leaning on
 * their watch history. Trending is sprinkled through both sides.
 *
 * Nothing is fetched until Discover is opened. The feed then lives for this run
 * of the app: switching tabs keeps it, closing the app starts a new one. It
 * never ends: scrolling down asks each side for more, from its seeds' next
 * pages and from the feed's own artists not searched yet.
 */
export function useDiscover({ ready, active, musicSeeds, sources, youtubeKey }: Options): {
  state: DiscoverState;
  retry: () => void;
  /** Which sides can still carry on with more. */
  more: { videos: boolean; songs: boolean };
  loadingMore: boolean;
  /** Why the last attempt to carry on failed; scrolling waits for a retry. */
  moreError: string | null;
  loadMore: (side: DiscoverSide) => void;
} {
  const [state, setState] = useState<DiscoverState>({ status: "idle" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [exhausted, setExhausted] = useState({ videos: false, songs: false });
  const [attempt, setAttempt] = useState(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
  const pagesRef = useRef<DiscoverPages>(NO_PAGES);
  const seededRef = useRef<{ videos: Set<string>; songs: Set<string> }>({ videos: new Set(), songs: new Set() });
  const emptyLoadsRef = useRef({ videos: 0, songs: 0 });
  const moreAbortRef = useRef<AbortController | null>(null);
  /** The build in flight, kept so a hidden pane's work is not thrown away. */
  const buildRef = useRef<{ key: string; controller: AbortController } | null>(null);
  const buildingRef = useRef(false);
  const seedsRef = useRef(musicSeeds);
  seedsRef.current = musicSeeds;
  const keyRef = useRef("");
  keyRef.current = youtubeKey?.apiKey ?? "";
  /** Set by the retry button: the feed of this run is built anew. */
  const forceRef = useRef(false);

  const sourceKey = `${sources.spotify ? "s" : ""}${sources.youtube ? "y" : ""}`;
  const apiKey = youtubeKey?.apiKey ?? "";
  // The feed is keyed by the sources, whether a key is present, and the seed
  // artists: a feed built before the key or the library arrived must not stay
  // on screen. Sorted, so a mere reorder of the seeds does not rebuild it.
  const seedSignature = [...new Set(musicSeeds.map((seed) => seed.artist.trim().toLowerCase()))].sort().join("|");
  const feedKey = `${sourceKey}|${apiKey ? "k" : "n"}|${seedSignature}`;

  useEffect(() => {
    // A pane nobody is looking at still cancels the page it was fetching.
    moreAbortRef.current?.abort();
    moreAbortRef.current = null;
    setLoadingMore(false);
    setMoreError(null);
    if (!ready || !active) return;
    const wantSongs = sources.spotify || sources.youtube;
    const wantVideos = sources.youtube;
    dropOldStoredFeed();

    const force = forceRef.current;
    forceRef.current = false;
    const kept = !force && session?.key === feedKey ? session : null;
    if (kept) {
      pagesRef.current = kept.pages;
      seededRef.current = { videos: new Set(kept.seeded.videos), songs: new Set(kept.seeded.songs) };
      emptyLoadsRef.current = { videos: 0, songs: 0 };
      setExhausted(kept.exhausted);
      setState({ status: "ready", videos: kept.videos, songs: kept.songs, warnings: kept.warnings, builtAt: kept.builtAt });
      return;
    }

    // A build for this same feed is already running (the pane was hidden and
    // came back): let it finish instead of asking for everything again.
    const running = buildRef.current;
    if (!force && running && running.key === feedKey && !running.controller.signal.aborted) return;
    running?.controller.abort();
    buildRef.current = null;
    buildingRef.current = false;

    session = null;
    pagesRef.current = NO_PAGES;
    seededRef.current = { videos: new Set(), songs: new Set() };
    emptyLoadsRef.current = { videos: 0, songs: 0 };
    setExhausted({ videos: !wantVideos, songs: !wantSongs });
    if (!wantSongs && !wantVideos) {
      setState({ status: "ready", videos: [], songs: [], warnings: [], builtAt: Date.now() });
      return;
    }

    const music = seedsRef.current.slice(0, SEED_LIMIT);
    const videoSeeds = pickVideoSeeds(loadVideoHistory(), music, SEED_LIMIT);
    // No library and nothing watched: there is no taste to build a feed from,
    // so say so rather than showing an empty or trend-only page.
    if (music.length === 0 && videoSeeds.length === 0) {
      setState({ status: "few-listens" });
      return;
    }

    const wantSpotifySongs = wantSongs && sources.spotify && music.length > 0;
    const wantYoutubeSongs = wantSongs && sources.youtube && music.length > 0;
    const wantPersonalVideos = wantVideos && videoSeeds.length > 0;

    const controller = new AbortController();
    const { signal } = controller;
    const key = keyRef.current;
    const builtAt = Date.now();
    const youtubeTurn = limiter(YOUTUBE_CONCURRENCY);
    const spotifyTurn = limiter(SPOTIFY_CONCURRENCY);
    buildRef.current = { key: feedKey, controller };
    buildingRef.current = true;
    setState({ status: "loading" });
    void (async () => {
      const spotifyJobs = wantSpotifySongs ? music.map((seed) => spotifyTurn(() => fetchSpotifySongs(seed, signal))) : [];
      const youtubeSongSeeds = wantYoutubeSongs ? music.map((seed) => seed.artist) : [];
      const youtubeSongJobs = youtubeSongSeeds.map((seed) => youtubeTurn(() => fetchYoutube(seed, key, signal)));
      const videoSeedList = wantPersonalVideos ? videoSeeds : [];
      const videoJobs = videoSeedList.map((seed) => youtubeTurn(() => fetchYoutube(seed, key, signal)));
      // Trending is YouTube's chart: with YouTube switched off it is not fetched,
      // so a closed source never shows up in the feed.
      const trendingSongJobs = wantSongs && sources.youtube ? [youtubeTurn(() => fetchTrending("music", key, signal))] : [];
      const trendingVideoJobs = wantVideos ? [youtubeTurn(() => fetchTrending("general", key, signal))] : [];

      let spotifyAnswers: PromiseSettledResult<ExternalTrack[]>[] = [];
      let youtubeSongAnswers: PromiseSettledResult<YoutubePage>[] = [];
      let videoAnswers: PromiseSettledResult<YoutubePage>[] = [];
      let trendingSongAnswers: PromiseSettledResult<ExternalTrack[]>[] = [];
      let trendingVideoAnswers: PromiseSettledResult<ExternalTrack[]>[] = [];

      const build = (): { videos: ExternalTrack[]; songs: ExternalTrack[]; warnings: string[] } => {
        const spotifySongs = dedupe(flatten(spotifyAnswers));
        const youtubeSongs = dedupe(flattenPages(youtubeSongAnswers)).filter((track) => !track.podcast);
        const trendingSongs = dedupe(flatten(trendingSongAnswers));
        // Personal picks are deduped before the trend is sprinkled in, so the
        // cadence is not thinned out by copies the trend repeats.
        const personalSongs = dedupeBySong(interleave(spotifySongs, youtubeSongs));
        const personalSongKeys = new Set(
          personalSongs.map((track) => songIdentity(track)).filter((value): value is string => value !== null),
        );
        const freshTrendSongs = trendingSongs.filter((track) => {
          const song = songIdentity(track);
          return song === null || !personalSongKeys.has(song);
        });
        // One song, one row: a song already offered by Spotify is not repeated
        // from YouTube, and vice versa.
        const songs = dedupeBySong(sprinkle(personalSongs, freshTrendSongs, TRENDING_EVERY));

        const songKeys = new Set(
          songs.map((track) => songIdentity(track)).filter((value): value is string => value !== null),
        );
        const personalVideos = dedupeBySong(flattenPages(videoAnswers));
        const personalVideoKeys = new Set(
          personalVideos.map((track) => songIdentity(track)).filter((value): value is string => value !== null),
        );
        const freshTrendVideos = dedupe(flatten(trendingVideoAnswers)).filter((track) => {
          const song = songIdentity(track);
          return song === null || !personalVideoKeys.has(song);
        });
        const videos = dedupeBySong(sprinkle(personalVideos, freshTrendVideos, TRENDING_EVERY)).filter((track) => {
          const song = songIdentity(track);
          return song === null || !songKeys.has(song);
        });

        const rejected = [
          ...(spotifyAnswers as PromiseSettledResult<unknown>[]),
          ...youtubeSongAnswers,
          ...videoAnswers,
          ...trendingSongAnswers,
          ...trendingVideoAnswers,
        ].filter((answer): answer is PromiseRejectedResult => answer.status === "rejected");
        // Every failure is named on screen: with nothing to show it is the whole
        // answer, otherwise a line above the feed.
        const warnings = [...new Set(rejected.map(reasonOf).filter(Boolean))];
        return { videos, songs, warnings };
      };

      // Show what has arrived as soon as anything has: a slow request no longer
      // holds the whole page on the skeleton.
      let published = false;
      const publishPartial = (): void => {
        if (signal.aborted || published) return;
        const { videos, songs, warnings } = build();
        if (videos.length === 0 && songs.length === 0) return;
        published = true;
        setState({ status: "ready", videos, songs, warnings, builtAt });
      };

      await Promise.all([
        Promise.allSettled(spotifyJobs).then((value) => {
          spotifyAnswers = value;
          publishPartial();
        }),
        Promise.allSettled(youtubeSongJobs).then((value) => {
          youtubeSongAnswers = value;
          publishPartial();
        }),
        Promise.allSettled(videoJobs).then((value) => {
          videoAnswers = value;
          publishPartial();
        }),
        Promise.allSettled(trendingSongJobs).then((value) => {
          trendingSongAnswers = value;
          publishPartial();
        }),
        Promise.allSettled(trendingVideoJobs).then((value) => {
          trendingVideoAnswers = value;
          publishPartial();
        }),
      ]);
      if (signal.aborted) return;

      const { videos, songs, warnings } = build();
      if (videos.length === 0 && songs.length === 0 && warnings.length > 0) {
        setState({ status: "error", error: warnings.join(" · ") });
        return;
      }

      pagesRef.current = {
        videos: pagesOf(videoSeedList, videoAnswers),
        songs: pagesOf(youtubeSongSeeds, youtubeSongAnswers),
      };
      seededRef.current = {
        videos: new Set(videoSeedList.map(seedToken)),
        songs: new Set([...youtubeSongSeeds, ...music.map((seed) => seed.artist)].map(seedToken)),
      };
      session = {
        key: feedKey,
        videos,
        songs,
        warnings,
        builtAt,
        pages: pagesRef.current,
        seeded: { videos: [...seededRef.current.videos], songs: [...seededRef.current.songs] },
        exhausted: { videos: !wantVideos, songs: !wantSongs },
      };
      setState({ status: "ready", videos, songs, warnings, builtAt });
    })()
      .catch((err: unknown) => {
        if (signal.aborted) return;
        setState({ status: "error", error: simplifyReason(err instanceof Error ? err.message : String(err)) });
      })
      .finally(() => {
        if (buildRef.current?.controller === controller) {
          buildRef.current = null;
          buildingRef.current = false;
        }
      });
  }, [ready, active, feedKey, sources.spotify, sources.youtube, attempt]);

  /**
   * More for one side, added to the feed when the end of the page comes near
   * and that side is the one short of a whole round: every YouTube seed's next
   * page, plus a few of the feed's own artists not searched yet (on the song
   * side also through Spotify's similar tracks). That way the feed keeps
   * going down for as long as anyone scrolls.
   */
  const loadMore = useCallback((side: DiscoverSide) => {
    const current = stateRef.current;
    if (current.status !== "ready" || moreAbortRef.current || buildingRef.current) return;
    const sideItems = side === "videos" ? current.videos : current.songs;
    if (sideItems.length >= MAX_FEED_ITEMS) {
      setExhausted((previous) => ({ ...previous, [side]: true }));
      if (session) session.exhausted = { ...session.exhausted, [side]: true };
      return;
    }
    const wanted = sourcesRef.current;
    const seeded = seededRef.current[side];
    const pool = side === "videos" ? [...current.videos, ...current.songs] : [...current.songs, ...current.videos];
    const newSeeds: string[] = [];
    for (const track of pool) {
      if (newSeeds.length >= NEW_SEEDS_PER_LOAD) break;
      const artist = leadArtist(track);
      if (!artist || seeded.has(artist) || newSeeds.includes(artist)) continue;
      newSeeds.push(artist);
    }
    const youtubeEntries: [string, string][] = wanted.youtube
      ? [...Object.entries(pagesRef.current[side]), ...newSeeds.map((seed): [string, string] => [seed, ""])]
      : [];
    const spotifySeeds = side === "songs" && wanted.spotify ? newSeeds.slice(0, SPOTIFY_SEEDS_PER_LOAD) : [];
    if (youtubeEntries.length === 0 && spotifySeeds.length === 0) {
      setExhausted((previous) => ({ ...previous, [side]: true }));
      if (session) session.exhausted = { ...session.exhausted, [side]: true };
      return;
    }

    const controller = new AbortController();
    moreAbortRef.current = controller;
    const apiKey = keyRef.current;
    const turn = limiter(YOUTUBE_CONCURRENCY);
    const spotifyTurn = limiter(SPOTIFY_CONCURRENCY);
    setLoadingMore(true);
    setMoreError(null);
    void Promise.all([
      Promise.allSettled(
        youtubeEntries.map(([seed, token]) => turn(() => fetchYoutube(seed, apiKey, controller.signal, token || undefined))),
      ),
      Promise.allSettled(
        spotifySeeds.map((artist) => spotifyTurn(() => fetchSpotifySongs({ artist, title: "" }, controller.signal))),
      ),
    ])
      .then(([youtubeAnswers, spotifyAnswers]) => {
        if (controller.signal.aborted) return;
        const nextPages: DiscoverPages = {
          ...pagesRef.current,
          [side]: pagesOf(
            youtubeEntries.map(([seed]) => seed),
            youtubeAnswers,
          ),
        };
        pagesRef.current = nextPages;
        for (const seed of newSeeds) seeded.add(seed);

        const youtubeFresh = flattenPages(youtubeAnswers).filter((track) => side === "videos" || !track.podcast);
        const fresh = side === "songs" ? interleave(dedupe(flatten(spotifyAnswers)), youtubeFresh) : youtubeFresh;
        const failures = [
          ...(youtubeAnswers as PromiseSettledResult<unknown>[]),
          ...spotifyAnswers,
        ]
          .filter((answer): answer is PromiseRejectedResult => answer.status === "rejected")
          .map(reasonOf)
          .filter(Boolean);

        const latest = stateRef.current;
        if (latest.status !== "ready") return;
        const videos = side === "videos" ? appendFresh(latest.videos, latest.songs, fresh) : latest.videos;
        const songs = side === "songs" ? appendFresh(latest.songs, latest.videos, fresh) : latest.songs;
        const added = (side === "videos" ? videos.length - latest.videos.length : songs.length - latest.songs.length) > 0;

        if (!added && failures.length > 0) {
          // Nothing came and something refused: say why and wait for a retry,
          // instead of asking again on every scroll.
          setMoreError([...new Set(failures)].join(" · "));
        } else if (!added) {
          emptyLoadsRef.current[side] += 1;
          if (emptyLoadsRef.current[side] >= MAX_EMPTY_LOADS) {
            setExhausted((previous) => ({ ...previous, [side]: true }));
            if (session) session.exhausted = { ...session.exhausted, [side]: true };
          }
        } else {
          emptyLoadsRef.current[side] = 0;
        }

        if (session) {
          session.videos = videos;
          session.songs = songs;
          session.pages = nextPages;
          session.seeded = { videos: [...seededRef.current.videos], songs: [...seededRef.current.songs] };
        }
        if (added) setState({ ...latest, videos, songs });
      })
      .finally(() => {
        if (moreAbortRef.current === controller) {
          moreAbortRef.current = null;
          setLoadingMore(false);
        }
      });
  }, []);

  useEffect(
    () => () => {
      moreAbortRef.current?.abort();
      buildRef.current?.controller.abort();
    },
    [],
  );

  return {
    state,
    more: { videos: !exhausted.videos, songs: !exhausted.songs },
    loadingMore,
    moreError,
    loadMore,
    retry: () => {
      forceRef.current = true;
      setAttempt((value) => value + 1);
    },
  };
}
