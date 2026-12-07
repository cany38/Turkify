"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExternalTrack, LocalTrack, Playlist, Track } from "../lib/types";
import { formatDuration } from "../data/tracks";
import { playlistArtwork, playlistTrackCount } from "../lib/playlist-art";
import { resolvePlaylistMembership } from "./playlist-panel";
import { CheckIcon, CloseIcon, DownloadIcon, HeartIcon, MusicIcon, PlusIcon, TrashIcon , PodcastBadge, SpotifyLogo, YoutubeLogo } from "./icons";
import { useI18n } from "./locale-provider";
import { ConfirmDialog } from "./confirm-dialog";
import { useFormatInfo } from "../hooks/use-format-info";
import type { DownloadState } from "../hooks/use-download";
import { YoutubeBlockHint } from "./youtube-block-hint";
import { buildFormatCacheKey, DEFAULT_AUDIO_FORMAT, type AudioFormat } from "../lib/audio-format";
import { PODCAST_QUALITIES, DEFAULT_PODCAST_QUALITY, type PodcastQuality } from "../lib/podcast";
import { inferDownloadedFormatInfo, readStoredFormatInfo } from "../lib/format-info-cache";
import { readFormatQueueResult } from "../lib/format-queue";
import { CodecBadge, VideoQualityBadge } from "./quality-badge";
import { TrackCover } from "./track-cover";
import { TrackActionMenu, useTrackActionMenu, useTrackQueue } from "./track-action-menu";
import type { FormatInfo } from "../lib/format-info-cache";
import { resolveTrackLikeState } from "../lib/library-identity";

/**
 * How many once-seen rows keep their place for the format cache. Rows are
 * unobserved after their first sighting, so this only bounds memory.
 */
const VISIBLE_FORMAT_ID_CAP = 400;

interface TrackListDownloadTools {
  tracks: ExternalTrack[];
  audioFormat: AudioFormat;
  downloadedIds: string[];
  downloadedFormats: Record<string, FormatInfo>;
  states: Record<string, DownloadState>;
  bulkRunning: boolean;
  /** Podcast rows open a quality menu; picking one updates the remembered default. */
  podcastQuality?: PodcastQuality;
  onPodcastQualityChange?: (quality: PodcastQuality) => void;
  download: (
    track: ExternalTrack,
    onSaved: (local: LocalTrack) => void,
    formatOverride?: AudioFormat,
    podcastOptions?: { quality: PodcastQuality; podcast: true },
  ) => Promise<boolean>;
  onDownloaded: (track: LocalTrack) => void;
}

interface TrackListProps {
  tracks: Track[];
  likedIds: string[];
  currentTrackId: string | null;
  isPlaying: boolean;
  playlists: Playlist[];
  emptyMessage: string;
  /** Resolved playlist sizes from the library; raw ids can include stale aliases. */
  playlistTrackCounts?: Map<string, number>;
  isLoading?: boolean;
  /** Playlist mode: trash removes from that playlist only, no confirmation. */
  showRemove?: { playlistId: string };
  /** Hides the row's trash (the liked list removes via the heart); the long-press menu still offers delete. */
  hideRemove?: boolean;
  onPlay: (track: Track) => void;
  onToggleLike: (trackId: string) => void;
  onAddToPlaylist: (playlistId: string, trackId: string) => string;
  onRemoveTrack: (track: Track) => void;
  onRemoveFromPlaylist?: (playlistId: string, trackId: string) => void;
  downloadTools?: TrackListDownloadTools;
}

export function TrackList({
  tracks = [],
  likedIds = [],
  currentTrackId,
  playlists = [],
  emptyMessage,
  playlistTrackCounts,
  isLoading = false,
  showRemove,
  hideRemove,
  onPlay,
  onToggleLike,
  onAddToPlaylist,
  onRemoveTrack,
  onRemoveFromPlaylist,
  downloadTools,
}: TrackListProps) {
  const [pickerFor, setPickerFor] = useState<string | null>(null);
  const [pickerMessage, setPickerMessage] = useState<string | null>(null);
  // A video row opens its quality menu instead of downloading straight away.
  const [qualityMenuFor, setQualityMenuFor] = useState<string | null>(null);
  // Library deletion is irreversible (the downloaded file goes too), so it
  // always passes through the confirm dialog before reaching onRemoveTrack.
  const [pendingRemove, setPendingRemove] = useState<Track | null>(null);
  const [visibleFormatIds, setVisibleFormatIds] = useState<string[]>([]);
  const listRef = useRef<HTMLUListElement | null>(null);
  const scrollPosRef = useRef<number | null>(null);
  const prevTrackCountRef = useRef(tracks.length);

  // Preserve scroll position when a song is removed so window never jumps to top
  useEffect(() => {
    if (tracks.length < prevTrackCountRef.current && scrollPosRef.current !== null) {
      const targetY = scrollPosRef.current;
      scrollPosRef.current = null;
      requestAnimationFrame(() => {
        window.scrollTo({ top: targetY, behavior: "instant" as ScrollBehavior });
      });
    }
    prevTrackCountRef.current = tracks.length;
  }, [tracks.length]);

  const preserveScrollAndExecute = useCallback((action: () => void, blurActive = true) => {
    scrollPosRef.current = window.scrollY || document.documentElement.scrollTop;
    if (blurActive && listRef.current?.contains(document.activeElement)) {
      (document.activeElement as HTMLElement)?.blur();
    }
    action();
  }, []);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const pickerReturnFocusRef = useRef<HTMLElement | null>(null);
  const pickerWasOpen = useRef(false);

  // Opening the picker moves focus into it; closing returns it to the row's
  // plus button when the picker was opened from there.
  useEffect(() => {
    if (pickerFor !== null) {
      pickerWasOpen.current = true;
      const frame = requestAnimationFrame(() => {
        pickerRef.current
          ?.querySelector<HTMLElement>("button, input, [tabindex]")
          ?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    }
    if (pickerWasOpen.current) {
      pickerWasOpen.current = false;
      pickerReturnFocusRef.current?.focus({ preventScroll: true });
    }
  }, [pickerFor]);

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

  const handleConfirmRemove = useCallback(() => {
    if (pendingRemove) {
      preserveScrollAndExecute(() => onRemoveTrack(pendingRemove));
      setPendingRemove(null);
    }
  }, [pendingRemove, preserveScrollAndExecute, onRemoveTrack]);

  const handleCancelRemove = useCallback(() => {
    setPendingRemove(null);
  }, []);

  // Long press (phones) or right click (computers) opens the song's menu.
  const queue = useTrackQueue();
  const trackMenu = useTrackActionMenu<Track>();
  const { menu: trackMenuAnchor, close: closeTrackMenu } = trackMenu;

  // Same scroll-preserving removal as the row button, but kept as a stable
  // handler: the menu is rendered inside an inline IIFE, and calling a
  // ref-reading callback from there looks like a render-time ref read.
  const handleMenuRemove = useCallback(() => {
    const item = trackMenuAnchor?.item;
    if (!item) return;
    closeTrackMenu();
    if (showRemove && onRemoveFromPlaylist) {
      preserveScrollAndExecute(() => onRemoveFromPlaylist(showRemove.playlistId, item.id));
    } else {
      preserveScrollAndExecute(() => setPendingRemove(item), false);
    }
  }, [trackMenuAnchor, closeTrackMenu, showRemove, onRemoveFromPlaylist, preserveScrollAndExecute]);
  const { t } = useI18n();
  const downloadTracks = useMemo(
    () => downloadTools?.tracks ?? [],
    [downloadTools?.tracks],
  );
  const downloadTrackIds = useMemo(
    () => downloadTracks.map((track) => track.id),
    [downloadTracks],
  );
  const downloadById = useMemo(
    () => new Map(downloadTracks.map((track) => [track.id, track])),
    [downloadTracks],
  );
  const downloadedIds = useMemo(
    () => new Set(downloadTools?.downloadedIds ?? []),
    [downloadTools?.downloadedIds],
  );
  const likedIdSet = useMemo(
    () => new Set(likedIds ?? []),
    [likedIds],
  );

  // A playlist may hold hundreds of tracks. One observer feeds only visible
  // rows to the format queue; a once-seen row stays listed for the cache.
  // Rows render from the filtered tracks prop, so re-observe when they change.
  useEffect(() => {
    const root = listRef.current;
    if (!root || downloadTrackIds.length === 0) return;
    const nodes = Array.from(
      root.querySelectorAll<HTMLElement>("[data-download-track-id]"),
    );
    if (typeof IntersectionObserver === "undefined") {
      const timer = window.setTimeout(() => setVisibleFormatIds(downloadTrackIds), 0);
      return () => window.clearTimeout(timer);
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entered = entries
          .filter((entry) => entry.isIntersecting)
          .map((entry) => (entry.target as HTMLElement).dataset.downloadTrackId)
          .filter((id): id is string => Boolean(id));
        if (entered.length === 0) return;
        setVisibleFormatIds((previous) => {
          const merged = Array.from(new Set([...previous, ...entered]));
          // A once-seen row stays listed for the cache, but not forever: a
          // long session through big lists would grow this without end.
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
  }, [downloadTrackIds, tracks]);

  const visibleIdSet = useMemo(() => new Set(visibleFormatIds), [visibleFormatIds]);
  // A podcast row wears a video-quality chip, never a codec one: probing its
  // format is a yt-dlp run whose result nothing shows.
  const formatTargets = useMemo(
    () => downloadTracks.filter(
      (track) => visibleIdSet.has(track.id) && !downloadTools?.downloadedFormats[track.id] && !track.podcast,
    ),
    [downloadTracks, downloadTools?.downloadedFormats, visibleIdSet],
  );
  const audioFormat = downloadTools?.audioFormat ?? DEFAULT_AUDIO_FORMAT;
  const formats = useFormatInfo(formatTargets, audioFormat);
  // A row whose id left the visibility cap is no longer probed, but its probe
  // already answered and is kept in the persistent cache. Reading that answer
  // back keeps the badge from falling to "…" after a long scroll. The parsed
  // cache lives in memory, but rebuilding the map on every render is still
  // waste, so it is rebuilt only when a probe lands or the list changes.
  const storedFormats = useMemo(
    () => readStoredFormatInfo(),
    [formats, downloadTracks, visibleFormatIds],
  );

  if (isLoading) {
    return (
      <ul aria-label={t.trackList.listLabel} aria-busy="true" className="flex flex-col gap-1 py-2">
        {Array.from({ length: 6 }, (_, index) => (
          <li key={index} className="flex min-h-[64px] items-center gap-3 rounded-lg px-2 py-2 sm:px-4">
            <span className="h-12 w-12 shrink-0 animate-pulse rounded bg-[#282828]" />
            <span className="flex min-w-0 flex-1 flex-col gap-2">
              <span className="h-4 w-48 max-w-[70%] animate-pulse rounded bg-[#282828]" />
              <span className="h-3 w-32 max-w-[50%] animate-pulse rounded bg-[#202020]" />
            </span>
            <span className="h-3 w-10 shrink-0 animate-pulse rounded bg-[#202020]" />
          </li>
        ))}
      </ul>
    );
  }

  if (tracks.length === 0) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="my-4 flex flex-col items-center justify-center rounded-2xl border border-[#282828] bg-[#181818]/60 px-6 py-12 text-center"
      >
        <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-[#242424] text-[#808080] ring-1 ring-white/10">
          <MusicIcon className="h-7 w-7 stroke-[1.5]" />
        </div>
        <p className="max-w-md text-base font-medium text-[#D1D1D1]">
          {emptyMessage}
        </p>
      </div>
    );
  }

  return (
    <>
    <ul ref={listRef} className="flex flex-col" aria-label={t.trackList.listLabel}>
      {tracks.map((track, index) => {
        const isCurrent = currentTrackId === track.id;
        const isLiked = Boolean(
          (track.externalId && likedIdSet.has(track.externalId)) || likedIdSet.has(track.id),
        );
        const likeId = (track.externalId && likedIdSet.has(track.externalId))
          ? track.externalId
          : (likedIdSet.has(track.id) ? track.id : (track.externalId ?? track.id));
        const likeState = { id: likeId, liked: isLiked };
        const liked = isLiked;
        const pickerOpen = pickerFor === track.id;
        const downloadTrack = downloadById.get(track.id);
        const qualityMenuOpen = qualityMenuFor === track.id;
        const isPodcastDownload = Boolean(downloadTrack?.podcast);
        const downloadState = downloadTrack ? downloadTools?.states?.[downloadTrack.id] : undefined;
        const isDownloading = downloadState?.stage === "downloading" || downloadState?.stage === "queued";
        const isDownloadError = downloadState?.stage === "error";
        const needsAacConfirmation = downloadState?.stage === "needs-aac-confirmation";
        const isVideoDownload =
          isPodcastDownload && (downloadTools?.podcastQuality ?? DEFAULT_PODCAST_QUALITY) !== "audio";
        const canRetryAsAac =
          !isVideoDownload &&
          (needsAacConfirmation || Boolean(isDownloadError && downloadState?.aacRetryAvailable));
        const isDownloaded = Boolean(
          downloadTrack &&
            (downloadedIds.has(downloadTrack.id) || downloadState?.stage === "done"),
        );
        // Disk tracks (including Likes) resolve their format from the extension; download-queue tracks use the queue's richer info.
        const diskFile = "fileName" in track ? track : undefined;
        const isPodcast = Boolean(track.podcast);
        const isPodcastVideo = Boolean(diskFile?.podcast && diskFile?.videoHeight);
        // A video the user added: it carries a picture but no quality record.
        const isLocalVideo = Boolean((diskFile?.hasVideo || (track.source === "local" && track.hasVideo)) && !diskFile?.podcast);
        const showVideoChip = isPodcastVideo || isLocalVideo;
        const localFileName = diskFile?.fileName ?? (track.source === "local" ? track.fileName : undefined);
        const inferred = localFileName
          ? inferDownloadedFormatInfo(localFileName, diskFile?.fileSize, diskFile?.duration ?? track.duration, Boolean(diskFile?.videoHeight || isLocalVideo))
          : undefined;
        const showCodecChip = !isPodcast && !isLocalVideo && Boolean(downloadTrack || inferred);
        const formatKey = downloadTrack ? buildFormatCacheKey(audioFormat, downloadTrack) : "";
        const format = downloadTrack
          ? downloadTools?.downloadedFormats?.[downloadTrack.id]
            ?? formats[downloadTrack.id]
            ?? readFormatQueueResult(formatKey)
            ?? storedFormats[formatKey]
            ?? inferred
          : inferred;
        const codecTitle = format
          ? t.externalSearch.codecTitle({
              codec: format.codec,
              ext: format.ext || "-",
              rate: format.sampleRate ? `${Math.round(format.sampleRate / 1000)} kHz` : "-",
            })
          : undefined;
        return (
          <li
            key={track.id}
            className={queue ? "flex flex-wrap select-none [-webkit-touch-callout:none]" : "flex flex-wrap"}
            {...(downloadTrack ? { "data-download-track-id": downloadTrack.id } : {})}
            {...(queue ? trackMenu.triggerProps(track) : {})}
          >
            <div
              className={`relative flex min-h-[64px] min-w-0 basis-full items-center gap-1 rounded-lg px-2 py-2 sm:gap-4 sm:px-4 ${
                isCurrent ? "bg-[#282828]" : ""
              }`}
            >
              <button
                type="button"
                onClick={() => onPlay(track)}
                title={t.trackList.playTrack({ title: track.title })}
                aria-label={t.trackList.playTrack({ title: track.title })}
                className="absolute inset-0 rounded-lg transition-colors hover:bg-[#282828]/60 focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
              />
              <span className="pointer-events-none relative z-10 hidden w-6 shrink-0 text-right text-sm text-[#B3B3B3] tabular-nums sm:block">
                {index + 1}
              </span>
              <span className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center gap-3 text-left">
              <TrackCover
                src={track.cover}
                fallbackSrc={track.fallbackCover}
                className="h-12 w-12 shrink-0 rounded"
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-2 text-[15px] font-medium text-white">
                  <span className="min-w-0 truncate">{track.title || "?"}</span>
                  {track.source === "local" && track.podcast && (
                    <span className="shrink-0" role="img" aria-label={t.trackList.badgePodcast}>
                      <PodcastBadge className="h-4 w-4" />
                    </span>
                  )}
                  {track.source === "local" && !track.podcast && track.origin && (
                    <span
                      className="shrink-0"
                      role="img"
                      aria-label={track.origin === "spotify" ? t.trackList.badgeSpotify : t.trackList.badgeYoutube}
                    >
                      {track.origin === "spotify"
                        ? <SpotifyLogo className="h-4 w-4" />
                        : <YoutubeLogo className="h-4 w-4" />}
                    </span>
                  )}
                </span>
                <span className="truncate text-sm text-[#B3B3B3]">
                  {track.artist || ""}{track.album ? ` • ${track.album}` : ""}
                </span>
                {(showCodecChip || showVideoChip) && (
                  <span className="mt-1 flex min-h-4 items-center gap-1 sm:hidden">
                    {format === undefined && !showVideoChip ? (
                      <span className="text-[10px] text-[#8A8A8A]">…</span>
                    ) : showCodecChip && format ? (
                      <CodecBadge codec={format.codec} bitrate={format.bitrate} title={codecTitle} />
                    ) : null}
                    {showVideoChip ? (
                      <VideoQualityBadge
                      height={diskFile?.videoHeight}
                      label={isLocalVideo ? inferred?.ext : undefined}
                      title={isLocalVideo ? codecTitle : undefined}
                    />
                    ) : null}
                  </span>
                )}
                {isDownloadError && !isDownloaded && downloadState?.message && (
                  <span role="alert" className="mt-1 flex max-w-[24rem] flex-col gap-1 text-[11px] text-[#FFB4BC]">
                    {downloadState.youtubeBlocked && <YoutubeBlockHint />}
                    <span className="truncate">
                      {t.download.failedPrefix} {downloadState.message}
                    </span>
                  </span>
                )}
              </span>
              </span>
              {(showCodecChip || showVideoChip) && (
                <span
                  className="pointer-events-auto relative z-10 hidden min-w-[72px] shrink-0 items-center justify-end gap-1 sm:flex"
                  onClick={() => onPlay(track)}
                >
                  {format === undefined && !showVideoChip ? (
                    <span className="text-xs text-[#8A8A8A]">…</span>
                  ) : showCodecChip && format ? (
                    <CodecBadge codec={format.codec} bitrate={format.bitrate} title={codecTitle} />
                  ) : null}
                  {showVideoChip ? (
                    <VideoQualityBadge
                      height={diskFile?.videoHeight}
                      label={isLocalVideo ? inferred?.ext : undefined}
                      title={isLocalVideo ? codecTitle : undefined}
                    />
                  ) : null}
                </span>
              )}
              <span className="pointer-events-none relative z-10 hidden shrink-0 text-sm text-[#B3B3B3] tabular-nums sm:block">
                {formatDuration(track.duration)}
              </span>
              <div className="relative z-20 flex shrink-0 items-center gap-0.5 sm:gap-1">
              {downloadTrack && downloadTools && (
                <>
                {canRetryAsAac && (
                  <span className="mr-1 flex max-w-[18rem] items-center gap-2">
                    <span className="text-[11px] leading-tight text-[#FFCC80]">
                      {needsAacConfirmation
                        ? t.download.opusUnavailableQuestion
                        : t.download.opusFailedAacQuestion}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void downloadTools.download(
                          downloadTrack,
                          downloadTools.onDownloaded,
                          "aac",
                          isPodcastDownload ? { quality: downloadTools.podcastQuality ?? DEFAULT_PODCAST_QUALITY, podcast: true } : undefined,
                        );
                      }}
                      aria-label={`${t.download.useAac}: ${track.title}`}
                      title={t.download.useAac}
                      className="min-h-[32px] shrink-0 rounded-full bg-[#1DB954] px-3 text-[11px] font-bold text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
                    >
                      {t.download.useAac}
                    </button>
                  </span>
                )}
                {!canRetryAsAac && isPodcastDownload && !isDownloaded && !isDownloading ? (
                  <span className={`relative flex items-center ${qualityMenuOpen ? "z-40" : ""}`}>
                    <button
                      type="button"
                      disabled={downloadTools.bulkRunning}
                      onClick={() => handleToggleQualityMenu(track.id)}
                      aria-expanded={qualityMenuOpen}
                      aria-haspopup="menu"
                      aria-label={`${t.download.action} ${track.title}`}
                      title={t.externalSearch.downloadQuality}
                      className="flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] disabled:cursor-default"
                    >
                      <DownloadIcon className="h-5 w-5" />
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
                                downloadTools.onPodcastQualityChange?.(q);
                                void downloadTools.download(
                                  downloadTrack,
                                  (local) => downloadTools.onDownloaded(local),
                                  undefined,
                                  { quality: q, podcast: true },
                                );
                              }}
                              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-[#383838] focus-visible:outline-2 focus-visible:outline-[#F5C518]"
                            >
                              <span>{q === "audio" ? t.externalSearch.audioOnly : t.externalSearch.videoQuality({ height: q })}</span>
                              {q === (downloadTools.podcastQuality ?? DEFAULT_PODCAST_QUALITY) && (
                                <span className="shrink-0 text-[10px] font-bold text-[#F5C518]">{t.externalSearch.defaultQualityTag}</span>
                              )}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </span>
                ) : !canRetryAsAac && <button
                  type="button"
                  disabled={isDownloading || isDownloaded || downloadTools.bulkRunning}
                  onClick={() => {
                    void downloadTools.download(downloadTrack, (local) => {
                      downloadTools.onDownloaded(local);
                    });
                  }}
                  aria-label={
                    isDownloaded
                      ? `${t.download.done}: ${track.title}`
                      : isDownloading
                        ? `${t.download.downloading}: ${track.title}`
                      : isDownloadError
                        ? `${t.download.failedPrefix} ${track.title}`
                        : `${t.download.action} ${track.title}`
                  }
                  title={
                    isDownloaded
                      ? t.download.done
                      : isDownloading
                        ? t.download.downloading
                        : isDownloadError
                          ? t.download.failedPrefix
                          : t.download.action
                  }
                  className={`flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] disabled:cursor-default ${
                    isDownloaded
                      ? "text-[#1DB954]"
                      : isDownloading
                        ? "bg-[#282828] text-[#1DB954]"
                      : isDownloadError
                        ? "text-[#FF0000] hover:bg-[#282828] hover:text-[#FF6B6B]"
                        : "text-[#B3B3B3] hover:bg-[#282828] hover:text-white"
                  }`}
                >
                  {isDownloaded ? (
                    <CheckIcon className="h-5 w-5" />
                  ) : (
                    <DownloadIcon className={`h-5 w-5 ${isDownloading ? "animate-pulse" : ""}`} />
                  )}
                </button>}
                </>
              )}
              <button
                type="button"
                onClick={() => onToggleLike(likeState.id)}
                aria-pressed={liked}
                aria-label={
                  liked
                    ? t.trackList.unlikeTrack({ title: track.title })
                    : t.trackList.likeTrack({ title: track.title })
                }
                title={liked ? t.trackList.unlikeTitle : t.trackList.likeTitle}
                className={`flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] hover:bg-[#282828] ${
                  liked ? "text-[#FF6B81]" : "text-[#B3B3B3] hover:text-[#FF6B81]"
                }`}
              >
                <HeartIcon className="h-5 w-5" filled={liked} />
              </button>
                <button
                  type="button"
                  onClick={(event) => {
                    if (!pickerOpen) pickerReturnFocusRef.current = event.currentTarget;
                    handleTogglePicker(track.id);
                  }}
                  aria-expanded={pickerOpen}
                  aria-label={t.trackList.addToList({ title: track.title })}
                  title={t.trackList.addToListTitle}
                  className="flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-full text-[#B3B3B3] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] hover:bg-[#282828] hover:text-white"
                >
                  <PlusIcon className="h-5 w-5" />
                </button>
                {!hideRemove && (
                  <button
                    type="button"
                    onClick={() => {
                      if (showRemove && onRemoveFromPlaylist) {
                        preserveScrollAndExecute(() => onRemoveFromPlaylist(showRemove.playlistId, track.id));
                      } else {
                        preserveScrollAndExecute(() => setPendingRemove(track), false);
                      }
                    }}
                    aria-label={
                      showRemove
                        ? t.trackList.removeFromList({ title: track.title })
                        : t.trackList.removeFromLibrary({ title: track.title })
                    }
                    title={
                      showRemove
                        ? t.trackList.removeFromListTitle
                        : t.trackList.removeFromLibraryTitle
                    }
                    className="flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-full text-[#B3B3B3] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] hover:bg-[#282828] hover:text-white"
                  >
                    <TrashIcon className="h-5 w-5" />
                  </button>
                )}
              </div>
            </div>
            {pickerOpen && (
              <div className="min-w-0 basis-full pl-1 sm:pl-10">
                {playlists.length === 0 ? (
                  <p className="rounded-lg bg-[#181818] px-3 py-2 text-sm text-[#B3B3B3]">
                    {t.trackList.createFirst}
                  </p>
                ) : (
                  <div className="rounded-lg bg-[#181818] p-2" ref={pickerRef}>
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
                        const membership = resolvePlaylistMembership(p, track);
                        const contains = membership.contains;
                        const visibleCount =
                          playlistTrackCounts?.get(p.id) ?? playlistTrackCount(p);
                        return (
                          <li key={p.id}>
                            <button
                              type="button"
                              onClick={() => {
                                const message = onAddToPlaylist(p.id, membership.toggleId);
                                setPickerMessage(message);
                              }}
                              aria-pressed={contains}
                              aria-label={`${p.name} (${t.playlistPanel.trackCount({ count: visibleCount })})`}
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
                                  {t.playlistPanel.trackCount({ count: visibleCount })}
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
        const likeState = resolveTrackLikeState(likedIds, track);
        return (
          <TrackActionMenu
            x={trackMenu.menu.x}
            y={trackMenu.menu.y}
            touch={trackMenu.menu.touch}
            title={track.title}
            artist={track.artist}
            cover={track.cover}
            fallbackCover={track.fallbackCover}
            duration={track.duration}
            liked={likeState.liked}
            likeLabel={likeState.liked ? t.trackList.unlikeTitle : t.trackList.likeTitle}
            addLabel={t.trackList.addToListTitle}
            removeLabel={showRemove ? t.trackList.removeFromListTitle : t.trackList.removeFromLibraryTitle}
            onClose={trackMenu.close}
            onQueue={() => {
              const result = queue.addTrack(track);
              if (result === "idle") onPlay(track);
              return result;
            }}
            onToggleLike={() => onToggleLike(likeState.id)}
            onAddToPlaylist={() => {
              trackMenu.close();
              setPickerFor(track.id);
              setPickerMessage(null);
            }}
            onRemove={handleMenuRemove}
          />
        );
      })()}
      {pendingRemove && (
        <ConfirmDialog
          title={t.trackList.removeConfirmTitle({ title: pendingRemove.title })}
          message={t.trackList.removeConfirmMessage}
          confirmLabel={t.trackList.removeConfirmAction}
          cancelLabel={t.trackList.removeConfirmCancel}
          onConfirm={handleConfirmRemove}
          onCancel={handleCancelRemove}
        />
      )}
    </>
  );
}
