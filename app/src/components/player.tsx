"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { SmartNotice } from "../lib/smart-queue";
import { SONG_SPEED_MAX, VIDEO_SPEED_MAX, isVideoTrack } from "../lib/podcast";

/** How long a shuffle/repeat notice stays above the controls. */
const NOTICE_MS = 2600;

/**
 * Short notices above the play controls. One per kind: pressing again renews
 * it; two different notices stack (older on top) instead of overlapping.
 */
function useSmartNotices() {
  const [notices, setNotices] = useState<{ id: number; kind: SmartNotice }[]>([]);
  const seqRef = useRef(0);
  const timersRef = useRef(new Map<SmartNotice, number>());
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
    };
  }, []);
  const push = useCallback((kinds: SmartNotice[] | void) => {
    if (!kinds) return;
    for (const kind of kinds) {
      seqRef.current += 1;
      const id = seqRef.current;
      setNotices((prev) => [...prev.filter((notice) => notice.kind !== kind), { id, kind }]);
      const timers = timersRef.current;
      window.clearTimeout(timers.get(kind));
      timers.set(kind, window.setTimeout(() => {
        setNotices((prev) => prev.filter((notice) => notice.id !== id));
        timers.delete(kind);
      }, NOTICE_MS));
    }
  }, []);
  return { notices, push };
}

/** How long a failed suggestion request stays above the controls. */
const SUGGESTION_ERROR_MS = 6000;

/** The latest suggestion failure, shown for a while; each failure has its own id. */
function useSuggestionError(error: { id: number; message: string } | null | undefined) {
  const [hiddenId, setHiddenId] = useState(0);
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setHiddenId(error.id), SUGGESTION_ERROR_MS);
    return () => window.clearTimeout(timer);
  }, [error]);
  return error && error.id !== hiddenId ? error : null;
}
import Image from "next/image";
import type { Playlist, RepeatMode, Track } from "../lib/types";
import type { ShuffleMode } from "../lib/smart-queue";
import { playlistArtwork, playlistTrackCount } from "../lib/playlist-art";
import { resolvePlaylistMembership } from "./playlist-panel";
import type { RemixSettings } from "../lib/audio-effects";
import { DEFAULT_REMIX, heardSeconds, isDefaultRemix, readTrackRemixForTrack } from "../lib/audio-effects";
import type { RemixExportFormat } from "../lib/remix-export";
import { formatDuration, formatTotalDuration } from "../data/tracks";
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  DotsIcon,
  DownloadIcon,
  HeartIcon,
  MuteIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  PrevIcon,
  RepeatIcon,
  RemixIcon,
  ShuffleIcon,
  TrashIcon,
  VideoIcon,
  VolumeIcon,
} from "./icons";
import { PODCAST_QUALITIES, type PodcastQuality } from "../lib/podcast";
import { useI18n } from "./locale-provider";
import { YoutubeBlockHint } from "./youtube-block-hint";
import { isYoutubeBlockError } from "../lib/youtube-block-hint";
import { useRemixExport } from "../hooks/use-remix-export";

/**
 * Player-bar title with a gentle marquee when it does not fit: eases to the
 * end, pauses and eases back. A fitting title stays still. The cycle scales
 * with the distance (~35 px/s per direction) so long titles never scroll
 * faster than short ones.
 */
function MarqueeText({ text }: { text: string }) {
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [shift, setShift] = useState<number | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    const inner = textRef.current;
    if (!container || !inner) return;
    const measure = () => {
      const overflow = inner.scrollWidth - container.clientWidth;
      setShift(overflow > 2 ? overflow : null);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [text]);

  // Forward run is 38% of the keyframe cycle; 9.5 ≈ 25 px/s × 0.38⁻¹.
  const durationSec = shift === null ? 0 : Math.max(16, Math.round(shift / 9.5));

  return (
    <span ref={containerRef} className="min-w-0 flex-1 overflow-hidden">
      <span
        ref={textRef}
        className={shift !== null ? "plk-marquee" : "block truncate"}
        style={
          shift !== null
            ? ({ "--marquee-shift": `-${shift}px`, animationDuration: `${durationSec}s` } as CSSProperties)
            : undefined
        }
      >
        {text}
      </span>
    </span>
  );
}

interface PlayerProps {
  currentTrack: Track | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  playerError: string | null;
  /** Remote source address resolving; audio has not started yet. */
  isResolving: boolean;
  canGoNext: boolean;
  canGoPrev: boolean;
  repeatMode: RepeatMode;
  onToggle: () => void;
  onSeek: (seconds: number) => void;
  onVolume: (value: number) => void;
  onToggleMute: () => void;
  onNext: () => void;
  onPrev: () => void;
  /** Returns notices to show when purple shuffle cannot suggest right now. */
  onCycleRepeat: () => SmartNotice[] | void;
  onCycleShuffle: () => SmartNotice[] | void;
  shuffleMode: ShuffleMode;
  isSmartSuggestion: boolean;
  /** Why the last suggestion request failed; shown briefly with its real reason. */
  suggestionError?: { id: number; message: string } | null;
  /** Player-initiated radio notice (general-library fallback, mode changes). */
  radioNotice?: { id: number; kind: SmartNotice } | null;
  /** Navigation key that closes the open menu on page change. */
  navKey: string;
  isLiked: boolean;
  onToggleLike: () => void;
  menuPlaylists: Playlist[];
  playlistDurations: Map<string, number>;
  /** Resolved playlist sizes from the library; raw ids can include stale aliases. */
  playlistTrackCounts?: Map<string, number>;
  onAddToPlaylist: (playlistId: string, trackId: string) => string;
  onRemoveCurrent: () => void;
  menuDownloadable: boolean;
  menuDownloaded: boolean;
  menuDownloading: boolean;
  menuDownloadError: string | null;
  /** The playing track is a podcast: the download opens a quality menu. */
  menuPodcast: boolean;
  menuPodcastQuality: PodcastQuality;
  onPodcastQualityChange: (quality: PodcastQuality) => void;
  onDownloadCurrent: (quality?: PodcastQuality) => void;
  /** The current track has a video picture; the bar offers a show/hide toggle. */
  hasVideo: boolean;
  videoOpen: boolean;
  onToggleVideo: () => void;
  onDismissError: () => void;
  remix: RemixSettings;
  onRemix: (next: RemixSettings) => void;
  onSaveTrackRemix: () => boolean;
  /** Host-only: the remix export section saves through the host's server. */
  downloadsEnabled?: boolean;
  leveler: boolean;
  onLeveler: (on: boolean) => void;
  levelerFailed: boolean;
  keyboardOpen?: boolean;
}

export function Player({
  currentTrack,
  isPlaying,
  currentTime,
  duration,
  volume,
  muted,
  playerError,
  isResolving,
  canGoNext,
  canGoPrev,
  repeatMode,
  onToggle,
  onSeek,
  onVolume,
  onToggleMute,
  onNext,
  onPrev,
  onCycleRepeat,
  onCycleShuffle,
  shuffleMode,
  isSmartSuggestion,
  suggestionError,
  radioNotice,
  navKey,
  isLiked,
  onToggleLike,
  menuPlaylists,
  playlistDurations,
  playlistTrackCounts,
  onAddToPlaylist,
  onRemoveCurrent,
  menuDownloadable,
  menuDownloaded,
  menuDownloading,
  menuDownloadError,
  menuPodcast,
  menuPodcastQuality,
  onPodcastQualityChange,
  onDownloadCurrent,
  hasVideo,
  videoOpen,
  onToggleVideo,
  onDismissError,
  remix,
  onRemix,
  onSaveTrackRemix,
  downloadsEnabled = true,
  leveler,
  onLeveler,
  levelerFailed,
  keyboardOpen = false,
}: PlayerProps) {
  const { locale, t } = useI18n();
  const { notices: smartNotices, push: pushNotices } = useSmartNotices();
  useEffect(() => {
    if (radioNotice) pushNotices([radioNotice.kind]);
  }, [radioNotice, pushNotices]);
  const visibleSuggestionError = useSuggestionError(suggestionError);
  const max =
    duration > 0 ? duration : Math.max(0, currentTrack?.duration ?? 0);
  // A stream has an object URL and no file name; a downloaded/library track is
  // resolvable, so its raw catalog id in trackIds is a real membership.
  const currentTrackOnDisk =
    currentTrack?.source === "library" ||
    (currentTrack?.source === "local" &&
      (currentTrack.fileName !== undefined || currentTrack.objectUrl === undefined));
  const rawPlaylistTrackIdsVisible = Boolean(currentTrackOnDisk) || menuDownloaded;

  const [remixOpen, setRemixOpen] = useState(false);
  const [remixSaveResult, setRemixSaveResult] = useState<{ trackId: string; ok: boolean } | null>(null);
  const remixExport = useRemixExport();
  const [remixFormat, setRemixFormat] = useState<RemixExportFormat>("wav");
  const [folderEditing, setFolderEditing] = useState(false);
  const [folderDraft, setFolderDraft] = useState("");
  const [folderError, setFolderError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuKeyAtOpen, setMenuKeyAtOpen] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerMessage, setPickerMessage] = useState<string | null>(null);
  const [downloadQualityOpen, setDownloadQualityOpen] = useState(false);
  // The menu belongs to the page+track it opened on; a navigation or track
  // change closes it. The key mismatch hides it immediately, the render-time
  // reset below drops the open flag so returning never reopens it.
  const menuKey = `${navKey}:${currentTrack?.id ?? "none"}`;
  const menuVisible = menuOpen && menuKeyAtOpen === menuKey;
  if (menuOpen && menuKeyAtOpen !== menuKey) {
    setMenuOpen(false);
    setDownloadQualityOpen(false);
  }
  const toggleMenu = () => {
    if (!menuVisible) {
      setMenuKeyAtOpen(menuKey);
      setPickerOpen(false);
      setPickerMessage(null);
      setDownloadQualityOpen(false);
      setMenuOpen(true);
      return;
    }
    setMenuOpen(false);
  };
  const remixButtonRef = useRef<HTMLButtonElement | null>(null);
  const remixPanelRef = useRef<HTMLDivElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const menuPanelRef = useRef<HTMLDivElement | null>(null);
  const slidersRef = useRef<HTMLDivElement | null>(null);
  const volumeWrapRef = useRef<HTMLDivElement | null>(null);
  const remixActive = !isDefaultRemix(remix);
  const exportStatus = remixExport.status;
  const exportBusy = exportStatus.phase === "rendering" || exportStatus.phase === "saving";
  const exportDir = remixExport.dirInfo;
  // A song with no saved setting can always save the current one, normal
  // speed included, so it stops following the general preset. A saved song
  // shows the button only once the setting differs from what it saved.
  // Reading the per-track remix touches localStorage and parses the whole
  // record, so it is cached per track instead of running on every render (the
  // player re-renders a few times a second while the time ticks).
  const trackDefault = useMemo(
    () => (currentTrack ? readTrackRemixForTrack(currentTrack) : null),
    // A save rewrites the stored value, so the read has to happen again.
    [currentTrack, remixSaveResult],
  );
  const showSaveDefault = currentTrack !== null &&
    (trackDefault === null ||
      remix.speed !== trackDefault.speed ||
      remix.reverb !== trackDefault.reverb ||
      remix.bass !== trackDefault.bass);

  useEffect(() => {
    if (!remixOpen) return;
    // Opening the panel moves the focus into it; the trigger sits after it in
    // the DOM, so Tab alone would never reach the panel's controls.
    remixPanelRef.current?.focus({ preventScroll: true });
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        remixPanelRef.current?.contains(target) ||
        remixButtonRef.current?.contains(target)
      ) {
        return;
      }
      setRemixOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setRemixOpen(false);
        remixButtonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [remixOpen]);

  useEffect(() => {
    if (!menuVisible) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        menuPanelRef.current?.contains(target) ||
        menuButtonRef.current?.contains(target)
      ) {
        return;
      }
      setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        menuButtonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuVisible]);

  useEffect(() => {
    const el = volumeWrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      // Wheel over the volume bar: volume changes, the page never scrolls.
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.05 : -0.05;
      const base = muted ? 0 : volume;
      onVolume(base + step);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, [volume, muted, onVolume]);

  useEffect(() => {
    if (!remixOpen) return;
    const root = slidersRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      const input = target?.closest?.('input[type="range"]') as HTMLInputElement | null;
      if (!input || input.disabled) return;
      // Same feel as the volume bar: the wheel scrolls, the page never does.
      e.preventDefault();
      const step = Number(input.step) > 0 ? Number(input.step) : 0.05;
      const min = Number(input.min);
      const max = Number(input.max);
      const raw = Number(input.value) + (e.deltaY < 0 ? step : -step);
      const value = Math.round(Math.min(max, Math.max(min, raw)) * 100) / 100;
      if (input.id === "remix-speed") onRemix({ ...remix, speed: value });
      else if (input.id === "remix-reverb") onRemix({ ...remix, reverb: value });
      else if (input.id === "remix-bass") onRemix({ ...remix, bass: value });
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      root.removeEventListener("wheel", onWheel);
    };
  }, [remixOpen, onRemix, remix]);

  const presets: { label: string; value: RemixSettings }[] = [
    { label: t.remix.presetNormal, value: { speed: 1, reverb: 0, bass: 0 } },
    {
      label: t.remix.presetSlowed,
      value: { speed: 0.8, reverb: 0.2, bass: 0.1 },
    },
    {
      label: t.remix.presetSpedUp,
      value: { speed: 1.15, reverb: 0.1, bass: 0 },
    },
  ];
  const isPresetActive = (value: RemixSettings): boolean =>
    remix.speed === value.speed &&
    remix.reverb === value.reverb &&
    remix.bass === value.bass;

  const speedText = t.remix.speedValue({
    value: String(Math.round(remix.speed * 100) / 100),
  });
  const reverbText = t.remix.percentValue({
    value: Math.round(remix.reverb * 100),
  });
  const bassText = t.remix.percentValue({
    value: Math.round(remix.bass * 100),
  });

  return (
    <div
      role="region"
      aria-label={t.player.regionLabel}
      className={`fixed inset-x-0 bottom-[57px] z-30 border-t border-[#282828] bg-[#181818] px-4 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] md:bottom-0 md:h-20 md:py-0 ${keyboardOpen ? "max-md:hidden" : ""}`}
    >
      {playerError && (
        <div
          role="alert"
          className="absolute inset-x-4 bottom-[calc(100%+0.5rem)] mx-auto flex max-w-3xl items-center gap-2 rounded-lg bg-[#282828] px-3 py-2 text-sm text-white shadow-xl"
        >
          <div className="flex flex-1 flex-col gap-1.5">
            {isYoutubeBlockError(playerError) && <YoutubeBlockHint />}
            <p>{playerError}</p>
          </div>
          <button
            type="button"
            onClick={onDismissError}
            aria-label={t.player.dismissError}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>
      )}
      {remixOpen && (
        <div
          ref={remixPanelRef}
          role="dialog"
          tabIndex={-1}
          aria-labelledby="remix-title"
          className="absolute bottom-[calc(100%+0.5rem)] left-1/2 z-40 max-h-[calc(100vh-8rem)] w-[min(19rem,calc(100vw-2rem))] -translate-x-1/2 overflow-y-auto rounded-lg border border-[#282828] bg-[#282828] p-4 shadow-xl"
        >
          <h2 id="remix-title" className="text-sm font-bold text-white">
            {t.remix.title}
          </h2>
          <div className="mt-2 flex flex-wrap gap-2">
            {presets.map((preset) => {
              const active = isPresetActive(preset.value);
              return (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => onRemix({ ...preset.value })}
                  aria-pressed={active}
                  className={`flex min-h-[44px] items-center justify-center rounded-full px-3 text-xs font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] ${
                    active
                      ? "bg-white text-black"
                      : "bg-[#181818] text-[#B3B3B3] hover:text-white"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          <div ref={slidersRef} className="mt-3 flex flex-col gap-3">
            <div>
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="remix-speed"
                  className="text-sm text-[#B3B3B3]"
                >
                  {t.remix.speedLabel}
                </label>
                <span
                  aria-hidden="true"
                  className="text-sm text-white tabular-nums"
                >
                  {speedText}
                </span>
              </div>
              <input
                id="remix-speed"
                type="range"
                min={0.5}
                // A video's picture follows the sound at any rate, so its
                // ceiling is 2x; a song's slider stays where it always was.
                max={isVideoTrack(currentTrack) ? VIDEO_SPEED_MAX : SONG_SPEED_MAX}
                step={0.05}
                value={remix.speed}
                onChange={(e) =>
                  onRemix({ ...remix, speed: Number(e.target.value) })
                }
                aria-valuetext={speedText}
                className="h-[22px] w-full accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
              />
            </div>
            <div>
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="remix-reverb"
                  className="text-sm text-[#B3B3B3]"
                >
                  {t.remix.reverbLabel}
                </label>
                <span
                  aria-hidden="true"
                  className="text-sm text-white tabular-nums"
                >
                  {reverbText}
                </span>
              </div>
              <input
                id="remix-reverb"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={remix.reverb}
                onChange={(e) =>
                  onRemix({ ...remix, reverb: Number(e.target.value) })
                }
                aria-valuetext={reverbText}
                className="h-[22px] w-full accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
              />
            </div>
            <div>
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="remix-bass"
                  className="text-sm text-[#B3B3B3]"
                >
                  {t.remix.bassLabel}
                </label>
                <span
                  aria-hidden="true"
                  className="text-sm text-white tabular-nums"
                >
                  {bassText}
                </span>
              </div>
              <input
                id="remix-bass"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={remix.bass}
                onChange={(e) =>
                  onRemix({ ...remix, bass: Number(e.target.value) })
                }
                aria-valuetext={bassText}
                className="h-[22px] w-full accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
              />
            </div>
          </div>
          <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onRemix({ ...DEFAULT_REMIX })}
            className="mt-1 flex min-h-[44px] w-full items-center justify-center rounded-full px-4 text-sm font-bold text-[#B3B3B3] transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            {t.remix.reset}
          </button>
          {showSaveDefault && (
            <button
              type="button"
              onClick={() => {
                if (currentTrack) setRemixSaveResult({ trackId: currentTrack.id, ok: onSaveTrackRemix() });
              }}
              className="min-h-[44px] w-full rounded-full px-3 text-sm font-bold text-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
            >
              {t.remix.saveTrackDefault}
            </button>
          )}
          </div>
          {remixSaveResult?.trackId === currentTrack?.id && remixSaveResult && (
            <p role="status" className="text-center text-xs text-[#B3B3B3]">
              {remixSaveResult.ok ? t.remix.trackDefaultSaved : t.remix.trackDefaultFailed}
            </p>
          )}
          {/* Device-wide like the equalizer: below Reset, which leaves it alone. */}
          <div className="mt-3 flex items-center justify-between gap-3 border-t border-[#3E3E3E] pt-3">
            <div className="min-w-0">
              <p id="remix-leveler-label" className="text-sm text-white">
                {t.remix.levelerLabel}
              </p>
              <p id="remix-leveler-hint" className="mt-0.5 text-xs text-[#B3B3B3]">
                {t.remix.levelerHint}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={leveler}
              aria-labelledby="remix-leveler-label"
              aria-describedby="remix-leveler-hint"
              onClick={() => onLeveler(!leveler)}
              className="flex min-h-[44px] shrink-0 items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
            >
              <span
                aria-hidden="true"
                className={`relative h-6 w-11 rounded-full transition-colors ${
                  leveler ? "bg-[#1DB954]" : "bg-[#535353]"
                }`}
              >
                <span
                  className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${
                    leveler ? "translate-x-5" : ""
                  }`}
                />
              </span>
            </button>
          </div>
          {levelerFailed && (
            <p role="alert" className="mt-1 text-xs text-[#FFB4BC]">
              {t.remix.levelerUnavailable}
            </p>
          )}
          {/* Download only makes sense with a real remix; at default settings
              the file would copy the original. LAN companions save locally
              but never export through the host's folder. */}
          {remixActive && currentTrack && downloadsEnabled && (
            <div className="mt-3 space-y-2 border-t border-[#181818] pt-3">
              <div className="flex items-center gap-2" role="group" aria-label={t.remixExport.formatLabel}>
                <span className="text-[11px] text-[#B3B3B3]">{t.remixExport.formatLabel}:</span>
                {(
                  [
                    { value: "wav" as RemixExportFormat, label: t.remixExport.formatWav },
                    { value: "aac" as RemixExportFormat, label: t.remixExport.formatAac },
                    { value: "mp3" as RemixExportFormat, label: t.remixExport.formatMp3 },
                  ]
                ).map((option) => {
                  const active = remixFormat === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => setRemixFormat(option.value)}
                      aria-pressed={active}
                      disabled={exportBusy}
                      className={`flex min-h-[36px] items-center justify-center rounded-full px-3 text-[11px] font-bold transition-colors focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:opacity-60 ${
                        active
                          ? "bg-white text-black"
                          : "bg-[#181818] text-[#B3B3B3] hover:text-white"
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => void remixExport.exportRemix(currentTrack, remix, remixFormat)}
                disabled={exportBusy}
                className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full bg-[#1DB954] px-4 text-sm font-bold text-black transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:opacity-60"
              >
                <DownloadIcon className="h-4 w-4" />
                {exportBusy
                  ? exportStatus.phase === "rendering"
                    ? t.remixExport.rendering
                    : t.remixExport.saving
                  : t.remixExport.buttonLabel}
              </button>
              <p className="text-[11px] text-[#B3B3B3]">
                {remixFormat === "wav"
                  ? t.remixExport.hint
                  : remixFormat === "aac"
                    ? t.remixExport.hintAac
                    : t.remixExport.hintMp3}
              </p>
              {folderEditing ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void remixExport.changeDir(folderDraft).then((error) => {
                      setFolderError(error);
                      if (!error) setFolderEditing(false);
                    });
                  }}
                  className="flex flex-col gap-1.5"
                >
                  <input
                    type="text"
                    value={folderDraft}
                    onChange={(e) => setFolderDraft(e.target.value)}
                    placeholder={t.remixExport.folderPlaceholder}
                    aria-label={t.remixExport.folderLabel}
                    autoComplete="off"
                    spellCheck={false}
                    className="min-h-[36px] w-full rounded border border-[#404040] bg-[#181818] px-2 text-[11px] text-white placeholder:text-[#B3B3B3]/60 focus:outline-2 focus:outline-[#1DB954]"
                  />
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      className="min-h-[36px] flex-1 rounded-full bg-[#181818] px-3 text-[11px] font-bold text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    >
                      {t.remixExport.folderSave}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setFolderEditing(false);
                        setFolderError(null);
                      }}
                      className="min-h-[36px] flex-1 rounded-full px-3 text-[11px] font-bold text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    >
                      {t.remixExport.folderCancel}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="flex items-center gap-2 text-[11px] text-[#B3B3B3]">
                  <span className="shrink-0">{t.remixExport.folderLabel}:</span>
                  <span className="min-w-0 flex-1 truncate text-white" title={exportDir?.dir ?? ""}>
                    {exportDir ? exportDir.dir : "…"}
                    {exportDir && !exportDir.custom && ` (${t.remixExport.folderDefaultHint})`}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setFolderDraft(exportDir?.dir ?? "");
                      setFolderError(null);
                      setFolderEditing(true);
                    }}
                    className="shrink-0 font-bold text-[#1DB954] hover:underline focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                  >
                    {t.remixExport.folderChange}
                  </button>
                </div>
              )}
              {(folderError ?? exportDir?.problem) && (
                <p role="alert" className="text-[11px] text-[#FFB4BC]">
                  {t.remixExport.errorPrefix} {folderError ?? exportDir?.problem}
                </p>
              )}
              {exportStatus.phase === "done" && (
                <p role="status" className="text-[11px] text-[#1DB954]">
                  {t.remixExport.saved({ name: exportStatus.name })}
                </p>
              )}
              {exportStatus.phase === "error" && (
                <p role="alert" className="text-[11px] text-[#FFB4BC]">
                  {t.remixExport.errorPrefix} {exportStatus.message}
                </p>
              )}
            </div>
          )}
        </div>
      )}
      <div className="mx-auto flex min-h-16 max-w-6xl flex-wrap items-center gap-x-3 gap-y-1 py-1 md:h-20 md:flex-nowrap md:gap-4 md:py-0">
        <div className="flex w-full min-w-0 items-center gap-3 md:w-auto md:max-w-xs md:flex-1">
          {currentTrack ? (
            <>
              <Image
                src={currentTrack.cover}
                alt=""
                width={48}
                height={48}
                unoptimized
                onError={(event) => {
                  if (!currentTrack.fallbackCover) return;
                  const fallback = new URL(currentTrack.fallbackCover, window.location.href).href;
                  if (event.currentTarget.src !== fallback) event.currentTarget.src = fallback;
                }}
                className="h-12 w-12 shrink-0 rounded object-cover"
              />
              <div className="min-w-0 flex-1">
                <p className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium text-white">
                  <MarqueeText text={currentTrack.title} />
                  {isSmartSuggestion && (
                    <span className="shrink-0 rounded-full bg-[#A855F7]/20 px-2 py-0.5 text-[11px] font-bold text-[#A855F7]">
                      {t.player.smartBadge}
                    </span>
                  )}
                </p>
                <p className="truncate text-xs text-[#B3B3B3]">
                  {/* Resolution can take 2-3 seconds; the state prints so the
                      quiet wait never reads as "not playing". */}
                  {isResolving ? t.player.resolving : currentTrack.artist}
                </p>
              </div>
            </>
          ) : (
            <p className="truncate text-sm text-[#B3B3B3]">
              {t.player.emptyHint}
            </p>
          )}
        </div>

        <div className="relative flex w-full min-w-0 flex-col items-center gap-1 md:w-auto md:flex-1">
          {(smartNotices.length > 0 || visibleSuggestionError) && (
            <div
              aria-live="polite"
              className="pointer-events-none absolute bottom-[calc(100%+0.5rem)] left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-1.5"
            >
              {smartNotices.map((notice) => (
                <p
                  key={notice.id}
                  role="status"
                  className="max-w-[min(90vw,24rem)] rounded-full bg-[#A855F7] px-3 py-1.5 text-center text-xs font-semibold text-white shadow-lg"
                >
                  {notice.kind === "list-only"
                    ? t.player.smartListOnly
                    : notice.kind === "repeat-one"
                      ? t.player.smartRepeatOne
                      : notice.kind === "radio-general"
                        ? t.player.radioGeneral
                        : notice.kind === "smart-on"
                          ? t.player.smartOn
                          : t.player.smartOff}
                </p>
              ))}
              {visibleSuggestionError && (
                <p
                  role="alert"
                  className="w-max max-w-[min(90vw,28rem)] rounded-2xl bg-[#E91429] px-3 py-1.5 text-center text-xs font-semibold text-white shadow-lg"
                >
                  {t.player.smartFetchFailed}: {visibleSuggestionError.message}
                </p>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-center gap-1 sm:gap-2">
            {hasVideo && (
              <button
                type="button"
                onClick={onToggleVideo}
                aria-pressed={videoOpen}
                aria-label={videoOpen ? t.player.hideVideo : t.player.showVideo}
                title={videoOpen ? t.player.hideVideo : t.player.showVideo}
                className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] ${
                  videoOpen ? "text-[#F5C518]" : "text-[#B3B3B3] hover:text-white"
                }`}
              >
                <VideoIcon className="h-5 w-5" />
              </button>
            )}
            <button
              ref={remixButtonRef}
              type="button"
              onClick={() => {
                remixExport.resetStatus();
                setFolderEditing(false);
                setFolderError(null);
                setRemixOpen((open) => !open);
              }}
              aria-haspopup="dialog"
              aria-expanded={remixOpen}
              aria-label={t.remix.buttonLabel}
              title={t.remix.buttonLabel}
              className={`flex h-11 w-11 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[#1DB954] ${
                remixActive
                  ? "text-[#1DB954]"
                  : "text-[#B3B3B3] hover:text-white"
              }`}
            >
              <RemixIcon className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={() => pushNotices(onCycleShuffle())}
              aria-label={
                shuffleMode === "off"
                  ? t.player.shuffleOff
                  : shuffleMode === "on"
                    ? t.player.shuffleOn
                    : t.player.smartShuffle
              }
              title={
                shuffleMode === "off"
                  ? t.player.shuffleOff
                  : shuffleMode === "on"
                    ? t.player.shuffleOn
                    : t.player.smartShuffle
              }
              className={`flex h-11 w-11 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] ${
                shuffleMode === "off"
                  ? "text-[#B3B3B3] hover:text-white"
                  : shuffleMode === "on"
                    ? "text-[#1DB954]"
                    : "text-[#A855F7]"
              }`}
            >
              <ShuffleIcon className="h-5 w-5" smart={shuffleMode === "smart"} />
            </button>
            <button
              type="button"
              onClick={onPrev}
              disabled={!currentTrack || !canGoPrev}
              aria-label={t.player.prevTrack}
              title={canGoPrev ? t.player.prevTrack : t.player.noPrevTrack}
              className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <PrevIcon className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={onToggle}
              disabled={!currentTrack}
              aria-label={
                !currentTrack
                  ? t.player.noTrack
                  : isPlaying
                    ? t.player.pause
                    : t.player.play
              }
              title={!currentTrack ? t.player.selectFirst : isPlaying ? t.player.pause : t.player.play}
              className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {isPlaying ? (
                <PauseIcon className="h-5 w-5" />
              ) : (
                <PlayIcon className="h-5 w-5" />
              )}
            </button>
            <button
              type="button"
              onClick={onNext}
              disabled={!currentTrack || !canGoNext}
              aria-label={t.player.nextTrack}
              title={canGoNext ? t.player.nextTrack : t.player.noNextTrack}
              className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <NextIcon className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={() => pushNotices(onCycleRepeat())}
              data-repeat-mode={repeatMode}
              aria-label={
                repeatMode === "off"
                  ? t.player.repeatOff
                  : repeatMode === "context"
                    ? t.player.repeatContext
                    : t.player.repeatOne
              }
              title={
                repeatMode === "off"
                  ? t.player.repeatOff
                  : repeatMode === "context"
                    ? t.player.repeatContext
                    : t.player.repeatOne
              }
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] ${
                repeatMode === "off"
                  ? "text-[#B3B3B3] hover:text-white"
                  : repeatMode === "context"
                    ? "text-[#1DB954]"
                    : "text-[#A855F7]"
              }`}
            >
              <RepeatIcon className="h-5 w-5" one={repeatMode === "one"} />
            </button>
            <div className="relative">
              <button
                ref={menuButtonRef}
                type="button"
                disabled={!currentTrack}
                onClick={toggleMenu}
                aria-haspopup="dialog"
                aria-expanded={menuVisible}
                aria-label={t.player.trackMenu}
                title={t.player.trackMenu}
                className={`flex h-11 w-11 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40 ${
                  menuVisible ? "text-white" : "text-[#B3B3B3] hover:text-white"
                }`}
              >
                <DotsIcon className="h-5 w-5" />
              </button>
              {menuVisible && currentTrack && (
                /*
                 * Anchored by its right edge, not centred on the button.
                 *
                 * The dots sit at the end of the control row, so a panel
                 * centred on them (`left-1/2 -translate-x-1/2 w-max`) hung
                 * half its width past the screen. On a phone the part that
                 * got cut off held the playlist names, their in-list ticks
                 * and the "removed from list" notice - which is why the
                 * add/remove toggle looked like it was missing here, though
                 * it has always been the same handler the rest of the app
                 * uses. Growing leftwards from the button keeps every row on
                 * screen, and the rows carry their labels like the
                 * full-screen player's menu rather than being bare icons.
                 */
                <div
                  ref={menuPanelRef}
                  role="dialog"
                  aria-label={t.player.trackMenu}
                  className="plk-scroll absolute bottom-[calc(100%+0.5rem)] right-0 z-40 max-h-[calc(100dvh-9rem)] w-72 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-lg border border-[#282828] bg-[#282828] p-1 shadow-xl"
                >
                  {menuDownloadable && !menuDownloaded ? (
                    menuPodcast ? (
                      <>
                        <button
                          type="button"
                          disabled={menuDownloading}
                          onClick={() => setDownloadQualityOpen((open) => !open)}
                          aria-expanded={downloadQualityOpen}
                          title={
                            menuDownloading
                              ? t.download.downloading
                              : menuDownloadError ?? t.externalSearch.downloadQuality
                          }
                          className={`flex min-h-[44px] w-full items-center gap-3 rounded-md px-3 text-left text-sm transition-colors hover:bg-[#181818] focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-default ${
                            menuDownloading
                              ? "text-[#1DB954]"
                              : menuDownloadError
                                ? "text-[#FF6B6B]"
                                : "text-white"
                          }`}
                        >
                          <DownloadIcon className={`h-5 w-5 shrink-0 ${menuDownloading ? "animate-pulse" : ""}`} />
                          <span className="truncate">
                            {menuDownloading ? t.download.downloading : t.download.action}
                          </span>
                          <ChevronDownIcon
                            className={`ml-auto h-4 w-4 shrink-0 text-[#B3B3B3] transition-transform ${
                              downloadQualityOpen ? "rotate-180" : ""
                            }`}
                          />
                        </button>
                        {downloadQualityOpen && (
                          <ul className="ml-2 flex flex-col gap-0.5 rounded-md bg-[#181818] p-1">
                            {PODCAST_QUALITIES.map((q) => (
                              <li key={q}>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDownloadQualityOpen(false);
                                    onPodcastQualityChange(q);
                                    onDownloadCurrent(q);
                                  }}
                                  className="flex min-h-[40px] w-full items-center justify-between gap-2 rounded-md px-3 text-left text-sm text-white transition-colors hover:bg-[#282828] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                                >
                                  <span>
                                    {q === "audio"
                                      ? t.externalSearch.audioOnly
                                      : t.externalSearch.videoQuality({ height: q })}
                                  </span>
                                  {q === menuPodcastQuality && (
                                    <span className="shrink-0 text-[10px] font-bold text-[#1DB954]">
                                      {t.externalSearch.defaultQualityTag}
                                    </span>
                                  )}
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={menuDownloading}
                        onClick={() => onDownloadCurrent()}
                        title={menuDownloading ? t.download.downloading : menuDownloadError ?? t.download.action}
                        className={`flex min-h-[44px] w-full items-center gap-3 rounded-md px-3 text-left text-sm transition-colors hover:bg-[#181818] focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-default ${
                          menuDownloading
                            ? "text-[#1DB954]"
                            : menuDownloadError
                              ? "text-[#FF6B6B]"
                              : "text-white"
                        }`}
                      >
                        <DownloadIcon className={`h-5 w-5 shrink-0 ${menuDownloading ? "animate-pulse" : ""}`} />
                        <span className="truncate">
                          {menuDownloading ? t.download.downloading : t.download.action}
                        </span>
                      </button>
                    )
                  ) : menuDownloaded ? (
                    <div className="flex min-h-[44px] items-center gap-3 px-3 text-sm text-[#1DB954]">
                      <CheckIcon className="h-5 w-5 shrink-0" />
                      <span className="truncate">{t.download.done}</span>
                    </div>
                  ) : null}
                  <button
                    type="button"
                    onClick={onToggleLike}
                    aria-pressed={isLiked}
                    title={isLiked ? t.trackList.unlikeTitle : t.trackList.likeTitle}
                    className={`flex min-h-[44px] w-full items-center gap-3 rounded-md px-3 text-left text-sm transition-colors hover:bg-[#181818] focus-visible:outline-2 focus-visible:outline-[#1DB954] ${
                      isLiked ? "text-[#FF6B81]" : "text-white"
                    }`}
                  >
                    <HeartIcon className="h-5 w-5 shrink-0" filled={isLiked} />
                    <span className="truncate">
                      {isLiked ? t.trackList.unlikeTitle : t.trackList.likeTitle}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPickerOpen((open) => !open);
                      setPickerMessage(null);
                    }}
                    aria-expanded={pickerOpen}
                    title={t.trackList.addToListTitle}
                    className="flex min-h-[44px] w-full items-center gap-3 rounded-md px-3 text-left text-sm text-white transition-colors hover:bg-[#181818] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                  >
                    <PlusIcon className="h-5 w-5 shrink-0" />
                    <span className="truncate">{t.trackList.addToListTitle}</span>
                  </button>
                  {pickerOpen && (
                    menuPlaylists.length === 0 ? (
                      <p className="px-3 py-2 text-xs text-[#B3B3B3]">{t.trackList.createFirst}</p>
                    ) : (
                      <div className="rounded-md bg-[#181818] p-1">
                        <ul className="plk-scroll flex max-h-52 flex-col gap-0.5 overflow-y-auto">
                          {menuPlaylists.map((p) => {
                            const membership = resolvePlaylistMembership(p, currentTrack, {
                              rawTrackIdsVisible: rawPlaylistTrackIdsVisible,
                            });
                            const contains = membership.contains;
                            const visibleCount =
                              playlistTrackCounts?.get(p.id) ?? playlistTrackCount(p);
                            const totalDuration = formatTotalDuration(playlistDurations.get(p.id) ?? 0, locale);
                            return (
                              <li key={p.id}>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setPickerMessage(
                                      onAddToPlaylist(p.id, membership.toggleId),
                                    )
                                  }
                                  aria-pressed={contains}
                                  className="flex min-h-[48px] w-full items-center gap-3 rounded-md px-2 py-1 text-left transition-colors hover:bg-[#282828] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                                >
                                  <img
                                    src={playlistArtwork(p)}
                                    alt=""
                                    loading="lazy"
                                    className="h-9 w-9 shrink-0 rounded object-cover"
                                  />
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate text-sm font-semibold text-white">
                                      {p.name}
                                    </span>
                                    <span className="block truncate text-xs text-[#B3B3B3]">
                                      {t.playlistPanel.trackCount({ count: visibleCount })}
                                      {totalDuration && (
                                        <>
                                          {" "}
                                          {totalDuration}
                                        </>
                                      )}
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
                          <p role="status" className="px-2 pb-1 pt-1 text-xs text-[#B3B3B3]">
                            {pickerMessage}
                          </p>
                        )}
                      </div>
                    )
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      onRemoveCurrent();
                      setMenuOpen(false);
                    }}
                    title={t.trackList.removeFromLibraryTitle}
                    className="flex min-h-[44px] w-full items-center gap-3 rounded-md px-3 text-left text-sm text-[#FF6B6B] transition-colors hover:bg-[#181818] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                  >
                    <TrashIcon className="h-5 w-5 shrink-0" />
                    <span className="truncate">{t.trackList.removeFromLibraryTitle}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
          <div className="hidden w-full max-w-xl items-center gap-2 sm:flex">
            <span className="w-10 shrink-0 text-right text-xs text-[#B3B3B3] tabular-nums">
              {formatDuration(heardSeconds(currentTime, remix.speed))}
            </span>
            <label htmlFor="seek" className="sr-only">
              {t.player.seekLabel}
            </label>
            <input
              id="seek"
              type="range"
              min={0}
              max={Math.max(1, Math.floor(max))}
              step={1}
              value={Math.floor(Math.min(currentTime, Math.max(1, Math.floor(max))))}
              disabled={!currentTrack || max <= 0 || isResolving}
              onChange={(e) => onSeek(Number(e.target.value))}
              className="player-range h-[22px] min-w-0 flex-1 accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
            />
            <span className="w-10 shrink-0 text-xs text-[#B3B3B3] tabular-nums">
              {formatDuration(heardSeconds(max, remix.speed))}
            </span>
          </div>
        </div>

        <div
          ref={volumeWrapRef}
          className="hidden min-w-0 flex-1 items-center justify-end gap-2 md:flex md:max-w-xs"
        >
          <button
            type="button"
            onClick={onToggleMute}
            aria-pressed={muted}
            aria-label={muted ? t.player.unmute : t.player.mute}
            title={muted ? t.player.unmute : t.player.mute}
            className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            {muted || volume === 0 ? (
              <MuteIcon className="h-5 w-5" />
            ) : (
              <VolumeIcon className="h-5 w-5" />
            )}
          </button>
          <label htmlFor="volume" className="sr-only">
            {t.player.volumeLabel}
          </label>
          <input
            id="volume"
            type="range"
            min={0}
            max={100}
            step={1}
            value={Math.round((muted ? 0 : volume) * 100)}
            onChange={(e) => onVolume(Number(e.target.value) / 100)}
            className="h-[22px] w-24 accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          />
        </div>
      </div>
      {/* Mobile seek row */}
      <div className="mx-auto flex max-w-6xl items-center gap-2 pb-1 sm:hidden">
        <span className="w-10 shrink-0 text-right text-xs text-[#B3B3B3] tabular-nums">
          {formatDuration(heardSeconds(currentTime, remix.speed))}
        </span>
        <label htmlFor="seek-mobile" className="sr-only">
          {t.player.seekLabel}
        </label>
        <input
          id="seek-mobile"
          type="range"
          min={0}
          max={Math.max(1, Math.floor(max))}
          step={1}
          value={Math.floor(Math.min(currentTime, Math.max(1, Math.floor(max))))}
          disabled={!currentTrack || max <= 0 || isResolving}
          onChange={(e) => onSeek(Number(e.target.value))}
          className="h-[22px] min-w-0 flex-1 accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
        />
        <span className="w-10 shrink-0 text-xs text-[#B3B3B3] tabular-nums">
          {formatDuration(heardSeconds(max, remix.speed))}
        </span>
      </div>
    </div>
  );
}
