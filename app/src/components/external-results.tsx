"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import type { ExternalTrack, LocalTrack, Playlist } from "../lib/types";
import { formatDuration } from "../data/tracks";
import { playlistArtwork, playlistTrackCount } from "../lib/playlist-art";
import { CheckIcon, CloseIcon, HeartIcon, PlusIcon , PodcastBadge, SearchIcon, SpotifyLogo, YoutubeLogo } from "./icons";
import { CodecBadge, VideoQualityBadge } from "./quality-badge";
import { useI18n } from "./locale-provider";
import type { DownloadState } from "../hooks/use-download";
import { YoutubeBlockHint } from "./youtube-block-hint";
import { useFormatInfo } from "../hooks/use-format-info";
import { decodeHtmlEntities } from "../lib/html-entities";
import { sanitizeDownloadStem } from "../lib/media-formats";
import type { AudioFormat } from "../lib/audio-format";
import type { FormatInfo } from "../lib/format-info-cache";
import { PODCAST_QUALITIES, DEFAULT_PODCAST_QUALITY, type PodcastQuality } from "../lib/podcast";
import { TrackActionMenu, useTrackActionMenu, useTrackQueue } from "./track-action-menu";

interface ExternalResultsProps {
  tracks: ExternalTrack[];
  isLoading: boolean;
  error: string | null;
  warnings: string[];
  query: string;
  hasSearched: boolean;
  onDownloaded?: (track: LocalTrack) => void;
  onFeedback?: (message: string) => void;
  onPlay?: (track: ExternalTrack) => void;
  onLoadMore?: () => void;
  isLoadingMore?: boolean;
  /** Failed page turn; the sentinel stops and offers an explicit retry. */
  loadMoreError?: string | null;
  hasMore?: boolean;
  /** Downloaded search ids from the info file; the button greys out from here. */
  downloadedIds?: string[];
  /** File-name stems in the folder; for old downloads without a record. */
  downloadedStems?: string[];
  /** Real format of downloaded rows, derived instantly from the Musics file. */
  downloadedFormats?: Record<string, FormatInfo>;
  /** Video height per external id of a downloaded video podcast. */
  downloadedVideoHeights?: Record<string, number>;
  audioFormat: AudioFormat;
  /** Podcast rows default their quality menu to this; picking one updates it. */
  podcastQuality?: PodcastQuality;
  onPodcastQualityChange?: (quality: PodcastQuality) => void;
  /** YouTube 429: a short red quota warning replaces the raw error. */
  youtubeQuotaExceeded?: boolean;
  /** The keyless road failed and no backup key is stored: point at the key. */
  needsYoutubeKey?: boolean;
  /** Like state reads from the row heart; no download needed. */
  likedIds: string[];
  /** For the + button's list picker. */
  playlists: Playlist[];
  onToggleLike: (track: ExternalTrack) => void;
  /** Adds to a list without downloading; the result message shows in the picker. */
  onAddToPlaylist: (playlistId: string, track: ExternalTrack) => string;
  /**
   * False on a LAN companion (the phone): the row keeps play, like and
   * add-to-list, and drops every download control. The server refuses those
   * calls anyway; this keeps the UI from offering what cannot happen.
   */
  downloadsEnabled?: boolean;
  /**
   * Download state lives at app level; leaving the page never stops a
   * download, and rows show the stayed status on return.
   */
  downloadStates: Record<string, DownloadState>;
  onDownloadTrack: (
    track: ExternalTrack,
    onSaved: (local: LocalTrack) => void,
    formatOverride?: AudioFormat,
    podcastQuality?: PodcastQuality,
  ) => Promise<boolean>;
  onClearDownloadTrackError: (trackId: string) => void;
  accent?: "default" | "purple" | "pink";
  notice?: string;
}

function SpotifyBadge({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center" role="img" aria-label={label}>
      <SpotifyLogo className="h-4 w-4" />
    </span>
  );
}

function YoutubeBadge({ label, purple = false }: { label: string; purple?: boolean }) {
  return (
    <span
      className={`inline-flex items-center ${purple ? "rounded-full bg-[#932FB1] px-1.5 py-0.5" : ""}`}
      role="img"
      aria-label={label}
    >
      <YoutubeLogo className="h-4 w-4" />
    </span>
  );
}

const PAGE_SIZE = 10;

/**
 * File-name pattern a search-row download produces. Same transform as the
 * server's `displayBase`: "title - artist", 80 chars, file-name cleanup,
 * lowercase. Matches old downloads already in the folder.
 */
function candidateStem(track: ExternalTrack): string {
  const joined = [decodeHtmlEntities(track.title), decodeHtmlEntities(track.artist)]
    .filter(Boolean)
    .join(" - ");
  return sanitizeDownloadStem(joined).toLowerCase();
}

/**
 * The YouTube daily quota resets at Pacific midnight; rounds the remaining
 * time up into hours (at least 1, at most 24).
 */
function hoursUntilQuotaReset(now = new Date()): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hour12: false,
    }).formatToParts(now);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const elapsed = get("hour") * 3600 + get("minute") * 60 + get("second");
    return Math.min(24, Math.max(1, Math.ceil((24 * 3600 - elapsed) / 3600)));
  } catch {
    return 24;
  }
}

/**
 * How many once-seen rows keep their place for the format cache. Search
 * results change with every query, so this only bounds memory.
 */
const VISIBLE_FORMAT_ID_CAP = 400;

export function ExternalResults({
  tracks = [],
  isLoading,
  error,
  warnings = [],
  query,
  hasSearched,
  onDownloaded,
  onFeedback,
  onPlay,
  onLoadMore,
  isLoadingMore = false,
  loadMoreError = null,
  hasMore = false,
  downloadedIds,
  downloadedStems,
  downloadedFormats,
  downloadedVideoHeights,
  audioFormat,
  podcastQuality = DEFAULT_PODCAST_QUALITY,
  onPodcastQualityChange,
  youtubeQuotaExceeded = false,
  needsYoutubeKey = false,
  likedIds = [],
  playlists = [],
  onToggleLike,
  onAddToPlaylist,
  downloadsEnabled = true,
  downloadStates: states = {},
  onDownloadTrack: download,
  onClearDownloadTrackError: clearError,
  notice,
  accent: accentMode = "default",
}: ExternalResultsProps) {
  const { t } = useI18n();
  const [pickerFor, setPickerFor] = useState<string | null>(null);
  // Podcast rows open a quality menu instead of downloading straight away.
  const [qualityMenuFor, setQualityMenuFor] = useState<string | null>(null);
  // Long press (phones) or right click (computers) opens the song's menu.
  const queue = useTrackQueue();
  const trackMenu = useTrackActionMenu<ExternalTrack>();
  const [pickerMessage, setPickerMessage] = useState<string | null>(null);
  // Arrays may change every render; the Set memorizes by id.
  const downloadedIdSet = useMemo(() => new Set(downloadedIds ?? []), [downloadedIds]);
  const downloadedStemSet = useMemo(() => new Set(downloadedStems ?? []), [downloadedStems]);
  const likedIdSet = useMemo(() => new Set(likedIds ?? []), [likedIds]);
  const quotaResetHours = useMemo(
    () => (youtubeQuotaExceeded ? hoursUntilQuotaReset() : 0),
    [youtubeQuotaExceeded],
  );

  const handleClosePicker = useCallback(() => {
    setPickerFor(null);
    setPickerMessage(null);
  }, []);

  const handleTogglePicker = useCallback((trackId: string) => {
    setPickerFor((curr) => (curr === trackId ? null : trackId));
    setPickerMessage(null);
  }, []);

  const handleToggleQualityMenu = useCallback((trackId: string) => {
    setQualityMenuFor((curr) => (curr === trackId ? null : trackId));
  }, []);

  useEffect(() => {
    if (!qualityMenuFor) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("[data-quality-menu]")) return;
      setQualityMenuFor(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setQualityMenuFor(null);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [qualityMenuFor]);

  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [prevQuery, setPrevQuery] = useState(query);
  const [visibleFormatIds, setVisibleFormatIds] = useState<string[]>([]);
  // A new query resets the counter; fix during render instead of an effect
  // (no setState in the effect body, fits the current lint pattern).
  if (prevQuery !== query) {
    setPrevQuery(query);
    setVisibleCount(PAGE_SIZE);
    setVisibleFormatIds([]);
  }
  const visibleTracks = useMemo(() => tracks.slice(0, visibleCount), [tracks, visibleCount]);
  const candidateStemsByTrackId = useMemo(() => {
    const map = new Map<string, string>();
    for (const track of visibleTracks) {
      map.set(track.id, candidateStem(track));
    }
    return map;
  }, [visibleTracks]);
  const listRef = useRef<HTMLUListElement | null>(null);
  // Speed win: never start a yt-dlp probe for invisible rows.
  useEffect(() => {
    const root = listRef.current;
    if (!root) return;
    const nodes = Array.from(
      root.querySelectorAll<HTMLElement>("[data-format-track-id]"),
    );
    if (typeof IntersectionObserver === "undefined") {
      const timer = window.setTimeout(
        () => setVisibleFormatIds(visibleTracks.map((track) => track.id)),
        0,
      );
      return () => window.clearTimeout(timer);
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entered = entries
          .filter((entry) => entry.isIntersecting)
          .map((entry) => (entry.target as HTMLElement).dataset.formatTrackId)
          .filter((id): id is string => Boolean(id));
        if (entered.length === 0) return;
        setVisibleFormatIds((previous) => {
          const merged = Array.from(new Set([...previous, ...entered]));
          // Old result ids stay out of the way of the format queue, but a
          // whole session of searches would otherwise pile up here.
          return merged.length > VISIBLE_FORMAT_ID_CAP
            ? merged.slice(merged.length - VISIBLE_FORMAT_ID_CAP)
            : merged;
        });
        for (const entry of entries) {
          if (entry.isIntersecting) observer.unobserve(entry.target);
        }
      },
      { rootMargin: "240px 0px" },
    );
    for (const node of nodes) observer.observe(node);
    return () => observer.disconnect();
  }, [visibleTracks]);
  const visibleIdSet = useMemo(() => new Set(visibleFormatIds), [visibleFormatIds]);
  // Podcast rows wear a video-quality chip, never a codec one, so probing
  // their format is a yt-dlp run whose result nothing shows. Skipping them
  // keeps long videos off the extractor entirely.
  const formatTargets = useMemo(
    () =>
      visibleTracks.filter(
        (track) => visibleIdSet.has(track.id) && !downloadedFormats?.[track.id] && !track.podcast,
      ),
    [visibleTracks, visibleIdSet, downloadedFormats],
  );
  const formats = useFormatInfo(formatTargets, audioFormat);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries[0]?.isIntersecting) return;
        // Unshown pool tracks open reluctantly; a spent pool pulls a page.
      if (visibleCount < tracks.length) {
        setVisibleCount((c) => c + PAGE_SIZE);
      } else if (hasMore && !isLoadingMore && !loadMoreError) {
        void onLoadMore?.();
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [visibleCount, tracks.length, hasMore, isLoadingMore, loadMoreError, onLoadMore]);

  if (isLoading) {
    return (
      <div role="status" aria-busy="true" aria-label={t.externalSearch.loading} className="flex flex-col gap-2 py-2">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="flex min-h-[72px] items-center gap-3 rounded-lg px-2 py-2 sm:gap-4 sm:px-4">
            <span className="h-14 w-14 shrink-0 animate-pulse rounded bg-[#282828]" />
            <span className="flex min-w-0 flex-1 flex-col gap-2">
              <span className="h-4 w-52 max-w-[70%] animate-pulse rounded bg-[#282828]" />
              <span className="h-3 w-36 max-w-[50%] animate-pulse rounded bg-[#202020]" />
            </span>
            <span className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-[#202020]" />
          </div>
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <p role="alert" className="rounded-lg bg-[#282828] px-4 py-3 text-sm text-white">
        {t.externalSearch.errorPrefix} {error}
      </p>
    );
  }

  if (!hasSearched) {
    return null;
  }

  if (tracks.length === 0) {
    return (
      <div className="flex flex-col gap-3 py-2">
        {youtubeQuotaExceeded && (
          <p role="alert" className="rounded-lg bg-[#3A171B] px-4 py-3 text-sm text-[#FFB4BC]">
            {t.externalSearch.youtubeQuota({ hours: quotaResetHours })}
          </p>
        )}
        {needsYoutubeKey && (
          <p role="status" className="rounded-lg bg-[#282828] px-4 py-3 text-sm text-[#B3B3B3]">
            {t.youtubeKey.title}
          </p>
        )}
        <div
          role="status"
          aria-live="polite"
          className="flex flex-col items-center justify-center rounded-2xl border border-[#282828] bg-[#181818]/60 px-6 py-12 text-center"
        >
          <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-[#242424] text-[#808080] ring-1 ring-white/10">
            <SearchIcon className="h-7 w-7" />
          </div>
          <p className="max-w-md text-base font-medium text-[#D1D1D1]">
            {t.search.noResults({ query: query.trim() })}
          </p>
        </div>
        {warnings.length > 0 && (
          <p className="rounded-lg bg-[#282828] px-4 py-2 text-xs text-[#B3B3B3]">{warnings.join(" • ")}</p>
        )}
        {notice && (
          <p className="rounded-lg bg-[#282828] px-4 py-2 text-xs text-[#B3B3B3]">{notice}</p>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {youtubeQuotaExceeded && (
        <p role="alert" className="rounded-lg bg-[#3A171B] px-4 py-3 text-sm text-[#FFB4BC]">
          {t.externalSearch.youtubeQuota({ hours: quotaResetHours })}
        </p>
      )}
      {needsYoutubeKey && (
        <p role="status" className="rounded-lg bg-[#282828] px-4 py-3 text-sm text-[#B3B3B3]">
          {t.youtubeKey.title}
        </p>
      )}
      {warnings.length > 0 && (
        <p className="rounded-lg bg-[#282828] px-4 py-2 text-xs text-[#B3B3B3]">{warnings.join(" • ")}</p>
      )}
      {notice && (
        <p className="rounded-lg bg-[#282828] px-4 py-2 text-xs text-[#B3B3B3]">{notice}</p>
      )}
      <ul ref={listRef} className="flex flex-col" aria-label={t.trackList.listLabel}>
        {visibleTracks.map((track, index) => {
          const isSpotify = track.source === "spotify";
          const isInstagram = track.source === "instagram";
          const isPodcast = track.podcast === true;
          const isLinkYoutube = accentMode === "purple" && !isSpotify && !isInstagram && !isPodcast;
          const badgeLabel = isInstagram
            ? t.externalSearch.instagramLink
            : isPodcast
              ? t.externalSearch.badgePodcast
              : isSpotify
                ? t.externalSearch.badgeSpotify
                : t.externalSearch.badgeYoutube;
          // The Download button wears the badge color: green Spotify, red
          // YouTube, purple YouTube Link, pink Instagram Link.
          const accent = isSpotify
            ? { fill: "bg-[#1DB954] text-black", ring: "focus-visible:outline-[#1DB954]" }
            : isInstagram || accentMode === "pink"
              ? { fill: "bg-[#E1306C] text-white", ring: "focus-visible:outline-[#E1306C]" }
              : isLinkYoutube
                ? { fill: "bg-[#932FB1] text-white", ring: "focus-visible:outline-[#932FB1]" }
                : { fill: "bg-[#FF0000] text-white", ring: "focus-visible:outline-[#FF0000]" };
          const qualityMenuOpen = qualityMenuFor === track.id;
          const videoHeight = downloadedVideoHeights?.[track.id];
          const st = states[track.id];
          const isDownloading = st?.stage === "downloading" || st?.stage === "queued";
          const queued = st?.stage === "queued";
          const isDone = st?.stage === "done";
          const isError = st?.stage === "error";
          const needsAacConfirmation = st?.stage === "needs-aac-confirmation";
          const isVideoDownload = isPodcast && podcastQuality !== "audio";
          const canRetryAsAac =
            !isVideoDownload &&
            (needsAacConfirmation || Boolean(isError && st?.aacRetryAvailable));
          // A folder record means no re-download; the button greys out.
          // No id (old download) means check the file-name pattern.
          const stem = candidateStemsByTrackId.get(track.id) ?? candidateStem(track);
          const alreadyDownloaded = downloadedIdSet.has(track.id) || downloadedStemSet.has(stem);
          // A file on disk hides the old error message; downloadedness is the real state.
          const showError = isError && !alreadyDownloaded && !isDone;
          const liked = likedIdSet.has(track.id);
          const pickerOpen = pickerFor === track.id;
          const aacRetryControls = (
            <div className="flex max-w-[25rem] items-center gap-2">
              {queued ? (
                <div
                  role="progressbar"
                  aria-label={t.download.queued}
                  className="relative h-2 w-16 shrink-0 overflow-hidden rounded-full bg-[#333333]"
                >
                  <span className="absolute inset-y-0 left-0 w-full animate-pulse bg-[#16883F]/60" />
                </div>
              ) : (
                <div
                  role="progressbar"
                  aria-label={t.download.downloading}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={st?.percent ?? 0}
                  className="relative h-2 w-16 shrink-0 overflow-hidden rounded-full bg-[#333333]"
                >
                  <span
                    className="absolute inset-y-0 left-0 bg-[#16883F]"
                    style={{ width: `${st?.percent ?? 0}%` }}
                  />
                </div>
              )}
              <span className="text-[11px] leading-tight text-[#FFCC80]">
                {needsAacConfirmation
                  ? t.download.opusUnavailableQuestion
                  : t.download.opusFailedAacQuestion}
              </span>
              <button
                type="button"
                onClick={() => {
                  void download(track, (local) => {
                    onDownloaded?.(local);
                    onFeedback?.(t.download.added({ title: local.title }));
                  }, "aac", isPodcast ? podcastQuality : undefined);
                }}
                aria-label={`${t.download.useAac}: ${track.title}`}
                title={t.download.useAac}
                className="min-h-[32px] shrink-0 rounded-full bg-[#1DB954] px-3 text-[11px] font-bold text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
              >
                {t.download.useAac}
              </button>
            </div>
          );
          return (
            <li
              key={track.id}
              className={queue ? "flex flex-wrap select-none [-webkit-touch-callout:none]" : "flex flex-wrap"}
              data-format-track-id={track.id}
              {...(queue ? trackMenu.triggerProps(track) : {})}
            >
              <div className={`relative flex min-h-[72px] min-w-0 basis-full items-center gap-3 rounded-lg px-2 py-2 sm:gap-4 sm:px-4 ${qualityMenuOpen ? "z-30" : ""}`}>
              {/* Cover button: the whole row plays, no download waited for. */}
              <button
                type="button"
                onClick={() => onPlay?.(track)}
                title={t.externalSearch.playTrack({ title: track.title })}
                aria-label={t.externalSearch.playTrack({ title: track.title })}
                className="absolute inset-0 rounded-lg transition-colors hover:bg-[#181818] focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
              />
              <span className="pointer-events-none relative z-10 hidden w-6 shrink-0 text-right text-sm text-[#B3B3B3] tabular-nums sm:block">
                {index + 1}
              </span>
              <Image
                src={track.cover}
                alt=""
                aria-hidden="true"
                width={48}
                height={48}
                unoptimized
                className="pointer-events-none relative z-10 h-12 w-12 shrink-0 rounded object-cover"
              />
              <span className="pointer-events-none relative z-10 flex min-w-0 flex-1 flex-col text-left">
                <span className="truncate text-[15px] font-medium text-white">{track.title || "?"}</span>
                <span className="truncate text-sm text-[#B3B3B3]">
                  {track.artist || ""}{track.album ? ` • ${track.album}` : ""}
                </span>
                {showError && st?.message && (
                  <span role="alert" className="mt-1 flex max-w-[28rem] flex-col gap-1 text-xs text-white">
                    {st.youtubeBlocked && <YoutubeBlockHint />}
                    <span className="truncate">
                      {t.download.failedPrefix} {st.message.slice(0, 200)}
                    </span>
                  </span>
                )}
                {isDone && (
                  <span role="status" className="mt-1 text-xs font-medium text-[#1DB954]">
                    {t.download.done}
                  </span>
                )}
              </span>
              {!isPodcast && (
              <span
                className="pointer-events-auto relative z-10 hidden shrink-0 sm:block"
                onClick={() => onPlay?.(track)}
              >
                {(() => {
                  const fmt = downloadedFormats?.[track.id] ?? formats[track.id];
                  if (fmt === undefined) return <span className="text-xs text-[#8A8A8A] opacity-50">…</span>;
                  if (fmt === null) return null;
                  return (
                    <CodecBadge
                      codec={fmt.codec}
                      bitrate={fmt.bitrate}
                      title={t.externalSearch.codecTitle({
                        codec: fmt.codec,
                        ext: fmt.ext || "-",
                        rate: fmt.sampleRate ? `${Math.round(fmt.sampleRate / 1000)} kHz` : "-",
                      })}
                    />
                  );
                })()}
              </span>
              )}
              {isPodcast && videoHeight ? (
                <span className="pointer-events-none relative z-10 hidden shrink-0 sm:block">
                  <VideoQualityBadge height={videoHeight} />
                </span>
              ) : null}
              <span className="pointer-events-none relative z-10 hidden shrink-0 text-sm tabular-nums text-[#B3B3B3] sm:block">
                {formatDuration(track.duration)}
              </span>
              <button
                type="button"
                onClick={() => onToggleLike(track)}
                aria-pressed={liked}
                aria-label={
                  liked
                    ? t.trackList.unlikeTrack({ title: track.title })
                    : t.trackList.likeTrack({ title: track.title })
                }
                title={liked ? t.trackList.unlikeTitle : t.trackList.likeTitle}
                className={`relative z-10 flex h-9 w-9 min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] hover:bg-[#282828] ${
                  liked ? "text-[#FF6B81]" : "text-[#B3B3B3] hover:text-[#FF6B81]"
                }`}
              >
                <HeartIcon className="h-5 w-5" filled={liked} />
              </button>
              <button
                type="button"
                onClick={() => handleTogglePicker(track.id)}
                aria-expanded={pickerOpen}
                aria-label={t.trackList.addToList({ title: track.title })}
                title={t.trackList.addToListTitle}
                className="relative z-10 flex h-9 w-9 min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] hover:bg-[#282828] hover:text-white"
              >
                <PlusIcon className="h-5 w-5" />
              </button>
              {/* A div, not a span: the download button and the progress bar
                  carry block content, and a span may not hold a div. */}
              <div className={`relative flex shrink-0 flex-col items-end gap-2 ${qualityMenuOpen ? "z-40" : ""}`} data-quality-menu>
                {isSpotify ? (
                  <SpotifyBadge label={badgeLabel} />
                ) : isInstagram ? (
                  <span className="inline-flex items-center rounded-full bg-[#E1306C] px-1.5 py-0.5 text-[9px] font-bold text-white" role="img" aria-label={badgeLabel}>
                    IG
                  </span>
                ) : isPodcast ? (
                  <span className="inline-flex items-center" role="img" aria-label={badgeLabel}>
                    <PodcastBadge className="h-4 w-4" />
                  </span>
                ) : (
                  <YoutubeBadge label={badgeLabel} purple={isLinkYoutube} />
                )}
                {downloadsEnabled && <div className="relative flex items-center gap-1">
                {isPodcast ? (
                  canRetryAsAac ? aacRetryControls :
                  alreadyDownloaded || isDone ? (
                    <button
                      type="button"
                      disabled
                      aria-label={`${t.download.done}: ${track.title}`}
                      className="cursor-default rounded-full bg-[#3A3A3A] px-4 py-2 text-xs font-bold text-[#B3B3B3]"
                    >
                      {t.download.done}
                    </button>
                  ) : isDownloading ? (
                    queued ? (
                      <div role="progressbar" aria-label={t.download.queued} className="relative flex h-9 w-28 items-center justify-center overflow-hidden rounded-full bg-[#333333] text-xs font-bold text-white">
                        <span className="absolute inset-y-0 left-0 w-full animate-pulse bg-[#F5C518]/60" />
                        <span className="relative">{t.download.queued}</span>
                      </div>
                    ) : (
                      <div role="progressbar" aria-label={t.download.downloading} aria-valuemin={0} aria-valuemax={100} aria-valuenow={st?.percent ?? 0} className="relative flex h-9 w-28 items-center justify-center overflow-hidden rounded-full bg-[#333333] text-xs font-bold text-white">
                        <span className="absolute inset-y-0 left-0 bg-[#F5C518] transition-[width]" style={{ width: `${st?.percent ?? 0}%` }} />
                        <span className="relative">{st?.percent ?? 0}%</span>
                      </div>
                    )
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => handleToggleQualityMenu(track.id)}
                        aria-expanded={qualityMenuOpen}
                        aria-haspopup="menu"
                        aria-label={`${t.download.action} ${track.title}`}
                        title={t.externalSearch.downloadQuality}
                        className="flex min-h-[36px] items-center justify-center rounded-full bg-[#F5C518] px-4 text-xs font-bold text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F5C518]"
                      >
                        {t.download.action}
                      </button>
                      {qualityMenuOpen && (
                        <ul role="menu" aria-label={t.externalSearch.downloadQuality} className="absolute right-0 top-full z-50 mt-1 w-44 overflow-hidden rounded-lg border border-[#3E3E3E] bg-[#202020] py-1 shadow-xl">
                          {PODCAST_QUALITIES.map((q) => (
                            <li key={q} role="none">
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setQualityMenuFor(null);
                                  onPodcastQualityChange?.(q);
                                  void download(track, (local) => {
                                    onDownloaded?.(local);
                                    onFeedback?.(t.download.added({ title: local.title }));
                                  }, undefined, q);
                                }}
                                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-[#383838] focus-visible:outline-2 focus-visible:outline-[#F5C518]"
                              >
                                <span>{q === "audio" ? t.externalSearch.audioOnly : t.externalSearch.videoQuality({ height: q })}</span>
                                {q === podcastQuality && (
                                  <span className="shrink-0 text-[10px] font-bold text-[#F5C518]">{t.externalSearch.defaultQualityTag}</span>
                                )}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )
                ) : canRetryAsAac ? (
                  aacRetryControls
                ) : isDownloading && st.phase === "matching" ? (
                  <div role="progressbar" aria-label={t.download.matching} className="relative flex h-9 w-28 items-center justify-center overflow-hidden rounded-full bg-[#333333] text-xs font-bold text-white">
                    <span className="absolute inset-y-0 left-0 w-full animate-pulse bg-[#16883F]/60" />
                    <span className="relative">{t.download.matching}</span>
                  </div>
                ) : isDownloading ? (
                  queued ? (
                    <div role="progressbar" aria-label={t.download.queued} className="relative flex h-9 w-28 items-center justify-center overflow-hidden rounded-full bg-[#333333] text-xs font-bold text-white">
                      <span className="absolute inset-y-0 left-0 w-full animate-pulse bg-[#16883F]/60" />
                      <span className="relative">{t.download.queued}</span>
                    </div>
                  ) : (
                    <div role="progressbar" aria-label={t.download.downloading} aria-valuemin={0} aria-valuemax={100} aria-valuenow={st?.percent ?? 0} className="relative flex h-9 w-28 items-center justify-center overflow-hidden rounded-full bg-[#333333] text-xs font-bold text-white">
                      <span className="absolute inset-y-0 left-0 bg-[#16883F] transition-[width]" style={{ width: `${st?.percent ?? 0}%` }} />
                      <span className="relative">{st?.percent ?? 0}%</span>
                    </div>
                  )
                ) : <button
                  type="button"
                  disabled={alreadyDownloaded || isDone}
                  onClick={async () => {
                    await download(track, (local) => {
                      onDownloaded?.(local);
                      onFeedback?.(t.download.added({ title: local.title }));
                    });
                  }}
                  aria-label={
                    alreadyDownloaded || isDone
                      ? `${t.download.done}: ${track.title}`
                      : isError
                        ? `${t.download.failedPrefix} ${track.title}`
                        : `${t.download.action} ${track.title}`
                  }
                  className={`flex min-h-[36px] items-center justify-center rounded-full px-4 text-xs font-bold transition-colors focus-visible:outline-2 ${accent.ring} ${
                    showError
                      ? "bg-[#FF0000] text-white hover:bg-[#FF6B6B] hover:text-black"
                      : alreadyDownloaded || isDone
                        ? "cursor-default bg-[#3A3A3A] text-[#B3B3B3]"
                        : `${accent.fill} hover:scale-105 disabled:opacity-60`
                  }`}
                >
                  {alreadyDownloaded || isDone ? t.download.done : t.download.action}
                </button>}
                {showError && (
                  <button
                    type="button"
                    onClick={() => clearError(track.id)}
                    aria-label={`${t.externalSearch.dismissError}: ${track.title}`}
                    title={t.externalSearch.dismissError}
                    className="text-[11px] text-[#B3B3B3] underline hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                  >
                    {t.externalSearch.dismissError}
                  </button>
                )}
                </div>}
              </div>
              </div>
              {pickerOpen && (
                <div className="min-w-0 basis-full pl-1 sm:pl-10">
                  {playlists.length === 0 ? (
                    <p className="rounded-lg bg-[#181818] px-3 py-2 text-sm text-[#B3B3B3]">
                      {t.trackList.createFirst}
                    </p>
                  ) : (
                    <div className="rounded-lg bg-[#181818] p-2">
                      <div className="flex items-center gap-2 pl-2 pr-1 pt-1">
                        <p className="min-w-0 flex-1 text-sm font-medium text-white">
                          {t.trackList.whichList}
                        </p>
                        <button
                          type="button"
                          onClick={handleClosePicker}
                          aria-label={t.trackList.closePicker}
                          title={t.trackList.closePicker}
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                        >
                          <CloseIcon className="h-4 w-4" />
                        </button>
                      </div>
                      <ul className="plk-scroll mt-1 flex max-h-64 flex-col gap-1 overflow-y-auto" role="list" aria-label={t.trackList.whichList}>
                        {playlists.map((p) => {
                          const contains =
                            p.trackIds.includes(track.id) ||
                            (p.importedTracks ?? []).some((imp) => imp.id === track.id);
                          return (
                            <li key={p.id}>
                              <button
                                type="button"
                                onClick={() => {
                                  const message = onAddToPlaylist(p.id, track);
                                  setPickerMessage(message);
                                }}
                                aria-label={`${p.name} (${t.playlistPanel.trackCount({ count: playlistTrackCount(p) })})`}
                                className="flex min-h-[56px] w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[#282828] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                              >
                                <img
                                  src={playlistArtwork(p)}
                                  alt=""
                                  loading="lazy"
                                  className="h-10 w-10 shrink-0 rounded object-cover"
                                />
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate text-sm font-semibold text-white">
                                    {p.name}
                                  </span>
                                  <span className="block text-xs text-[#B3B3B3]">
                                    {t.playlistPanel.trackCount({ count: playlistTrackCount(p) })}
                                  </span>
                                </span>
                                {contains ? (
                                  <CheckIcon className="h-5 w-5 shrink-0 text-[#1DB954]" />
                                ) : (
                                  <PlusIcon className="h-5 w-5 shrink-0 text-[#B3B3B3]" />
                                )}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                      {pickerMessage && (
                        <p role="status" aria-live="polite" className="px-2 pb-1 pt-1 text-sm text-[#B3B3B3]">
                          {pickerMessage}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {trackMenu.menu && queue && (() => {
        const track = trackMenu.menu.item;
        const liked = likedIdSet.has(track.id);
        return (
          <TrackActionMenu
            x={trackMenu.menu.x}
            y={trackMenu.menu.y}
            touch={trackMenu.menu.touch}
            title={decodeHtmlEntities(track.title)}
            artist={decodeHtmlEntities(track.artist)}
            cover={track.cover}
            duration={track.duration}
            liked={liked}
            likeLabel={liked ? t.trackList.unlikeTitle : t.trackList.likeTitle}
            addLabel={t.trackList.addToListTitle}
            onClose={trackMenu.close}
            onQueue={() => {
              const result = queue.addExternal(track);
              if (result === "idle") onPlay?.(track);
              return result;
            }}
            onToggleLike={() => onToggleLike(track)}
            onAddToPlaylist={() => {
              trackMenu.close();
              setPickerFor(track.id);
              setPickerMessage(null);
            }}
          />
        );
      })()}
      <div ref={sentinelRef} className="min-h-[4px]">
        {isLoadingMore ? (
          <p role="status" className="py-4 text-center text-[15px] text-[#B3B3B3]">
            {t.externalSearch.loadingMore}
          </p>
        ) : loadMoreError && hasMore && onLoadMore ? (
          <div className="flex flex-wrap items-center justify-center gap-3 py-4">
            <p role="alert" className="text-sm text-[#FFB4BC]">{loadMoreError}</p>
            <button
              type="button"
              onClick={() => onLoadMore()}
              className="min-h-[36px] rounded-full border border-[#727272] px-4 text-sm font-bold text-white transition-colors hover:border-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
            >
              {t.discover.retryMore}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
