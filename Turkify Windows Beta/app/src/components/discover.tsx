"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { formatDuration } from "../data/tracks";
import { useFormatInfo } from "../hooks/use-format-info";
import type { DownloadState } from "../hooks/use-download";
import type { DiscoverSide, DiscoverState } from "../hooks/use-discover";
import type { AudioFormat } from "../lib/audio-format";
import { buildDiscoverBlocks, type DiscoverBlock } from "../lib/discover";
import { decodeHtmlEntities } from "../lib/html-entities";
import type { ExternalTrack } from "../lib/types";
import { CheckIcon, DownloadIcon, HeartIcon, PauseIcon, PlayIcon, SpotifyLogo, YoutubeLogo } from "./icons";
import { useI18n } from "./locale-provider";
import { TrackCover } from "./track-cover";

/** The row sizes the layout is defined at: phones are half as wide. */
const WIDE_QUERY = "(min-width: 768px)";
function subscribeWide(onChange: () => void): () => void {
  const query = window.matchMedia(WIDE_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}
function wideSnapshot(): boolean {
  return window.matchMedia(WIDE_QUERY).matches;
}
function wideServerSnapshot(): boolean {
  return true;
}

/**
 * Blocks drawn at first, and added each time the end comes near. A phone
 * drawing the whole feed at once (a few hundred cards) stuttered on the way in.
 */
const BLOCKS_PER_STEP = 4;
/** How far down each feed was drawn, so coming back to Discover lands on the same feed. */
const shownByFeed = new Map<number, number>();

interface DiscoverProps {
  state: DiscoverState;
  /** Builds the feed anew, past the day's stored copy. */
  onRetry: () => void;
  onPlay: (track: ExternalTrack) => void;
  /** The playing song's id, matched against the feed. */
  playingId: string | null;
  isPlaying: boolean;
  /** The codec songs are probed at, shown on their badge. */
  audioFormat: AudioFormat;
  likedIds?: string[];
  onToggleLike?: (track: ExternalTrack) => void;
  /** Downloaded search ids; the button greys out from here. */
  downloadedIds?: string[];
  downloadStates?: Record<string, DownloadState>;
  /** Access mode may switch downloads off entirely. */
  downloadsEnabled?: boolean;
  onDownload?: (track: ExternalTrack) => void;
  /** Which sides can still carry on with another page. */
  more?: { videos: boolean; songs: boolean };
  loadingMore?: boolean;
  /** Why carrying on failed; the feed waits for a retry instead of asking again on every scroll. */
  moreError?: string | null;
  onLoadMore?: (side: DiscoverSide) => void;
}

/** The little chip a card wears on its cover: the service's mark, and for a
 *  song the codec it streams at. A video carries the mark alone. */
function SourceBadge({
  source,
  children,
}: {
  source: "youtube" | "spotify";
  children?: ReactNode;
}) {
  return (
    <span className="pointer-events-none absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded-full bg-black/80 px-1.5 py-0.5 text-[10px] font-bold text-white">
      {source === "youtube" ? <YoutubeLogo className="h-3 w-3" /> : <SpotifyLogo className="h-3 w-3" />}
      {children}
    </span>
  );
}

// No backdrop blur: on a phone every blurred chip is its own costly layer, and
// a feed holds hundreds of them.
const ACTION_BUTTON =
  "flex h-9 w-9 items-center justify-center rounded-full bg-black/70 text-white transition-colors hover:bg-white/25 focus-visible:outline-2 focus-visible:outline-[#1DB954]";
/** Shown on hover with a mouse; a touch screen has no hover, so it always shows. */
const HOVER_REVEAL = "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100";

interface CardProps {
  track: ExternalTrack;
  kind: "video" | "song";
  playing: boolean;
  /** The probed codec, e.g. "OPUS 128k"; absent while it is still unknown. */
  codec: string | null;
  liked: boolean;
  downloaded: boolean;
  downloadState?: DownloadState;
  canLike: boolean;
  canDownload: boolean;
  onPlay: (track: ExternalTrack) => void;
  onToggleLike: (track: ExternalTrack) => void;
  onDownload: (track: ExternalTrack) => void;
  likeLabel: string;
  unlikeLabel: string;
  downloadLabel: string;
  downloadDoneLabel: string;
}

/**
 * One card. Memoized: the page redraws on every tick of the playing song, and
 * only the card whose own props changed may redraw with it.
 */
const DiscoverCard = memo(function DiscoverCard({
  track,
  kind,
  playing,
  codec,
  liked,
  downloaded,
  downloadState,
  canLike,
  canDownload,
  onPlay,
  onToggleLike,
  onDownload,
  likeLabel,
  unlikeLabel,
  downloadLabel,
  downloadDoneLabel,
}: CardProps) {
  const video = kind === "video";
  const title = decodeHtmlEntities(track.title) || "—";
  const artist = decodeHtmlEntities(track.artist);
  const done = downloaded || downloadState?.stage === "done";
  const downloading = downloadState?.stage === "downloading";
  const failed = downloadState?.stage === "error";
  const shape = video ? "aspect-video" : "aspect-square";
  return (
    <div className="group relative min-w-0">
      <button
        type="button"
        onClick={() => onPlay(track)}
        title={`${title}${artist ? ` · ${artist}` : ""}`}
        className="flex w-full min-w-0 flex-col gap-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
      >
        <span className={`relative block ${shape} w-full overflow-hidden rounded-lg`}>
          <TrackCover src={track.cover} fallbackSrc={track.fallbackCover} className={`${shape} w-full rounded-lg`} />
          <SourceBadge source={video ? "youtube" : track.source}>
            {!video && codec && <span className="tabular-nums">{codec}</span>}
          </SourceBadge>
          {video && track.duration > 0 && (
            <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-white">
              {formatDuration(track.duration)}
            </span>
          )}
          <span
            className={`pointer-events-none absolute inset-0 flex items-center justify-center bg-black/40 transition-opacity ${
              playing ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
            }`}
          >
            <span className="pointer-events-auto flex h-11 w-11 items-center justify-center rounded-full bg-black/70 text-white transition-colors hover:bg-white/25">
              {playing ? <PauseIcon className="h-5 w-5" /> : <PlayIcon className="h-5 w-5" />}
            </span>
          </span>
        </span>
        <span className={`${video ? "line-clamp-2 leading-snug" : "truncate"} text-sm font-semibold text-white`}>{title}</span>
        {artist && <span className="truncate text-xs text-[#B3B3B3]">{artist}</span>}
      </button>
      <div className="absolute right-1.5 top-1.5 flex items-center gap-1.5">
        {canDownload && (
          <button
            type="button"
            onClick={() => onDownload(track)}
            disabled={done || downloading}
            aria-label={done ? downloadDoneLabel : downloadLabel}
            title={done ? downloadDoneLabel : downloadLabel}
            className={`${ACTION_BUTTON} ${done ? "text-[#1DB954]" : failed ? "text-[#FF6B6B]" : ""} ${
              downloading ? "opacity-100" : HOVER_REVEAL
            }`}
          >
            {done ? (
              <CheckIcon className="h-[18px] w-[18px]" />
            ) : downloading ? (
              <span className="text-[10px] font-bold tabular-nums">{downloadState?.percent ?? 0}%</span>
            ) : (
              <DownloadIcon className="h-[18px] w-[18px]" />
            )}
          </button>
        )}
        {canLike && (
          <button
            type="button"
            onClick={() => onToggleLike(track)}
            aria-pressed={liked}
            aria-label={liked ? unlikeLabel : likeLabel}
            title={liked ? unlikeLabel : likeLabel}
            className={`${ACTION_BUTTON} ${liked ? "text-[#FF5A79] opacity-100" : HOVER_REVEAL}`}
          >
            <HeartIcon className="h-[18px] w-[18px]" filled={liked} />
          </button>
        )}
      </div>
    </div>
  );
});

/** The same footprint as the real feed, so nothing jumps when it arrives. */
function SkeletonFeed({ wide }: { wide: boolean }) {
  const videoCols = wide ? 4 : 2;
  const songCols = wide ? 6 : 3;
  return (
    <div aria-hidden="true" className="flex flex-col gap-5">
      {[0, 1].map((row) => (
        <ul key={`v${row}`} className={`grid gap-x-3 gap-y-5 ${wide ? "grid-cols-4" : "grid-cols-2"}`}>
          {Array.from({ length: videoCols }, (_, index) => (
            <li key={index} className="flex min-w-0 flex-col gap-2">
              <span className="aspect-video w-full animate-pulse rounded-lg bg-[#282828]" />
              <span className="h-3.5 w-4/5 animate-pulse rounded bg-[#282828]" />
              <span className="h-3 w-1/2 animate-pulse rounded bg-[#202020]" />
            </li>
          ))}
        </ul>
      ))}
      {[0, 1].map((row) => (
        <ul key={`s${row}`} className={`grid gap-x-3 gap-y-5 ${wide ? "grid-cols-6" : "grid-cols-3"}`}>
          {Array.from({ length: songCols }, (_, index) => (
            <li key={index} className="flex min-w-0 flex-col gap-2">
              <span className="aspect-square w-full animate-pulse rounded-lg bg-[#282828]" />
              <span className="h-3.5 w-4/5 animate-pulse rounded bg-[#282828]" />
              <span className="h-3 w-1/2 animate-pulse rounded bg-[#202020]" />
            </li>
          ))}
        </ul>
      ))}
    </div>
  );
}

function codecLabel(info: { codec: string; bitrate: number | null } | null | undefined): string | null {
  if (!info) return null;
  const name = info.codec.split(".")[0]?.toUpperCase() ?? "";
  if (!name) return null;
  return info.bitrate ? `${name} ${info.bitrate}k` : name;
}

/** Calls the latest handler through a callback whose identity never changes. */
function useStableHandler(handler: ((track: ExternalTrack) => void) | undefined): (track: ExternalTrack) => void {
  const ref = useRef(handler);
  useLayoutEffect(() => {
    ref.current = handler;
  });
  return useCallback((track: ExternalTrack) => ref.current?.(track), []);
}

interface FeedProps extends Omit<DiscoverProps, "state" | "onRetry"> {
  builtAt: number;
  videos: ExternalTrack[];
  songs: ExternalTrack[];
  warnings: string[];
  wide: boolean;
}

/**
 * The ready feed, drawn a few blocks at a time: more are added as the end of
 * the page comes near. Codec badges are probed only for the songs drawn.
 */
function Feed({
  videos,
  songs,
  warnings,
  wide,
  builtAt,
  onPlay,
  playingId,
  isPlaying,
  audioFormat,
  likedIds = [],
  onToggleLike,
  downloadedIds = [],
  downloadStates = {},
  downloadsEnabled = true,
  onDownload,
  more = { videos: false, songs: false },
  loadingMore = false,
  moreError = null,
  onLoadMore,
}: FeedProps) {
  const { t } = useI18n();
  const videosPerRow = wide ? 4 : 2;
  const songsPerRow = wide ? 6 : 3;
  // The side that runs out of whole rounds first is the one asked for more.
  const short: DiscoverSide =
    videos.length === 0
      ? "songs"
      : songs.length === 0
        ? "videos"
        : videos.length / (videosPerRow * 2) <= songs.length / (songsPerRow * 2)
          ? "videos"
          : "songs";
  const finished = !more[short] || !onLoadMore;
  const blocks = useMemo(
    () => buildDiscoverBlocks(videos, songs, videosPerRow, songsPerRow, finished),
    [videos, songs, videosPerRow, songsPerRow, finished],
  );
  const [shown, setShown] = useState(() => shownByFeed.get(builtAt) ?? BLOCKS_PER_STEP);
  useEffect(() => {
    shownByFeed.set(builtAt, shown);
  }, [builtAt, shown]);
  const visible: DiscoverBlock[] = useMemo(() => blocks.slice(0, shown), [blocks, shown]);
  const visibleSongs = useMemo(
    () => visible.flatMap((block) => (block.kind === "songs" ? block.items : [])),
    [visible],
  );
  const formats = useFormatInfo(visibleSongs, audioFormat);
  const liked = useMemo(() => new Set(likedIds), [likedIds]);
  const downloaded = useMemo(() => new Set(downloadedIds), [downloadedIds]);

  const play = useStableHandler(onPlay);
  const toggleLike = useStableHandler(onToggleLike);
  const download = useStableHandler(onDownload);

  const moreRef = useRef<HTMLDivElement | null>(null);
  const drawnAll = shown >= blocks.length;
  const hasMore = !drawnAll || !finished;
  useEffect(() => {
    const sentinel = moreRef.current;
    if (!sentinel || !hasMore || loadingMore || moreError || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        // Drawn blocks first; past them, the short side's next page.
        if (!drawnAll) setShown((value) => value + BLOCKS_PER_STEP);
        else onLoadMore?.(short);
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, drawnAll, loadingMore, moreError, onLoadMore, short, shown, blocks.length]);

  if (blocks.length === 0) {
    return <p className="text-[15px] text-[#B3B3B3]">{t.discover.empty}</p>;
  }

  return (
    <div className="flex flex-col gap-5">
      {warnings.length > 0 && (
        <p role="status" className="text-sm text-[#FFB4BC]">
          {t.discover.partial({ reason: warnings.join(" · ") })}
        </p>
      )}
      {visible.map((block, index) => {
        const isVideos = block.kind === "videos";
        return (
          <ul
            key={`${block.kind}-${index}`}
            className={`grid gap-x-3 gap-y-5 ${isVideos ? (wide ? "grid-cols-4" : "grid-cols-2") : wide ? "grid-cols-6" : "grid-cols-3"}`}
          >
            {block.items.map((track) => (
              <li key={track.id} className="min-w-0">
                <DiscoverCard
                  track={track}
                  kind={isVideos ? "video" : "song"}
                  playing={track.id === playingId && isPlaying}
                  codec={isVideos ? null : codecLabel(formats[track.id])}
                  liked={liked.has(track.id)}
                  downloaded={downloaded.has(track.id)}
                  downloadState={downloadStates[track.id]}
                  canLike={Boolean(onToggleLike)}
                  canDownload={downloadsEnabled && Boolean(onDownload)}
                  onPlay={play}
                  onToggleLike={toggleLike}
                  onDownload={download}
                  likeLabel={t.trackList.likeTitle}
                  unlikeLabel={t.trackList.unlikeTitle}
                  downloadLabel={`${t.download.action} ${track.title}`}
                  downloadDoneLabel={`${t.download.done}: ${track.title}`}
                />
              </li>
            ))}
          </ul>
        );
      })}
      {drawnAll && moreError ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-[#FFB4BC]">
            {t.discover.partial({ reason: moreError })}
          </p>
          <button
            type="button"
            onClick={() => onLoadMore?.(short)}
            className="h-9 rounded-full border border-[#727272] px-4 text-sm font-bold text-white transition-colors hover:border-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#A855F7]"
          >
            {t.discover.retryMore}
          </button>
        </div>
      ) : (
        hasMore && (
          <>
            <div ref={moreRef} aria-hidden="true" className="h-px" />
            {/* The next round is on its way: what follows waits here. */}
            {drawnAll && <SkeletonFeed wide={wide} />}
          </>
        )
      )}
    </div>
  );
}

/**
 * Discover's feed: two video rows, then two song rows, repeating down the page.
 * Phones show half as many cards per row; the row size decides how the feed is
 * cut into blocks, so a "two row" block stays two rows at any width.
 */
export function Discover({ state, onRetry, ...rest }: DiscoverProps) {
  const { t } = useI18n();
  const wide = useSyncExternalStore(subscribeWide, wideSnapshot, wideServerSnapshot);

  if (state.status === "idle" || state.status === "loading") {
    return <SkeletonFeed wide={wide} />;
  }

  if (state.status === "few-listens") {
    return <p className="text-[15px] text-[#B3B3B3]">{t.discover.fewListens}</p>;
  }

  if (state.status === "error") {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-[#FFB4BC]">
          {t.discover.failed({ reason: state.error })}
        </p>
        <button
          type="button"
          onClick={onRetry}
          className="h-9 rounded-full border border-[#727272] px-4 text-sm font-bold text-white transition-colors hover:border-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#A855F7]"
        >
          {t.discover.retry}
        </button>
      </div>
    );
  }

  // A new feed starts again from its first blocks.
  return (
    <Feed
      key={state.builtAt}
      videos={state.videos}
      songs={state.songs}
      warnings={state.warnings}
      wide={wide}
      builtAt={state.builtAt}
      {...rest}
    />
  );
}
