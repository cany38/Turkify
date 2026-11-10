"use client";

import { useEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { formatDuration } from "../data/tracks";
import { useI18n } from "./locale-provider";
import {
  Back10Icon,
  ExitFullscreenIcon,
  Forward10Icon,
  FullscreenIcon,
  PauseIcon,
  PipIcon,
  PlayIcon,
  ShrinkIcon,
} from "./icons";

export type TouchVideoMode = "corner" | "expanded" | "fullscreen";

export interface VideoBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Jump of a double tap and of the side buttons, in seconds. */
const SEEK_STEP = 10;
/** How long the controls stay after the last touch while the video plays. */
const CONTROLS_HIDE_MS = 3000;
/** A tap waits this long for a second one before it toggles the controls. */
const DOUBLE_TAP_MS = 250;
/** Further taps on the same side within this window keep adding to the jump. */
const TAP_RUN_MS = 650;
/** How long the double-tap arrow stays on the picture. */
const FLASH_MS = 550;
/** The corner window takes half the screen, within these limits. */
const CORNER_MIN_WIDTH = 168;
const CORNER_MAX_WIDTH = 290;
/** Gap between the picture and the player bar or the screen edge. */
export const EDGE_GAP = 12;
export const SIDE_GAP = 16;
/** Kept clear for the status bar above the centred picture. */
export const TOP_GAP = 40;
export const EXPANDED_MAX_WIDTH = 960;
export const EXPANDED_MIN_ROOM = 90;
/** Height of the bars at the bottom until the player bar has been measured. */
export const BAR_ROOM_FALLBACK = 224;

/**
 * Where the 16:9 picture sits on a touch screen. Measured against the top of
 * the player bar, so neither window ever slides underneath it.
 */
export function touchVideoBox(
  vw: number,
  vh: number,
  barTop: number | null,
  mode: TouchVideoMode,
): VideoBox {
  if (mode === "fullscreen") {
    // Fit, not fill: filling an upright phone would cut both sides off.
    const w = Math.min(vw, (vh * 16) / 9);
    const h = (w * 9) / 16;
    return { x: Math.round((vw - w) / 2), y: Math.round((vh - h) / 2), w, h };
  }
  const barEdge = barTop ?? vh - BAR_ROOM_FALLBACK;
  if (mode === "corner") {
    const w = Math.min(CORNER_MAX_WIDTH, Math.max(CORNER_MIN_WIDTH, Math.round(vw / 2)));
    const h = (w * 9) / 16;
    return { x: vw - w - EDGE_GAP, y: Math.round(barEdge - h - EDGE_GAP), w, h };
  }
  const room = Math.max(EXPANDED_MIN_ROOM, barEdge - TOP_GAP - EDGE_GAP);
  const w = Math.min(EXPANDED_MAX_WIDTH, vw - SIDE_GAP * 2, (room * 16) / 9);
  const h = (w * 9) / 16;
  return { x: Math.round((vw - w) / 2), y: Math.round(TOP_GAP + (room - h) / 2), w, h };
}

function TouchButton({
  label,
  onPress,
  className,
  children,
}: {
  label: string;
  onPress: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  className: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onPress}
      aria-label={label}
      className={`flex shrink-0 items-center justify-center rounded-full text-white transition-transform active:scale-90 focus-visible:outline-2 focus-visible:outline-white ${className}`}
    >
      {children}
    </button>
  );
}

interface PodcastVideoTouchLayerProps {
  /** The picture's place on the screen; the layer lies exactly over it. */
  box: VideoBox;
  mode: TouchVideoMode;
  /** The picture is still travelling; the controls wait for it to land. */
  moving: boolean;
  zIndex: number;
  borderRadius: number;
  isPlaying: boolean;
  currentTime: number;
  total: number;
  canPip: boolean;
  pipActive: boolean;
  currentOffsetY?: number;
  onPanY?: (offsetY: number) => void;
  onPanEnd?: () => void;
  onToggle: () => void;
  onSeek: (seconds: number) => void;
  onExpand: () => void;
  onCollapse: () => void;
  onToggleFullscreen: () => void;
  onPip: () => void;
}

/**
 * The video controls for fingers.
 *
 * A finger has no hover and leaves the screen the moment it taps, so nothing
 * here follows the pointer. The corner window grows on a tap. On the bigger
 * sizes a tap brings the controls up and they stay until the next tap or a
 * few seconds of playback; a double tap on a side jumps ten seconds, and more
 * taps keep adding to the jump.
 *
 * The layer is not part of the scaled picture: its buttons are laid out in
 * real pixels and only appear once the picture has landed, so they never jump
 * or stretch while it moves.
 */
export function PodcastVideoTouchLayer({
  box,
  mode,
  moving,
  zIndex,
  borderRadius,
  isPlaying,
  currentTime,
  total,
  canPip,
  pipActive,
  currentOffsetY,
  onPanY,
  onPanEnd,
  onToggle,
  onSeek,
  onExpand,
  onCollapse,
  onToggleFullscreen,
  onPip,
}: PodcastVideoTouchLayerProps) {
  const { t } = useI18n();
  const [controlsUp, setControlsUp] = useState(false);
  // Every touch bumps this, which restarts the countdown below.
  const [touches, setTouches] = useState(0);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [flash, setFlash] = useState<"left" | "right" | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const tapTimerRef = useRef<number | undefined>(undefined);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const tapRunRef = useRef<{ side: "left" | "right"; target: number; until: number } | null>(null);
  const dragStartYRef = useRef<number | null>(null);
  const dragStartOffsetRef = useRef<number>(0);
  const didDragRef = useRef(false);
  const suppressTapUntilRef = useRef(0);

  const scrubbing = scrubTime !== null;
  const visible = controlsUp && mode !== "corner" && !moving;
  const big = mode === "fullscreen";
  const shownTime = scrubTime ?? currentTime;
  const ratio = total > 0 ? Math.min(1, Math.max(0, shownTime / total)) : 0;

  // A paused video keeps its controls, as does a finger still on the bar.
  useEffect(() => {
    if (!controlsUp || !isPlaying || scrubbing) return;
    const timer = window.setTimeout(() => setControlsUp(false), CONTROLS_HIDE_MS);
    return () => window.clearTimeout(timer);
  }, [controlsUp, isPlaying, scrubbing, touches]);

  useEffect(
    () => () => {
      window.clearTimeout(tapTimerRef.current);
      window.clearTimeout(flashTimerRef.current);
    },
    [],
  );

  // touch-action stops a flick from scrolling. Cancelling the move prevents native fling.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const cancelMove = (event: TouchEvent) => {
      if ((event.target as Element).closest("[role='slider']")) return;
      if (event.cancelable) event.preventDefault();
    };
    root.addEventListener("touchmove", cancelMove, { passive: false });
    return () => root.removeEventListener("touchmove", cancelMove);
  }, []);

  const noteTouch = () => setTouches((count) => count + 1);

  const cancelPendingTap = () => {
    window.clearTimeout(tapTimerRef.current);
    tapTimerRef.current = undefined;
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button, [role='slider']")) return;
    if (mode !== "expanded") return;
    dragStartYRef.current = event.clientY;
    dragStartOffsetRef.current = currentOffsetY ?? 0;
    didDragRef.current = false;
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStartYRef.current === null || mode !== "expanded") return;
    const deltaY = event.clientY - dragStartYRef.current;
    if (!didDragRef.current && Math.abs(deltaY) > 6) {
      didDragRef.current = true;
      cancelPendingTap();
    }
    if (didDragRef.current) {
      onPanY?.(dragStartOffsetRef.current + deltaY);
    }
  };

  const handlePointerUp = () => {
    if (dragStartYRef.current !== null && didDragRef.current) {
      suppressTapUntilRef.current = Date.now() + 250;
      onPanEnd?.();
    }
    dragStartYRef.current = null;
    didDragRef.current = false;
  };

  const handlePointerCancel = () => {
    dragStartYRef.current = null;
    didDragRef.current = false;
  };

  /** Reads the target from the run, not the clock: rapid taps must add up. */
  const jump = (side: "left" | "right", stamp: number) => {
    const run = tapRunRef.current;
    const from = run && run.side === side && stamp < run.until ? run.target : currentTime;
    const moved = from + (side === "right" ? SEEK_STEP : -SEEK_STEP);
    const target = Math.max(0, total > 0 ? Math.min(moved, Math.max(0, total - 0.25)) : moved);
    onSeek(target);
    tapRunRef.current = { side, target, until: stamp + TAP_RUN_MS };
    noteTouch();
  };

  const jumpWithFlash = (side: "left" | "right", stamp: number) => {
    jump(side, stamp);
    setFlash(side);
    window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => setFlash(null), FLASH_MS);
  };

  const handleSurfaceTap = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (Date.now() < suppressTapUntilRef.current) return;
    if ((event.target as HTMLElement).closest("button, [role='slider']")) return;
    if (mode === "corner") {
      onExpand();
      setControlsUp(true);
      noteTouch();
      return;
    }
    const side = event.clientX - box.x >= box.w / 2 ? "right" : "left";
    const run = tapRunRef.current;
    if (run && run.side === side && event.timeStamp < run.until) {
      cancelPendingTap();
      jumpWithFlash(side, event.timeStamp);
      return;
    }
    if (tapTimerRef.current !== undefined) {
      cancelPendingTap();
      jumpWithFlash(side, event.timeStamp);
      return;
    }
    tapTimerRef.current = window.setTimeout(() => {
      tapTimerRef.current = undefined;
      setControlsUp((up) => !up);
      noteTouch();
    }, DOUBLE_TAP_MS);
  };

  const press = (event: ReactMouseEvent<HTMLButtonElement>, action: () => void) => {
    event.stopPropagation();
    cancelPendingTap();
    action();
    noteTouch();
  };

  const timeAt = (clientX: number): number => {
    const bar = barRef.current;
    if (!bar || total <= 0) return 0;
    const rect = bar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * total;
  };

  const handleBarDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (total <= 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setScrubTime(timeAt(event.clientX));
  };

  const handleBarMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (scrubbing) setScrubTime(timeAt(event.clientX));
  };

  const handleBarUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbing) return;
    setScrubTime(null);
    onSeek(timeAt(event.clientX));
    noteTouch();
  };

  const handleBarCancel = () => {
    setScrubTime(null);
    noteTouch();
  };

  const sideButton = big ? "h-14 w-14" : "h-12 w-12";
  const sideIcon = big ? "h-9 w-9" : "h-8 w-8";

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label={t.videoDock.regionLabel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onClick={handleSurfaceTap}
      onContextMenu={(event) => event.preventDefault()}
      className="fixed left-0 top-0 select-none overflow-hidden touch-none [-webkit-tap-highlight-color:transparent] [-webkit-touch-callout:none]"
      style={{
        width: box.w,
        height: box.h,
        transform: `translate(${box.x}px, ${box.y}px)`,
        zIndex,
        borderRadius,
      }}
    >
      {flash && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0 flex w-1/2 items-center justify-center ${
            flash === "left" ? "left-0" : "right-0"
          }`}
        >
          <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/50 text-white">
            {flash === "left" ? <Back10Icon className="h-8 w-8" /> : <Forward10Icon className="h-8 w-8" />}
          </span>
        </div>
      )}
      <div
        className="absolute inset-0 bg-black/40"
        style={{
          opacity: visible ? 1 : 0,
          visibility: visible ? "visible" : "hidden",
          // Gone at once when the picture moves: this layer is already at the
          // destination, so a fade would show there before the picture arrives.
          transition: moving ? "none" : "opacity 160ms ease, visibility 160ms",
        }}
      >
        <div className="absolute inset-x-0 bottom-10 top-0 flex items-center justify-center gap-7">
          <TouchButton
            label={t.videoDock.backward}
            onPress={(event) => press(event, () => jump("left", event.timeStamp))}
            className={sideButton}
          >
            <Back10Icon className={sideIcon} />
          </TouchButton>
          <TouchButton
            label={isPlaying ? t.videoDock.pause : t.videoDock.play}
            onPress={(event) => press(event, onToggle)}
            className={big ? "h-[72px] w-[72px]" : "h-14 w-14"}
          >
            {isPlaying ? (
              <PauseIcon className={big ? "h-12 w-12" : "h-10 w-10"} />
            ) : (
              <PlayIcon className={big ? "h-12 w-12" : "h-10 w-10"} />
            )}
          </TouchButton>
          <TouchButton
            label={t.videoDock.forward}
            onPress={(event) => press(event, () => jump("right", event.timeStamp))}
            className={sideButton}
          >
            <Forward10Icon className={sideIcon} />
          </TouchButton>
        </div>
        {mode === "expanded" && (
          <TouchButton
            label={t.videoDock.collapse}
            onPress={(event) => press(event, onCollapse)}
            className="absolute right-1 top-1 h-11 w-11"
          >
            <ShrinkIcon className="h-6 w-6" />
          </TouchButton>
        )}
        <div className={`absolute inset-x-0 bottom-0 px-3 ${big ? "pb-3" : ""}`}>
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium tabular-nums text-white">
              {formatDuration(shownTime)} / {formatDuration(total)}
            </span>
            <div className="flex items-center">
              {canPip && (
                <TouchButton
                  label={pipActive ? t.videoDock.exitPip : t.videoDock.pip}
                  onPress={(event) => press(event, onPip)}
                  className="h-11 w-11"
                >
                  <PipIcon className="h-6 w-6" />
                </TouchButton>
              )}
              <TouchButton
                label={big ? t.videoDock.exitFullscreen : t.videoDock.fullscreen}
                onPress={(event) => press(event, onToggleFullscreen)}
                className="h-11 w-11"
              >
                {big ? <ExitFullscreenIcon className="h-6 w-6" /> : <FullscreenIcon className="h-6 w-6" />}
              </TouchButton>
            </div>
          </div>
          <div
            ref={barRef}
            role="slider"
            aria-label={t.player.seekLabel}
            aria-valuemin={0}
            aria-valuemax={Math.max(1, Math.floor(total))}
            aria-valuenow={Math.floor(shownTime)}
            tabIndex={0}
            onPointerDown={handleBarDown}
            onPointerMove={handleBarMove}
            onPointerUp={handleBarUp}
            onPointerCancel={handleBarCancel}
            onClick={(event) => event.stopPropagation()}
            className="relative h-8 touch-none"
          >
            <div
              className={`absolute inset-x-0 top-1/2 -translate-y-1/2 rounded-full bg-white/30 ${
                scrubbing ? "h-1.5" : "h-1"
              }`}
            >
              <div className="h-full rounded-full bg-[#1DB954]" style={{ width: `${ratio * 100}%` }} />
            </div>
            <div
              className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#1DB954] ${
                scrubbing ? "h-5 w-5" : "h-3.5 w-3.5"
              }`}
              style={{ left: `${ratio * 100}%` }}
            />
            {scrubTime !== null && (
              <span
                className="pointer-events-none absolute bottom-full -translate-x-1/2 rounded bg-black/80 px-2 py-0.5 text-xs font-semibold tabular-nums text-white"
                style={{ left: `clamp(28px, ${ratio * 100}%, calc(100% - 28px))` }}
              >
                {formatDuration(scrubTime)}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
