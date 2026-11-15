"use client";

import type { DownloadState } from "../hooks/use-download";
import type { WeeklyPicksState } from "../hooks/use-weekly-picks";
import type { AudioFormat } from "../lib/audio-format";
import { decodeHtmlEntities } from "../lib/html-entities";
import type { ExternalTrack } from "../lib/types";
import { seedDisplayName } from "../lib/weekly-picks";
import { CheckIcon, DownloadIcon, HeartIcon, PauseIcon, PlayIcon } from "./icons";
import { useI18n } from "./locale-provider";
import { TrackActionMenu, useTrackActionMenu, useTrackQueue } from "./track-action-menu";
import { TrackCover } from "./track-cover";

/**
 * File-name pattern a download produces: the same transform as the server's
 * displayBase and external-results' candidate stem, "title - artist", 80
 * chars, file-name cleanup, lowercase. Matches the disk library's stems, so a
 * song downloaded under another source id still reads as downloaded.
 */
function trackStemKey(track: ExternalTrack): string {
  const title = decodeHtmlEntities(track.title);
  const artist = decodeHtmlEntities(track.artist);
  const joined = [title, artist].filter(Boolean).join(" - ").slice(0, 80);
  const cleaned = joined.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return (cleaned || "parca").toLowerCase();
}

interface WeeklyPicksProps {
  state: WeeklyPicksState;
  onRetry: () => void;
  /** The playing song's id, matched against the picks. */
  playingId: string | null;
  isPlaying: boolean;
  likedIds: string[];
  downloadedIds: string[];
  /** File-name stems in the folder; catches downloads without a search-id record. */
  downloadedStems?: string[];
  downloadStates: Record<string, DownloadState>;
  downloadsEnabled: boolean;
  onPlay: (track: ExternalTrack) => void;
  /** Starts the list, or pauses and resumes it once one of its songs plays. */
  onPlayAll: () => void;
  onToggleLike: (track: ExternalTrack) => void;
  onDownload: (track: ExternalTrack, format?: AudioFormat) => void;
  /**
   * Phones have no hover: the like and download buttons stay off the narrow
   * tiles, and a long press opens the song's menu instead.
   */
  touch?: boolean;
}

/** Shown while the first answers are on their way; the same footprint as the list. */
function PlaceholderTiles({ cover, columns }: { cover: string; columns: string }) {
  return (
    <ul aria-hidden="true" className={`mt-4 grid ${columns} gap-x-3 gap-y-1`}>
      {Array.from({ length: 8 }, (_, index) => (
        <li key={index} className="flex items-center gap-3 p-2">
          <span className={`${cover} shrink-0 animate-pulse rounded bg-[#282828]`} />
          <span className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="h-3.5 w-3/4 animate-pulse rounded-full bg-[#282828]" />
            <span className="h-3 w-1/2 animate-pulse rounded-full bg-[#202020]" />
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * "Weekly picks" on the home page: eight songs chosen from the user's
 * listening, renewed every Monday. Purple, like the other places Turkify
 * suggests something (smart shuffle, the queue).
 */
export function WeeklyPicks({
  state,
  onRetry,
  playingId,
  isPlaying,
  likedIds,
  downloadedIds,
  downloadedStems = [],
  downloadStates,
  downloadsEnabled,
  onPlay,
  onPlayAll,
  onToggleLike,
  onDownload,
  touch = false,
}: WeeklyPicksProps) {
  const { t } = useI18n();
  const cover = touch ? "h-12 w-12" : "h-14 w-14";
  // Phones: two columns of four. Computers: four columns on a wide window.
  const columns = touch ? "grid-cols-2" : "grid-cols-1 sm:grid-cols-2 xl:grid-cols-4";
  const queue = useTrackQueue();
  const trackMenu = useTrackActionMenu<ExternalTrack>();
  if (state.status === "hidden") return null;

  const picks = state.status === "ready" ? state.tracks : [];
  const listPlaying = playingId !== null && picks.some((track) => track.id === playingId);
  const subtitle =
    state.status === "loading"
      ? t.weeklyPicks.loading
      : state.status === "ready" && picks.length > 0 && state.seeds.length > 0
        ? `${t.weeklyPicks.because({ artists: state.seeds.slice(0, 3).map(seedDisplayName) })}. ${t.weeklyPicks.refreshes}`
        : null;

  return (
    <section aria-labelledby="weekly-picks-title" aria-busy={state.status === "loading"}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="weekly-picks-title" className="text-xl font-bold sm:text-2xl">
          {t.weeklyPicks.title}
        </h2>
        {picks.length > 0 && (
          <button
            type="button"
            onClick={onPlayAll}
            className="flex h-9 shrink-0 items-center gap-2 rounded-full bg-[#A855F7] pr-4 pl-3 text-sm font-bold text-black transition-[background-color,transform] duration-150 hover:scale-[1.03] hover:bg-[#B97BFA] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#A855F7]"
          >
            {listPlaying && isPlaying ? <PauseIcon className="h-5 w-5" /> : <PlayIcon className="h-5 w-5" />}
            {listPlaying && isPlaying ? t.player.pause : t.weeklyPicks.playAll}
          </button>
        )}
      </div>
      {subtitle && <p className="mt-1 text-sm text-[#B3B3B3]">{subtitle}</p>}

      {state.status === "loading" && <PlaceholderTiles cover={cover} columns={columns} />}
      {state.status === "few-listens" && (
        <p className="mt-3 text-[15px] text-[#B3B3B3]">{t.weeklyPicks.fewListens}</p>
      )}
      {state.status === "ready" && picks.length === 0 && (
        <p className="mt-3 text-[15px] text-[#B3B3B3]">{t.weeklyPicks.none}</p>
      )}
      {state.status === "error" && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-[#FFB4BC]">
            {t.weeklyPicks.failed({ reason: state.error })}
          </p>
          <button
            type="button"
            onClick={onRetry}
            className="h-9 rounded-full border border-[#727272] px-4 text-sm font-bold text-white transition-colors hover:border-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#A855F7]"
          >
            {t.weeklyPicks.retry}
          </button>
        </div>
      )}

      {picks.length > 0 && (
        <ul className={`mt-4 grid ${columns} gap-x-3 gap-y-1`}>
          {picks.map((track) => {
            const title = decodeHtmlEntities(track.title);
            const artist = decodeHtmlEntities(track.artist);
            const current = track.id === playingId;
            const liked = likedIds.includes(track.id);
            const download = downloadStates[track.id];
            const downloaded =
              downloadedIds.includes(track.id) ||
              downloadedStems.includes(trackStemKey(track)) ||
              download?.stage === "done";
            const downloading = download?.stage === "downloading" || download?.stage === "queued";
            const downloadFailed = download?.stage === "error" || download?.stage === "needs-aac-confirmation";
            return (
              <li key={track.id}>
                <div
                  {...(queue ? trackMenu.triggerProps(track) : {})}
                  className={`group relative rounded-md p-2 transition-colors ${
                    current ? "bg-[#A855F7]/10" : "hover:bg-[#282828]/70"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onPlay(track)}
                    aria-label={current && isPlaying ? `${t.player.pause}: ${title}` : t.home.playTrack({ title })}
                    title={`${title} · ${artist}`}
                    className="flex w-full min-w-0 items-center gap-3 rounded text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#A855F7]"
                  >
                    <span className={`relative ${cover} shrink-0 overflow-hidden rounded`}>
                      <TrackCover src={track.cover} className={`${cover} rounded`} />
                      <span
                        className={`absolute inset-0 flex items-center justify-center bg-black/50 text-white transition-opacity duration-150 ${
                          current ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                        }`}
                      >
                        {current && isPlaying ? <PauseIcon className="h-6 w-6" /> : <PlayIcon className="h-6 w-6" />}
                      </span>
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className={`truncate text-[15px] text-white ${current ? "font-bold" : "font-medium"}`}>{title}</span>
                      {/* The buttons sit on this line, so the title keeps the full width. */}
                      <span className={`truncate text-[13px] text-[#B3B3B3] ${touch ? "" : downloadsEnabled ? "pr-[5.25rem]" : "pr-11"}`}>{artist}</span>
                    </span>
                  </button>
                  {!touch && (
                    <span className="absolute right-2 bottom-0 flex items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => onToggleLike(track)}
                        aria-label={liked ? t.trackList.unlikeTrack({ title }) : t.trackList.likeTrack({ title })}
                        title={liked ? t.trackList.unlikeTitle : t.trackList.likeTitle}
                        aria-pressed={liked}
                        className={`h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[#A855F7] ${
                          liked ? "flex text-[#FF5A79]" : "hidden text-[#B3B3B3] hover:text-white group-hover:flex group-focus-within:flex"
                        }`}
                      >
                        <HeartIcon className="h-[22px] w-[22px]" filled={liked} />
                      </button>
                      {downloadsEnabled && (
                        <button
                          type="button"
                          disabled={downloaded || downloading}
                          onClick={() => onDownload(track, download?.stage === "needs-aac-confirmation" ? "aac" : undefined)}
                          aria-label={downloaded ? `${t.download.done}: ${title}` : `${t.download.action} ${title}`}
                          title={downloadFailed ? download?.message ?? t.download.action : downloaded ? t.download.done : t.download.action}
                          className={`h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[#A855F7] ${
                            downloadFailed
                              ? "flex text-[#FF6B6B]"
                              : downloaded
                                ? "flex cursor-default text-[#A855F7]"
                                : downloading
                                  ? "flex animate-pulse text-white"
                                  : "hidden text-[#B3B3B3] hover:text-white group-hover:flex group-focus-within:flex"
                          }`}
                        >
                          {downloaded ? <CheckIcon className="h-[22px] w-[22px]" /> : <DownloadIcon className="h-[22px] w-[22px]" />}
                        </button>
                      )}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {trackMenu.menu && queue && (() => {
        const track = trackMenu.menu.item;
        const liked = likedIds.includes(track.id);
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
            onClose={trackMenu.close}
            onQueue={() => {
              const result = queue.addExternal(track);
              if (result === "idle") onPlay(track);
              return result;
            }}
            onToggleLike={() => onToggleLike(track)}
          />
        );
      })()}
    </section>
  );
}
