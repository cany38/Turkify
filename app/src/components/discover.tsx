"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { formatDuration } from "../data/tracks";
import { useFormatInfo } from "../hooks/use-format-info";
import type { DownloadState } from "../hooks/use-download";
import type { DiscoverSide, DiscoverState } from "../hooks/use-discover";
import type { AudioFormat } from "../lib/audio-format";
import { buildDiscoverBlocks, selectDiscoverShortSide, type DiscoverBlock } from "../lib/discover";
import { decodeHtmlEntities } from "../lib/html-entities";
import { sanitizeDownloadStem } from "../lib/media-formats";
import { DEFAULT_PODCAST_QUALITY, PODCAST_QUALITIES, type PodcastQuality } from "../lib/podcast";
import type { ExternalTrack } from "../lib/types";
import { useStableHandler } from "../lib/use-stable-handler";
import { CheckIcon, DownloadIcon, HeartIcon, PauseIcon, PlayIcon, SpotifyLogo, YoutubeLogo } from "./icons";
import { useI18n } from "./locale-provider";
import { TrackCover } from "./track-cover";
import { YoutubeBlockHint } from "./youtube-block-hint";
import { useNavLayer } from "../lib/nav-history";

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
/**
 * Where the last feed was left, so coming back to Discover lands on the same
 * feed. Only the newest feed is held: the map this replaced grew forever.
 */
let shownByFeed: { builtAt: number; shown: number } | null = null;

/**
 * File-name pattern a download produces: the same transform as the server's
 * displayBase and external-results' candidate stem, "title - artist", 80
 * chars, file-name cleanup, lowercase. Matches the disk library's stems, so a
 * song downloaded under another source id still reads as downloaded.
 */
function trackStemKey(track: ExternalTrack): string {
  const joined = [decodeHtmlEntities(track.title), decodeHtmlEntities(track.artist)]
    .filter(Boolean)
    .join(" - ");
  return sanitizeDownloadStem(joined).toLowerCase();
}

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
  /** File-name stems in the folder; catches downloads without a search-id record. */
  downloadedStems?: string[];
  downloadStates?: Record<string, DownloadState>;
  /** Access mode may switch downloads off entirely. */
  downloadsEnabled?: boolean;
  /** The default video quality; a video card's menu marks it as selected. */
  podcastQuality?: PodcastQuality;
  /** A video card passes the picked quality; a song card passes none. */
  onDownload?: (track: ExternalTrack, quality?: PodcastQuality) => void;
  /** Writes a menu pick back as the new default quality. */
  onPodcastQualityChange?: (quality: PodcastQuality) => void;
  /** Clears a failed row's message; the dismiss button shows when given. */
  onClearDownloadError?: (trackId: string) => void;
  /** Which sides can still carry on with another page. */
  more?: { videos: boolean; songs: boolean };
  loadingMore?: boolean;
  /** Why carrying on failed; the feed waits for a retry instead of asking again on every scroll. */
  moreError?: string | null;
  onLoadMore?: (side: DiscoverSide) => void;
}

/** The little chip a card wears on its cover: the service's mark, and for a
 *  song the codec it streams at. A video carries the mark alone. Decorative:
 *  aria-hidden keeps it out of the card button's accessible name. */
function SourceBadge({
  source,
  children,
}: {
  source: "youtube" | "spotify" | "instagram";
  children?: ReactNode;
}) {
  return (
    <span aria-hidden="true" className="pointer-events-none absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded-full bg-black/80 px-1.5 py-0.5 text-[10px] font-bold text-white">
      {source === "youtube" ? <YoutubeLogo className="h-3 w-3" /> : source === "instagram" ? <span className="text-[#E1306C]">IG</span> : <SpotifyLogo className="h-3 w-3" />}
      {children}
    </span>
  );
}

// No backdrop blur: on a phone every blurred chip is its own costly layer, and
// a feed holds hundreds of them.
const ACTION_BUTTON =
  "flex h-9 min-w-9 items-center justify-center rounded-full bg-black/70 text-white transition-colors hover:bg-white/25 focus-visible:outline-2 focus-visible:outline-[#1DB954]";
/** Shown on hover with a mouse; a touch screen has no hover, so it always shows. */
const HOVER_REVEAL = "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100";

interface CardProps {
  track: ExternalTrack;
  kind: "video" | "song";
  /** The playing song's card: its overlay stays lit even while paused. */
  current: boolean;
  /** The song is playing right now (Pause icon); false shows Play. */
  playing: boolean;
  /** The probed codec, split into primitives so the card's memo holds. */
  codec: string | null;
  bitrate: number | null;
  ext: string | null;
  sampleRate: number | null;
  liked: boolean;
  downloaded: boolean;
  downloadState?: DownloadState;
  canLike: boolean;
  canDownload: boolean;
  onPlay: (track: ExternalTrack) => void;
  onToggleLike: (track: ExternalTrack) => void;
  onDownload: (track: ExternalTrack, quality?: PodcastQuality) => void;
  onPodcastQualityChange?: (quality: PodcastQuality) => void;
  onClearDownloadError?: (trackId: string) => void;
  /** The quality menu is open on this card; only one card's menu is open at a time. */
  qualityMenuOpen: boolean;
  onToggleQualityMenu: (trackId: string) => void;
  /** The default quality the menu marks as selected. */
  podcastQuality: PodcastQuality;
}

/**
 * One card. Memoized: the page redraws on every tick of the playing song, and
 * only the card whose own props changed may redraw with it.
 */
const DiscoverCard = memo(function DiscoverCard({
  track,
  kind,
  current,
  playing,
  codec,
  bitrate,
  ext,
  sampleRate,
  liked,
  downloaded,
  downloadState,
  canLike,
  canDownload,
  onPlay,
  onToggleLike,
  onDownload,
  onPodcastQualityChange,
  onClearDownloadError,
  qualityMenuOpen,
  onToggleQualityMenu,
  podcastQuality,
}: CardProps) {
  const { t } = useI18n();
  const video = kind === "video";
  const title = decodeHtmlEntities(track.title) || "—";
  const artist = decodeHtmlEntities(track.artist);
  const done = downloaded || downloadState?.stage === "done";
  const downloading = downloadState?.stage === "downloading" || downloadState?.stage === "queued";
  const queued = downloadState?.stage === "queued";
  const failed = downloadState?.stage === "error";
  // Opus is missing: the button offers the AAC retry instead of a plain download.
  // The click goes back through onDownload; the caller sees this state and asks for AAC.
  const needsAac = downloadState?.stage === "needs-aac-confirmation";
  // An Opus download that failed for another reason may still be retried as AAC.
  const aacRetryAvailable = failed && Boolean(downloadState?.aacRetryAvailable);
  const canRetryAsAac = needsAac || aacRetryAvailable;
  // The iOS download hook carries no YouTube-block flag; read it structurally.
  const youtubeBlocked =
    downloadState !== undefined && "youtubeBlocked" in downloadState && Boolean(downloadState.youtubeBlocked);
  const showError = failed && !done && Boolean(downloadState?.message || youtubeBlocked);
  const codecText = codec ? codecLabel({ codec, bitrate }) : null;
  const codecTitle =
    codec && codecText
      ? t.externalSearch.codecTitle({
          codec,
          ext: ext || "-",
          rate: sampleRate ? `${Math.round(sampleRate / 1000)} kHz` : "-",
        })
      : undefined;
  const shape = video ? "aspect-video" : "aspect-square";
  const downloadLabel = done
    ? `${t.download.done}: ${title}`
    : downloading
      ? `${t.download.downloading}: ${title}`
      : canRetryAsAac
        ? `${t.download.useAac}: ${title}`
        : failed
          ? `${t.download.failedPrefix} ${title}`
          : `${t.download.action} ${title}`;
  // A video's button opens the quality menu; a song downloads straight away.
  const downloadOpensMenu = video && !done && !downloading && !canRetryAsAac;
  return (
    <div className="group relative min-w-0">
      <button
        type="button"
        onClick={() => onPlay(video ? { ...track, podcast: true } : track)}
        title={`${title}${artist ? ` · ${artist}` : ""}`}
        className="flex w-full min-w-0 flex-col gap-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
      >
        <span className={`relative block ${shape} w-full overflow-hidden rounded-lg`}>
          <TrackCover src={track.cover} fallbackSrc={track.fallbackCover} className={`${shape} w-full rounded-lg`} />
          <SourceBadge source={video ? "youtube" : track.source}>
            {!video && codecText && (
              <span className="pointer-events-auto tabular-nums" title={codecTitle}>
                {codecText}
              </span>
            )}
          </SourceBadge>
          {video && track.duration > 0 && (
            <span aria-hidden="true" className="pointer-events-none absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-white">
              {formatDuration(track.duration)}
            </span>
          )}
          <span
            className={`pointer-events-none absolute inset-0 flex items-center justify-center bg-black/40 transition-opacity ${
              current ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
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
      {(showError || canRetryAsAac) && (
        <span
          role={showError ? "alert" : "status"}
          className="mt-1 flex flex-col gap-1 text-[11px] leading-tight"
        >
          {canRetryAsAac && (
            <span className="text-[#FFCC80]">
              {needsAac ? t.download.opusUnavailableQuestion : t.download.opusFailedAacQuestion}
            </span>
          )}
          {showError && (
            <>
              {youtubeBlocked && <YoutubeBlockHint />}
              <span className="line-clamp-3 text-[#FFB4BC]">
                {t.download.failedPrefix} {downloadState?.message?.slice(0, 200)}
              </span>
              {onClearDownloadError && (
                <button
                  type="button"
                  onClick={() => onClearDownloadError(track.id)}
                  className="self-start text-[#B3B3B3] underline hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                >
                  {t.externalSearch.dismissError}
                </button>
              )}
            </>
          )}
        </span>
      )}
      <div className="absolute right-1.5 top-1.5 flex items-center gap-1.5">
        {canDownload && (
          <div className={`relative ${qualityMenuOpen ? "z-40" : ""}`} data-discover-quality-menu>
            <button
              type="button"
              onClick={() => (downloadOpensMenu ? onToggleQualityMenu(track.id) : video ? onDownload(track, podcastQuality) : onDownload(track))}
              disabled={done || downloading}
              aria-expanded={downloadOpensMenu ? qualityMenuOpen : undefined}
              aria-haspopup={downloadOpensMenu ? "menu" : undefined}
              aria-label={downloadLabel}
              title={downloadOpensMenu ? `${t.externalSearch.downloadQuality}: ${title}` : downloadLabel}
              className={`${ACTION_BUTTON} ${
                done ? "text-[#1DB954]" : canRetryAsAac ? "text-[#FFCC80]" : failed ? "text-[#FF6B6B]" : ""
              } ${done || downloading || failed || canRetryAsAac ? "opacity-100" : HOVER_REVEAL}`}
            >
              {done ? (
                <CheckIcon className="h-[18px] w-[18px]" />
              ) : downloading ? (
                <span className="px-1.5 text-[10px] font-bold tabular-nums">{queued ? t.download.queued : `${downloadState?.percent ?? 0}%`}</span>
              ) : canRetryAsAac ? (
                <span className="text-[9px] font-bold">AAC</span>
              ) : (
                <DownloadIcon className="h-[18px] w-[18px]" />
              )}
            </button>
            {downloadOpensMenu && qualityMenuOpen && (
              <ul
                role="menu"
                aria-label={t.externalSearch.downloadQuality}
                className="absolute right-0 top-full z-50 mt-1 w-40 overflow-hidden rounded-lg border border-[#3E3E3E] bg-[#202020] py-1 shadow-xl"
              >
                {PODCAST_QUALITIES.map((quality) => (
                  <li key={quality} role="none">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onToggleQualityMenu(track.id);
                        onPodcastQualityChange?.(quality);
                        onDownload(track, quality);
                      }}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-[#383838] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    >
                      <span>
                        {quality === "audio"
                          ? t.externalSearch.audioOnly
                          : t.externalSearch.videoQuality({ height: quality })}
                      </span>
                      {quality === podcastQuality && (
                        <span className="shrink-0 text-[10px] font-bold text-[#1DB954]">
                          {t.externalSearch.defaultQualityTag}
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {canLike && (
          <button
            type="button"
            onClick={() => onToggleLike(video ? { ...track, podcast: true } : track)}
            aria-pressed={liked}
            aria-label={liked ? t.trackList.unlikeTrack({ title }) : t.trackList.likeTrack({ title })}
            title={liked ? t.trackList.unlikeTrack({ title }) : t.trackList.likeTrack({ title })}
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
function SkeletonFeed({ wide, label }: { wide: boolean; label: string }) {
  const videoCols = wide ? 4 : 2;
  const songCols = wide ? 6 : 3;
  return (
    <div role="status" aria-busy="true" aria-label={label} className="flex flex-col gap-5">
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
    </div>
  );
}

function codecLabel(info: { codec: string; bitrate: number | null } | null | undefined): string | null {
  if (!info) return null;
  const name = info.codec.split(".")[0]?.toUpperCase() ?? "";
  if (!name) return null;
  return info.bitrate ? `${name} ${info.bitrate}k` : name;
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
  downloadedStems = [],
  downloadStates = {},
  downloadsEnabled = true,
  podcastQuality = DEFAULT_PODCAST_QUALITY,
  onDownload,
  onPodcastQualityChange,
  onClearDownloadError,
  more = { videos: false, songs: false },
  loadingMore = false,
  moreError = null,
  onLoadMore,
}: FeedProps) {
  const { t } = useI18n();
  const videosPerRow = wide ? 4 : 2;
  const songsPerRow = wide ? 6 : 3;
  // The side that runs out of whole rounds first is the one asked for more.
  // An enabled but empty side still has paging rights; otherwise its first
  // failed request would stay invisible until the other side ran dry.
  const short: DiscoverSide = selectDiscoverShortSide(videos, songs, more);
  const finished = !more[short] || !onLoadMore;
  const blocks = useMemo(
    () => buildDiscoverBlocks(videos, songs, videosPerRow, songsPerRow, finished),
    [videos, songs, videosPerRow, songsPerRow, finished],
  );
  const [shown, setShown] = useState(() =>
    shownByFeed && shownByFeed.builtAt === builtAt ? shownByFeed.shown : BLOCKS_PER_STEP,
  );
  useEffect(() => {
    shownByFeed = { builtAt, shown };
  }, [builtAt, shown]);
  const visible: DiscoverBlock[] = useMemo(() => blocks.slice(0, shown), [blocks, shown]);
  const visibleSongs = useMemo(
    () => visible.flatMap((block) => (block.kind === "songs" ? block.items : [])),
    [visible],
  );
  const formats = useFormatInfo(visibleSongs, audioFormat);
  const liked = useMemo(() => new Set(likedIds), [likedIds]);
  const downloaded = useMemo(() => new Set(downloadedIds), [downloadedIds]);
  const downloadedStemSet = useMemo(() => new Set(downloadedStems), [downloadedStems]);
  // One quality menu is open at a time, so a single id answers for the whole feed.
  const [qualityMenuFor, setQualityMenuFor] = useState<string | null>(null);
  useNavLayer("discover-quality", qualityMenuFor !== null, () => setQualityMenuFor(null));
  const toggleQualityMenu = useCallback((trackId: string) => {
    setQualityMenuFor((curr) => (curr === trackId ? null : trackId));
  }, []);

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

  // Esc or a click anywhere outside the menu closes it.
  useEffect(() => {
    if (!qualityMenuFor) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setQualityMenuFor(null);
    };
    const onPointer = (event: PointerEvent) => {
      if ((event.target as Element | null)?.closest("[data-discover-quality-menu]")) return;
      setQualityMenuFor(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, [qualityMenuFor]);

  return (
    <div className="flex flex-col gap-5">
      {warnings.length > 0 && (
        <p role="status" className="text-sm text-[#FFB4BC]">
          {t.discover.partial({ reason: warnings.join(" · ") })}
        </p>
      )}
      {blocks.length === 0 && finished && (
        <p className="text-[15px] text-[#B3B3B3]">{t.discover.empty}</p>
      )}
      {visible.map((block, index) => {
        const isVideos = block.kind === "videos";
        return (
          <ul
            key={`${block.kind}-${index}`}
            className={`grid gap-x-3 gap-y-5 ${isVideos ? (wide ? "grid-cols-4" : "grid-cols-2") : wide ? "grid-cols-6" : "grid-cols-3"}`}
          >
            {block.items.map((track) => {
              const info = isVideos ? null : formats[track.id] ?? null;
              return (
                <li key={track.id} className="min-w-0">
                  <DiscoverCard
                    track={track}
                    kind={isVideos ? "video" : "song"}
                    current={track.id === playingId}
                    playing={track.id === playingId && isPlaying}
                    codec={info?.codec ?? null}
                    bitrate={info?.bitrate ?? null}
                    ext={info?.ext ?? null}
                    sampleRate={info?.sampleRate ?? null}
                    liked={liked.has(track.id)}
                    downloaded={downloaded.has(track.id) || downloadedStemSet.has(trackStemKey(track))}
                    downloadState={downloadStates[track.id]}
                    canLike={Boolean(onToggleLike)}
                    canDownload={downloadsEnabled && Boolean(onDownload)}
                    onPlay={play}
                    onToggleLike={toggleLike}
                    onDownload={download}
                    onPodcastQualityChange={onPodcastQualityChange}
                    onClearDownloadError={onClearDownloadError}
                    qualityMenuOpen={qualityMenuFor === track.id}
                    onToggleQualityMenu={toggleQualityMenu}
                    podcastQuality={podcastQuality}
                  />
                </li>
              );
            })}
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
            {drawnAll && <SkeletonFeed wide={wide} label={t.externalSearch.loadingMore} />}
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
    return <SkeletonFeed wide={wide} label={t.externalSearch.loading} />;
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
