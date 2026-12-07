"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";

import { formatDuration } from "../data/tracks";
import type { Locale } from "../lib/i18n";
import type { QueueResult } from "../lib/play-queue";
import type { ExternalTrack, Track } from "../lib/types";
import { CheckIcon, CloseIcon, HeartIcon, PlusIcon, TrashIcon } from "./icons";
import { useI18n } from "./locale-provider";
import { useNavLayer } from "../lib/nav-history";
import { TrackCover } from "./track-cover";

/** How a song list reaches the player's queue; null where there is no player. */
export interface TrackQueueActions {
  addTrack: (track: Track) => QueueResult;
  addExternal: (track: ExternalTrack) => QueueResult;
}

export const TrackQueueContext = createContext<TrackQueueActions | null>(null);

export function useTrackQueue(): TrackQueueActions | null {
  return useContext(TrackQueueContext);
}

const STRINGS: Record<Locale, {
  menu: (title: string) => string;
  queue: string;
  queueShort: string;
  queued: string;
  playingNow: string;
  unplayable: string;
  duration: string;
  close: string;
}> = {
  tr: {
    menu: (title) => `${title} için seçenekler`,
    queue: "Sıraya ekle",
    queueShort: "Sıraya ekle",
    queued: "Eklendi",
    playingNow: "Şu an çalıyor",
    unplayable: "Çalınamıyor",
    duration: "Süre",
    close: "Kapat",
  },
  en: {
    menu: (title) => `Options for ${title}`,
    queue: "Add to queue",
    queueShort: "Queue",
    queued: "Added",
    playingNow: "Playing now",
    unplayable: "Can't play",
    duration: "Length",
    close: "Close",
  },
  az: {
    menu: (title) => `${title} üçün seçimlər`,
    queue: "Növbəyə əlavə et",
    queueShort: "Növbəyə",
    queued: "Əlavə olundu",
    playingNow: "İndi oxunur",
    unplayable: "Oxuna bilmir",
    duration: "Müddət",
    close: "Bağla",
  },
};

/** Long enough not to fire while scrolling, short enough to feel like a press. */
const LONG_PRESS_MS = 480;
/** A finger that drifts further than this is scrolling, not pressing. */
const MOVE_TOLERANCE_PX = 10;

export interface TrackMenuAnchor<T> {
  item: T;
  x: number;
  y: number;
  /** Opened by a finger: the press may still be on the screen. */
  touch: boolean;
}

/**
 * Opens a song row's menu on a long press (phones) or a right click
 * (computers). Spread `triggerProps(item)` on the row.
 *
 * The click that ends a long press is swallowed, so letting go does not also
 * start the song. Phones that report a long press as `contextmenu` (Android)
 * and ones that do not (iOS) both open the same menu.
 */
export function useTrackActionMenu<T>() {
  const [menu, setMenu] = useState<TrackMenuAnchor<T> | null>(null);
  const pressRef = useRef<{ x: number; y: number; timer: number } | null>(null);
  const swallowClickRef = useRef(false);

  const cancelPress = useCallback(() => {
    if (pressRef.current) window.clearTimeout(pressRef.current.timer);
    pressRef.current = null;
  }, []);

  useEffect(() => cancelPress, [cancelPress]);

  const close = useCallback(() => setMenu(null), []);

  const triggerProps = useCallback(
    (item: T) => ({
      onContextMenu: (event: ReactMouseEvent) => {
        event.preventDefault();
        // Android reports a long press as contextmenu too; a finger is still down then.
        const touch = pressRef.current !== null ||
          (event.nativeEvent as { pointerType?: string }).pointerType === "touch";
        cancelPress();
        setMenu({ item, x: event.clientX, y: event.clientY, touch });
      },
      onPointerDown: (event: ReactPointerEvent) => {
        swallowClickRef.current = false;
        cancelPress();
        if (event.pointerType === "mouse") return;
        const x = event.clientX;
        const y = event.clientY;
        const timer = window.setTimeout(() => {
          pressRef.current = null;
          swallowClickRef.current = true;
          try {
            navigator.vibrate?.(12);
          } catch {
            // Not every phone lets a page buzz.
          }
          setMenu({ item, x, y, touch: true });
        }, LONG_PRESS_MS);
        pressRef.current = { x, y, timer };
      },
      onPointerMove: (event: ReactPointerEvent) => {
        const press = pressRef.current;
        if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > MOVE_TOLERANCE_PX) {
          cancelPress();
        }
      },
      onPointerUp: cancelPress,
      onPointerCancel: cancelPress,
      onClickCapture: (event: ReactMouseEvent) => {
        if (!swallowClickRef.current) return;
        swallowClickRef.current = false;
        event.preventDefault();
        event.stopPropagation();
      },
    }),
    [cancelPress],
  );

  return { menu, close, triggerProps };
}

interface TrackActionMenuProps {
  x: number;
  y: number;
  title: string;
  artist: string;
  cover: string;
  fallbackCover?: string;
  duration: number;
  liked?: boolean;
  likeLabel?: string;
  addLabel?: string;
  removeLabel?: string;
  /** Opened by a long press; see TrackMenuAnchor. */
  touch?: boolean;
  onClose: () => void;
  onQueue: () => QueueResult;
  onToggleLike?: () => void;
  onAddToPlaylist?: () => void;
  onRemove?: () => void;
}

function QueueIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M3 6h13M3 12h13M3 18h8" />
      <path d="M17.5 14.5v7M14 18h7" />
    </svg>
  );
}

/**
 * The small card a long press or right click opens on a song: its cover,
 * name and length, the like, add-to-list and delete buttons the row has, and
 * on the left the purple "Add to queue".
 */
export function TrackActionMenu({
  x,
  y,
  title,
  artist,
  cover,
  fallbackCover,
  duration,
  liked = false,
  likeLabel,
  addLabel,
  removeLabel,
  touch = false,
  onClose,
  onQueue,
  onToggleLike,
  onAddToPlaylist,
  onRemove,
}: TrackActionMenuProps) {
  const { locale } = useI18n();
  const s = STRINGS[locale];
  const cardRef = useRef<HTMLDivElement | null>(null);
  const queueRef = useRef<HTMLButtonElement | null>(null);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [result, setResult] = useState<QueueResult | null>(null);

  // The card is one back level: back closes it like a tap outside, and every
  // other close path (tap, scroll, Escape, its own X) releases the level again.
  useNavLayer("track-action-menu", true, onClose);

  // Placed after measuring: above the finger when there is room, so the hand
  // does not cover it, and never past an edge of the screen.
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const { width, height } = card.getBoundingClientRect();
    const margin = 8;
    const left = Math.min(Math.max(margin, x - width / 2), window.innerWidth - width - margin);
    const above = y - height - 12;
    const top = above >= margin ? above : Math.min(y + 12, window.innerHeight - height - margin);
    card.style.left = `${Math.max(margin, left)}px`;
    card.style.top = `${Math.max(margin, top)}px`;
    card.style.visibility = "visible";
  }, [x, y]);

  // Remember where focus came from before moving it into the card. Removing the
  // portal would otherwise drop focus on <body> and lose the user's place.
  useEffect(() => {
    const active = document.activeElement;
    returnFocusRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    queueRef.current?.focus({ preventScroll: true });
    return () => {
      const target = returnFocusRef.current;
      const card = cardRef.current;
      const current = document.activeElement;
      if (!target || !document.contains(target)) return;
      // Leave focus alone when it already moved somewhere outside the menu
      // (the playlist picker a menu action opened, for example).
      if (current && current !== document.body && card && !card.contains(current)) return;
      target.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", onClose, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", onClose, true);
      window.clearTimeout(closeTimerRef.current);
    };
  }, [onClose]);

  // The finger that opened the menu is often still down. A small drift would
  // scroll the list under it, and a scroll closes the menu, so it vanished the
  // moment it appeared. Until that finger lifts, the page does not move.
  useEffect(() => {
    if (!touch) return;
    const hold = (event: TouchEvent) => {
      if (event.cancelable) event.preventDefault();
    };
    const release = () => {
      window.removeEventListener("touchmove", hold);
      window.removeEventListener("touchend", release);
      window.removeEventListener("touchcancel", release);
    };
    window.addEventListener("touchmove", hold, { passive: false });
    window.addEventListener("touchend", release);
    window.addEventListener("touchcancel", release);
    return release;
  }, [touch]);

  const queue = () => {
    if (result !== null) return;
    const outcome = onQueue();
    // Nothing was playing: the list started the song itself.
    if (outcome === "idle") {
      onClose();
      return;
    }
    setResult(outcome);
    closeTimerRef.current = window.setTimeout(onClose, outcome === "queued" ? 700 : 1400);
  };

  const queueText =
    result === "queued"
      ? s.queued
      : result === "current"
        ? s.playingNow
        : result === "unplayable"
          ? s.unplayable
          : s.queueShort;
  const iconButton =
    "flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[#2A2A2A] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]";

  if (typeof document === "undefined") return null;
  return createPortal(
    <>
      <div
        aria-hidden="true"
        className="fixed inset-0 z-[80]"
        onPointerDown={onClose}
        onContextMenu={(event) => {
          event.preventDefault();
          // Android sends the long press that opened the menu as contextmenu
          // a moment later, onto this layer now under the finger. Only a
          // mouse right click outside closes the menu.
          if (!touch) onClose();
        }}
      />
      <div
        ref={cardRef}
        role="dialog"
        aria-label={s.menu(title)}
        onContextMenu={(event) => event.preventDefault()}
        style={{ left: x, top: y, visibility: "hidden" }}
        className="fixed z-[81] flex w-[min(calc(100vw-16px),400px)] select-none items-center gap-2 rounded-2xl border border-[#3E3E3E] bg-[#1F1F1F] p-2 text-left shadow-[0_12px_40px_rgba(0,0,0,0.6)] [-webkit-touch-callout:none]"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={s.close}
          title={s.close}
          className="absolute -right-3 -top-3 flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-white"
        >
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#3A3A3A] shadow-[0_4px_16px_rgba(0,0,0,0.5)] transition-colors hover:bg-[#505050]">
            <CloseIcon className="h-4 w-4" />
          </span>
        </button>
        <span role="status" aria-live="polite" className="sr-only">
          {result ? queueText : ""}
        </span>
        <button
          ref={queueRef}
          type="button"
          onClick={queue}
          aria-label={result ? queueText : s.queue}
          title={result ? queueText : s.queue}
          className="flex h-14 w-14 shrink-0 flex-col items-center justify-center gap-0.5 rounded-2xl bg-[#7E2099] px-1 text-white ring-1 ring-inset ring-white/15 transition hover:bg-[#8E2AAC] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white active:scale-95"
        >
          {result === "queued" ? <CheckIcon className="h-6 w-6" /> : <QueueIcon className="h-6 w-6" />}
          <span className="text-center text-[10px] font-extrabold leading-tight">{queueText}</span>
        </button>
        <TrackCover src={cover} fallbackSrc={fallbackCover} className="h-12 w-12 shrink-0 rounded" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-semibold text-white">{title}</span>
          {artist && <span className="truncate text-xs text-[#B3B3B3]">{artist}</span>}
          <span className="text-xs tabular-nums text-[#8A8A8A]">
            <span className="sr-only">{s.duration}: </span>
            {formatDuration(duration)}
          </span>
        </span>
        {onToggleLike && (
          <button
            type="button"
            onClick={onToggleLike}
            aria-pressed={liked}
            aria-label={likeLabel}
            title={likeLabel}
            className={`${iconButton} ${liked ? "text-[#FF6B81]" : "text-[#B3B3B3] hover:text-[#FF6B81]"}`}
          >
            <HeartIcon className="h-5 w-5" filled={liked} />
          </button>
        )}
        {onAddToPlaylist && (
          <button
            type="button"
            onClick={onAddToPlaylist}
            aria-label={addLabel}
            title={addLabel}
            className={`${iconButton} text-[#B3B3B3] hover:text-white`}
          >
            <PlusIcon className="h-5 w-5" />
          </button>
        )}
        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            aria-label={removeLabel}
            title={removeLabel}
            className={`${iconButton} text-[#B3B3B3] hover:text-white`}
          >
            <TrashIcon className="h-5 w-5" />
          </button>
        )}
      </div>
    </>,
    document.body,
  );
}
