"use client";

import Image from "next/image";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatDuration } from "../data/tracks";
import { queueRows, upcomingIndex, type QueueState } from "../lib/play-queue";
import type { Track } from "../lib/types";
import { useI18n } from "./locale-provider";

const COLLAPSED_KEY = "turkify:queue-panel-collapsed:v1";

function Cover({ track, className }: { track: Track; className: string }) {
  if (!track?.cover) {
    return <span className={`${className} bg-[#282828]`} aria-hidden="true" />;
  }

  return (
    <Image
      src={track.cover}
      alt=""
      aria-hidden="true"
      width={80}
      height={80}
      unoptimized
      onError={(event) => {
        if (!track.fallbackCover) return;
        const fallback = new URL(track.fallbackCover, window.location.href).href;
        if (event.currentTarget.src !== fallback) event.currentTarget.src = fallback;
      }}
      className={className}
    />
  );
}

/**
 * The "Add to queue" line, top right on desktop. It shows only while the
 * queue has songs: played ones dim, the one playing has a purple tint, and
 * the rest wait below it. Collapsing keeps just the header.
 */
export function QueuePanel({
  queue,
  smartIds = [],
}: {
  queue?: QueueState<Track> | null;
  /** External radio suggestions; they carry a purple radio badge. */
  smartIds?: string[];
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef<number>(0);
  const entries = queue?.entries ?? [];
  const prevEntryCountRef = useRef<number>(entries.length);

  // Preserve scroll position when items are removed, played, or moved in queue
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    const previousCount = prevEntryCountRef.current;
    prevEntryCountRef.current = entries.length;
    if (entries.length === 0) savedScrollTopRef.current = 0;
    if (!el) return;
    if (
      savedScrollTopRef.current > 0 &&
      (entries.length !== previousCount || !collapsed)
    ) {
      el.scrollTop = savedScrollTopRef.current;
    }
  }, [entries, collapsed]);

  // Read after mount (the server render cannot know it), same pattern as the player's settings.
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      try {
        if (window.localStorage.getItem(COLLAPSED_KEY) === "1") setCollapsed(true);
      } catch {
        // Storage blocked: the panel simply opens expanded.
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const toggle = useCallback(() => {
    const next = !collapsed;
    try {
      window.localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0");
    } catch {
      // Not remembered this time; the panel still toggles.
    }
    setCollapsed(next);
  }, [collapsed]);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    savedScrollTopRef.current = e.currentTarget.scrollTop;
  }, []);

  const rows = useMemo(() => (queue ? queueRows(queue) : []), [queue]);
  const waiting = useMemo(() => {
    if (!queue || !queue.entries || queue.entries.length === 0) return 0;
    return Math.max(0, queue.entries.length - upcomingIndex(queue));
  }, [queue]);

  if (!queue || entries.length === 0) return null;

  return (
    <aside
      aria-label={t.queuePanel.title}
      className="fixed top-4 right-4 z-30 hidden max-h-[calc(50vh-1rem)] w-[22rem] flex-col overflow-hidden rounded-xl border border-[#282828] bg-black shadow-2xl md:flex"
    >
      <div className="flex shrink-0 items-center justify-between gap-3 py-2 pr-2 pl-4">
        <div className="min-w-0">
          <h2 className="text-sm font-bold text-white">{t.queuePanel.title}</h2>
          <p className="truncate text-xs text-[#B3B3B3]">{t.queuePanel.upcoming({ count: waiting })}</p>
        </div>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!collapsed}
          aria-label={collapsed ? t.queuePanel.expand : t.queuePanel.collapse}
          title={collapsed ? t.queuePanel.expand : t.queuePanel.collapse}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#1A1A1A] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`h-5 w-5 transition-transform ${collapsed ? "rotate-180" : ""}`}
            aria-hidden="true"
          >
            <path d="m6 15 6-6 6 6" />
          </svg>
        </button>
      </div>
      {!collapsed && (
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="queue-scroll min-h-0 overflow-y-auto pr-1 pb-3 pl-4"
        >
          <ol className="flex flex-col gap-1" aria-label={t.queuePanel.title}>
            {rows.map(({ entry, status }) => {
              const radio = smartIds.includes(entry.track.id);
              return (
                <li
                  key={entry.key}
                  aria-current={status === "playing" ? "true" : undefined}
                  className={`flex items-center gap-3 rounded-md px-2 py-1.5 transition-colors ${
                    status === "playing"
                      ? "bg-[#A855F7]/15 ring-2 ring-inset ring-[#A855F7]/55"
                      : radio
                        ? "bg-[#A855F7]/10 ring-1 ring-inset ring-[#A855F7]/40"
                        : status === "played"
                          ? "opacity-40"
                          : ""
                  }`}
                >
                  <Cover track={entry.track} className="h-10 w-10 shrink-0 rounded object-cover" />
                  <div className="min-w-0 flex-1">
                    <p className={`truncate text-sm text-white ${status === "playing" ? "font-bold" : ""}`}>
                      {entry.track?.title ?? "?"}
                    </p>
                    <p className="truncate text-xs text-[#B3B3B3]">{entry.track?.artist ?? ""}</p>
                  </div>
                  {radio && (
                    <span className="shrink-0 rounded-full bg-[#A855F7] px-2 py-0.5 text-[10px] font-bold text-white">
                      {t.queuePanel.radioBadge}
                    </span>
                  )}
                  <span className="shrink-0 text-xs text-[#B3B3B3] tabular-nums">
                    {formatDuration(entry.track?.duration ?? 0)}
                  </span>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </aside>
  );
}
