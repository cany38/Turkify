"use client";

import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SmartNotice } from "../lib/smart-queue";
import { SmartNoticeStack, useSmartNotices, useSuggestionError, type SuggestionError } from "./smart-notices";
import type { Playlist, RepeatMode, Track } from "../lib/types";
import type { ShuffleMode } from "../lib/smart-queue";
import type { CSSProperties, ReactNode } from "react";
import { formatDuration } from "../data/tracks";
import { heardSeconds } from "../lib/audio-effects";
import { playlistArtwork } from "../lib/playlist-art";
import { resolvePlaylistMembership } from "./playlist-panel";
import {
  CheckIcon,
  ChevronDownIcon,
  DotsIcon,
  DownloadIcon,
  HeartIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  PrevIcon,
  RemixIcon,
  RepeatIcon,
  ShuffleIcon,
  SpeakerIcon,
  TrashIcon,
  TurkifyLogo,
  VideoIcon,
} from "./icons";
import { useI18n } from "./locale-provider";
import { useNavLayer } from "../lib/nav-history";

interface NowPlayingSheetProps {
  open: boolean;
  onClose: () => void;
  /** Opens the remix panel (anchored above the mini bar at z-60). */
  onOpenRemix: () => void;
  contextKicker: string;
  contextTitle: string;
  currentTrack: Track | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  /** Remix speed; the time labels show how long the track lasts as heard. */
  playbackRate: number;
  isResolving: boolean;
  canGoNext: boolean;
  canGoPrev: boolean;
  repeatMode: RepeatMode;
  shuffleMode: ShuffleMode;
  isLiked: boolean;
  /** The current track has a video picture; the header offers a show/hide toggle. */
  hasVideo: boolean;
  videoOpen: boolean;
  onToggleVideo: () => void;
  isSmartSuggestion: boolean;
  /** Why the last suggestion request failed; shown briefly with its real reason. */
  suggestionError?: SuggestionError | null;
  downloadable: boolean;
  downloaded: boolean;
  downloading: boolean;
  menuPlaylists: Playlist[];
  playlistDurations: Map<string, number>;
  /** Resolved playlist sizes from the library; raw ids can include stale aliases. */
  playlistTrackCounts?: Map<string, number>;
  onSeek: (seconds: number) => void;
  onToggle: () => void;
  onNext: () => void;
  onPrev: () => void;
  onCycleRepeat: () => SmartNotice[] | void;
  onCycleShuffle: () => SmartNotice[] | void;
  onToggleLike: () => void;
  onDownload: () => void;
  onAddToPlaylist: (playlistId: string, trackId: string) => string;
  onRemoveCurrent: () => void;
  /** The queue's pill or card, under the track menu button. */
  queuePanel?: ReactNode;
}

const CLOSE_ANIMATION_MS = 340;
const UNMOUNT_AFTER_CLOSE_MS = CLOSE_ANIMATION_MS + 60;

/**
 * Song title with a gentle marquee when it does not fit: measures the
 * overflow, then eases to the end, pauses and eases back. A fitting title
 * stays still. The cycle scales with the distance (~35 px/s per direction)
 * so long titles never scroll faster than short ones.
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

  // Forward run is 38% of the keyframe cycle; 13.3 ≈ 35 px/s × 0.38⁻¹.
  const durationSec = shift === null ? 0 : Math.max(14, Math.round(shift / 13.3));

  return (
    <span ref={containerRef} className="block min-w-0 flex-1 overflow-hidden">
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

/**
 * Spotify-style full-screen now-playing view for touch screens. Opens with a
 * slide-up over the app; closes through the chevron, Escape, or a downward
 * drag (with velocity) from the header or the artwork.
 */
export function NowPlayingSheet({
  open,
  onClose,
  onOpenRemix,
  contextKicker,
  contextTitle,
  currentTrack,
  isPlaying,
  currentTime,
  duration,
  playbackRate,
  isResolving,
  canGoNext,
  canGoPrev,
  repeatMode,
  shuffleMode,
  isLiked,
  hasVideo,
  videoOpen,
  onToggleVideo,
  isSmartSuggestion,
  suggestionError,
  downloadable,
  downloaded,
  downloading,
  menuPlaylists,
  playlistDurations,
  playlistTrackCounts,
  onSeek,
  onToggle,
  onNext,
  onPrev,
  onCycleRepeat,
  onCycleShuffle,
  onToggleLike,
  onDownload,
  onAddToPlaylist,
  onRemoveCurrent,
  queuePanel,
}: NowPlayingSheetProps) {
  const { t } = useI18n();
  const currentTrackOnDisk =
    currentTrack?.source === "library" ||
    (currentTrack?.source === "local" &&
      (currentTrack.fileName !== undefined || currentTrack.objectUrl === undefined));
  const rawPlaylistTrackIdsVisible = Boolean(currentTrackOnDisk) || downloaded;
  const { notices: smartNotices, push: pushNotices } = useSmartNotices();
  const visibleSuggestionError = useSuggestionError(suggestionError);
  const [mounted, setMounted] = useState(open);
  const [entered, setEntered] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [device, setDevice] = useState<{ name: string; type: string } | null>(null);
  // The sheet's own three-dot menu: independent from the mini bar's menu and
  // stays on this screen (no like row here — the title-row heart does that).
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerMessage, setPickerMessage] = useState<string | null>(null);

  // The sheet's own menu and its add-to-list picker sit above the sheet in the
  // back stack; the chevron/tap-away close releases them again.
  useNavLayer("now-playing-menu", open && menuOpen, () => {
    setMenuOpen(false);
    setPickerOpen(false);
  });
  useNavLayer("now-playing-picker", open && menuOpen && pickerOpen, () => setPickerOpen(false));
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const menuPanelRef = useRef<HTMLDivElement | null>(null);
  const raf2Ref = useRef<number | null>(null);
  const dragStartRef = useRef<number | null>(null);
  const dragYRef = useRef(0);
  const lastMoveRef = useRef({ y: 0, t: 0 });
  const velocityRef = useRef(0);

  // The output device lives on the native side (Bluetooth/wired/USB name);
  // polled so a mid-song switch reaches the sheet in a few seconds.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // A slow reply must not let the next tick stack a second request on top.
    let inFlight = false;
    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const response = await fetch("/api/audio-output", { cache: "no-store" });
        if (!response.ok) return;
        const data: unknown = await response.json();
        if (cancelled || typeof data !== "object" || data === null) return;
        const record = data as Record<string, unknown>;
        setDevice({
          name: typeof record.name === "string" ? record.name : "",
          type: typeof record.type === "string" ? record.type : "speaker",
        });
      } catch {
        // Keep the last known chip; the poll retries in a few seconds.
      } finally {
        inFlight = false;
      }
    };
    void load();
    const timer = window.setInterval(load, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the sheet stays mounted between closes so its entrance animation can restart from the external open prop.
    setMounted(true);
    // A drag interrupted by an unmount/reopen cycle must not freeze the sheet
    // at its last offset.
    dragYRef.current = 0;
    setDragY(0);
    setDragging(false);
    // Two frames: the first paints the sheet off-screen, the second starts
    // the slide. A single rAF can fold both states into one painted frame
    // and the entrance pops in without sliding.
    const raf1 = requestAnimationFrame(() => {
      raf2Ref.current = requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2Ref.current !== null) cancelAnimationFrame(raf2Ref.current);
    };
  }, [open]);

  useEffect(() => {
    if (open || !mounted) return;
    // Focus left on the chevron of a sheet that is sliding away makes the
    // WebView spend the next tap on blurring it; drop it right away.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset the close animation before the delayed unmount.
    setEntered(false);
    const timer = window.setTimeout(() => {
      setMounted(false);
      setDragY(0);
    }, UNMOUNT_AFTER_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  // While the sheet is up the page behind must not scroll: a swipe on the
  // sheet's lower half chained into the document and left a fling running,
  // and the first tap after closing only stopped that fling.
  useEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    const previousOverflow = root.style.overflow;
    const previousOverscroll = root.style.overscrollBehavior;
    root.style.overflow = "hidden";
    root.style.overscrollBehavior = "none";
    return () => {
      root.style.overflow = previousOverflow;
      root.style.overscrollBehavior = previousOverscroll;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (menuOpen) {
        setMenuOpen(false);
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuPanelRef.current?.contains(target) || menuButtonRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [menuOpen]);

  const onDragStart = (event: React.PointerEvent) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    // A tap on the chevron or the menu is a button press, not a drag: capturing
    // it left the WebView's gesture state busy and the first tap on the bottom
    // menu after closing was swallowed.
    if ((event.target as HTMLElement | null)?.closest("button")) return;
    dragStartRef.current = event.clientY;
    dragYRef.current = 0;
    lastMoveRef.current = { y: event.clientY, t: event.timeStamp };
    velocityRef.current = 0;
    setDragging(true);
    setDragY(0);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const releaseCapture = (event: React.PointerEvent) => {
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Capture already gone (WebView interruption); nothing to release.
    }
  };

  const onDragMove = (event: React.PointerEvent) => {
    if (dragStartRef.current === null) return;
    const dt = event.timeStamp - lastMoveRef.current.t;
    if (dt > 0) {
      velocityRef.current = (event.clientY - lastMoveRef.current.y) / dt;
      lastMoveRef.current = { y: event.clientY, t: event.timeStamp };
    }
    dragYRef.current = Math.max(0, event.clientY - dragStartRef.current);
    setDragY(dragYRef.current);
  };

  // Reads the offset from the ref: a state read here can be stale when the
  // pointerup lands before the last move's render commits — that stale read
  // is what froze the sheet mid-drag.
  const endDrag = useCallback(() => {
    if (dragStartRef.current === null) return;
    dragStartRef.current = null;
    setDragging(false);
    if (dragYRef.current > 110 || (dragYRef.current > 36 && velocityRef.current > 0.55)) onClose();
    else {
      dragYRef.current = 0;
      setDragY(0);
    }
  }, [onClose]);

  // Safety net: the window-level pointerup fires even when the capture is
  // lost to a WebView gesture interruption.
  useEffect(() => {
    if (!dragging) return;
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);
    return () => {
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
    };
  }, [dragging, endDrag]);

  if (!mounted) return null;

  const max = duration > 0 ? duration : Math.max(0, currentTrack?.duration ?? 0);
  const dragProps = {
    onPointerDown: onDragStart,
    onPointerMove: onDragMove,
    onPointerUp: (event: React.PointerEvent) => {
      releaseCapture(event);
      endDrag();
    },
    onPointerCancel: (event: React.PointerEvent) => {
      releaseCapture(event);
      endDrag();
    },
  };

  return (
    <div
      role="dialog"
      aria-label={t.player.regionLabel}
      className={`fixed inset-0 z-50 flex flex-col bg-black/95 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pl-5 pr-5 pt-[calc(0.75rem+env(safe-area-inset-top))] ${
        // While sliding out the sheet must not eat taps aimed at the mini bar
        // underneath — that dead window is what forced a second tap.
        open ? "" : "pointer-events-none"
      }`}
      style={{
        transform: entered ? `translateY(${dragY}px)` : "translateY(100%)",
        transition: dragging ? "none" : `transform ${CLOSE_ANIMATION_MS}ms cubic-bezier(0.32, 0.72, 0, 1)`,
      }}
    >
      <div className="flex h-14 shrink-0 touch-none items-center justify-between" {...dragProps}>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onClose}
            aria-label={t.nowPlaying.closeLabel}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white transition-colors hover:bg-[#282828] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            <ChevronDownIcon className="h-7 w-7" />
          </button>
          {hasVideo && (
            <button
              type="button"
              onClick={onToggleVideo}
              aria-pressed={videoOpen}
              aria-label={videoOpen ? t.player.hideVideo : t.player.showVideo}
              title={videoOpen ? t.player.hideVideo : t.player.showVideo}
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-md border transition-colors focus-visible:outline-2 focus-visible:outline-[#1DB954] ${
                videoOpen ? "border-[#F5C518] text-[#F5C518]" : "border-white/25 text-white hover:bg-[#282828]"
              }`}
            >
              <VideoIcon className="h-5 w-5" />
            </button>
          )}
        </div>
        <div className="min-w-0 flex-1 px-2 text-center">
          {contextKicker && (
            <p className="truncate text-[11px] font-semibold uppercase tracking-wider text-[#B3B3B3]">{contextKicker}</p>
          )}
          {contextTitle && <p className="truncate text-sm font-bold text-white">{contextTitle}</p>}
        </div>
        <button
          ref={menuButtonRef}
          type="button"
          onClick={() => {
            setMenuOpen((o) => !o);
            setPickerOpen(false);
            setPickerMessage(null);
          }}
          disabled={!currentTrack}
          aria-haspopup="dialog"
          aria-expanded={menuOpen}
          aria-label={t.player.trackMenu}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white transition-colors hover:bg-[#282828] focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:opacity-40"
        >
          <DotsIcon className="h-6 w-6" />
        </button>
      </div>

      {/* Below the track menu's layer, so an open menu covers it. */}
      {queuePanel && (
        <div className="absolute top-[calc(4.25rem+env(safe-area-inset-top))] right-3 z-[5]">{queuePanel}</div>
      )}

      {menuOpen && currentTrack && (
        <div
          ref={menuPanelRef}
          role="dialog"
          aria-label={t.player.trackMenu}
          className="absolute right-3 top-[calc(4.25rem+env(safe-area-inset-top))] z-10 w-64 rounded-lg border border-[#282828] bg-[#282828] p-1 shadow-xl"
        >
          {downloadable && !downloaded ? (
            <button
              type="button"
              disabled={downloading}
              onClick={() => {
                onDownload();
                setMenuOpen(false);
              }}
              className="flex min-h-[44px] w-full items-center gap-3 rounded-md px-3 text-left text-sm text-white transition-colors hover:bg-[#181818] disabled:opacity-50"
            >
              <DownloadIcon className={`h-5 w-5 shrink-0 ${downloading ? "animate-pulse text-[#1DB954]" : ""}`} />
              <span className="truncate">{downloading ? t.download.downloading : t.download.action}</span>
            </button>
          ) : downloaded ? (
            <div className="flex min-h-[44px] items-center gap-3 px-3 text-sm text-[#1DB954]">
              <CheckIcon className="h-5 w-5 shrink-0" />
              {t.download.done}
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => {
              setPickerOpen((o) => !o);
              setPickerMessage(null);
            }}
            className="flex min-h-[44px] w-full items-center gap-3 rounded-md px-3 text-left text-sm text-white transition-colors hover:bg-[#181818]"
          >
            <PlusIcon className="h-5 w-5 shrink-0" />
            {t.trackList.addToListTitle}
          </button>
          {pickerOpen && (
            menuPlaylists.length === 0 ? (
              <p className="px-3 py-2 text-xs text-[#B3B3B3]">{t.trackList.createFirst}</p>
            ) : (
              <div className="rounded-md bg-[#181818] p-1">
                <ul className="plk-scroll max-h-44 overflow-y-auto">
                  {menuPlaylists.map((p) => {
                    const membership = resolvePlaylistMembership(p, currentTrack, {
                      rawTrackIdsVisible: rawPlaylistTrackIdsVisible,
                    });
                    const contains = membership.contains;
                    const visibleCount =
                      playlistTrackCounts?.get(p.id) ??
                      new Set([
                        ...p.trackIds,
                        ...(p.importedTracks ?? []).map((item) => item.id),
                      ]).size;
                    return (
                      <li key={p.id}>
                        <button
                          type="button"
                          onClick={() =>
                            setPickerMessage(onAddToPlaylist(p.id, membership.toggleId))
                          }
                          aria-pressed={contains}
                          aria-label={`${p.name} (${t.playlistPanel.trackCount({ count: visibleCount })})`}
                          className="flex min-h-[44px] w-full items-center gap-3 rounded-md px-2 py-1 text-left transition-colors hover:bg-[#282828]"
                        >
                          <img
                            src={playlistArtwork(p)}
                            alt=""
                            loading="lazy"
                            className="h-8 w-8 shrink-0 rounded object-cover"
                          />
                          <span className="min-w-0 flex-1 truncate text-sm text-white">{p.name}</span>
                          {contains ? (
                            <CheckIcon className="h-4 w-4 shrink-0 text-[#1DB954]" />
                          ) : (
                            <PlusIcon className="h-4 w-4 shrink-0 text-[#B3B3B3]" />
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
            className="flex min-h-[44px] w-full items-center gap-3 rounded-md px-3 text-left text-sm text-[#FF6B6B] transition-colors hover:bg-[#181818]"
          >
            <TrashIcon className="h-5 w-5 shrink-0" />
            {t.trackList.removeFromLibraryTitle}
          </button>
        </div>
      )}

      <div
        className="flex min-h-0 flex-1 touch-none items-center justify-center py-3"
        {...dragProps}
      >
        {currentTrack && (
          <Image
            src={currentTrack.cover}
            alt={currentTrack.title}
            width={600}
            height={600}
            unoptimized
            className="aspect-square w-full max-w-[min(24rem,56dvh)] rounded-xl object-cover shadow-2xl"
          />
        )}
      </div>

      <div className="shrink-0">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="flex min-w-0 flex-1 items-center gap-2 text-xl font-bold text-white">
              <MarqueeText text={currentTrack?.title ?? ""} />
              {isSmartSuggestion && (
                <span className="shrink-0 rounded-full bg-[#A855F7]/20 px-2 py-0.5 text-[11px] font-bold text-[#A855F7]">
                  {t.player.smartBadge}
                </span>
              )}
            </p>
            <p className="truncate text-sm text-[#B3B3B3]">
              {isResolving ? t.player.resolving : currentTrack?.artist ?? ""}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {downloadable && !downloaded ? (
              <button
                type="button"
                onClick={onDownload}
                disabled={downloading}
                aria-label={downloading ? t.download.downloading : t.download.action}
                className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-default"
              >
                <DownloadIcon className={`h-6 w-6 ${downloading ? "animate-pulse text-[#1DB954]" : ""}`} />
              </button>
            ) : downloaded ? (
              <span className="flex h-11 w-11 items-center justify-center text-[#1DB954]" aria-label={t.download.done}>
                <CheckIcon className="h-6 w-6" />
              </span>
            ) : null}
            <button
              type="button"
              onClick={onToggleLike}
              aria-pressed={isLiked}
              aria-label={isLiked ? t.trackList.unlikeTitle : t.trackList.likeTitle}
              className={`flex h-11 w-11 items-center justify-center rounded-full transition-colors duration-200 hover:bg-[#282828] active:scale-90 focus-visible:outline-2 focus-visible:outline-[#1DB954] ${
                isLiked ? "text-[#FF6B81]" : "text-[#B3B3B3] hover:text-[#FF6B81]"
              }`}
            >
              <HeartIcon className="h-7 w-7" filled={isLiked} />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 pt-2">
          <span className="w-10 shrink-0 text-right text-xs text-[#B3B3B3] tabular-nums">
            {formatDuration(heardSeconds(currentTime, playbackRate))}
          </span>
          <label htmlFor="seek-now-playing" className="sr-only">
            {t.player.seekLabel}
          </label>
          <input
            id="seek-now-playing"
            type="range"
            min={0}
            max={Math.max(1, Math.floor(max))}
            step={1}
            value={Math.floor(Math.min(currentTime, Math.max(1, Math.floor(max))))}
            disabled={!currentTrack || max <= 0 || isResolving}
            onChange={(e) => onSeek(Number(e.target.value))}
            className="h-6 min-w-0 flex-1 accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          />
          <span className="w-10 shrink-0 text-xs text-[#B3B3B3] tabular-nums">
            {formatDuration(heardSeconds(max, playbackRate))}
          </span>
        </div>

        <div className="relative flex items-center justify-between px-1 pt-2">
          <SmartNoticeStack notices={smartNotices} error={visibleSuggestionError} />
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
            className={`flex h-14 w-14 items-center justify-center rounded-full transition-all duration-200 active:scale-90 focus-visible:outline-2 focus-visible:outline-[#1DB954] ${
              shuffleMode === "off" ? "text-[#B3B3B3]" : shuffleMode === "on" ? "text-[#1DB954]" : "text-[#A855F7]"
            }`}
          >
            <ShuffleIcon className="h-7 w-7" smart={shuffleMode === "smart"} />
          </button>
          <button
            type="button"
            onClick={onPrev}
            disabled={!currentTrack || !canGoPrev}
            aria-label={t.player.prevTrack}
            className="flex h-14 w-14 items-center justify-center rounded-full text-white transition-all duration-200 active:scale-90 focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <PrevIcon className="h-8 w-8" />
          </button>
          <button
            type="button"
            onClick={onToggle}
            disabled={!currentTrack}
            aria-label={isPlaying ? t.player.pause : t.player.play}
            className="flex h-20 w-20 items-center justify-center rounded-full bg-white text-black shadow-lg transition-transform duration-200 hover:scale-105 active:scale-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isPlaying ? <PauseIcon className="h-9 w-9" /> : <PlayIcon className="h-9 w-9" />}
          </button>
          <button
            type="button"
            onClick={onNext}
            disabled={!currentTrack || !canGoNext}
            aria-label={t.player.nextTrack}
            className="flex h-14 w-14 items-center justify-center rounded-full text-white transition-all duration-200 active:scale-90 focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <NextIcon className="h-8 w-8" />
          </button>
          <button
            type="button"
            onClick={() => pushNotices(onCycleRepeat())}
            aria-label={
              repeatMode === "off"
                ? t.player.repeatOff
                : repeatMode === "context"
                  ? t.player.repeatContext
                  : t.player.repeatOne
            }
            className={`flex h-14 w-14 items-center justify-center rounded-full transition-all duration-200 active:scale-90 focus-visible:outline-2 focus-visible:outline-[#1DB954] ${
              repeatMode === "off" ? "text-[#B3B3B3]" : repeatMode === "context" ? "text-[#1DB954]" : "text-[#A855F7]"
            }`}
          >
            <RepeatIcon className="h-7 w-7" one={repeatMode === "one"} />
          </button>
        </div>

        <div className="flex items-center justify-between gap-3 pt-3">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-[#4C9EF8]" title={t.nowPlaying.outputLabel}>
            {device && device.name && device.type !== "speaker" ? (
              <>
                <SpeakerIcon className="h-5 w-5 shrink-0" />
                <span className="truncate text-sm font-semibold">{device.name}</span>
              </>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <button
              type="button"
              onClick={onOpenRemix}
              disabled={!currentTrack}
              aria-label={t.remix.buttonLabel}
              title={t.remix.buttonLabel}
              className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] transition-all duration-200 hover:bg-[#282828] hover:text-white active:scale-90 focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:opacity-40"
            >
              <RemixIcon className="h-6 w-6" />
            </button>
            <div className="flex items-center gap-1.5">
              <TurkifyLogo className="h-5 w-5 text-white" />
              <span className="text-sm font-semibold tracking-wide text-white">Turkify</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
