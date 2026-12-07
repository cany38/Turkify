"use client";

import Image from "next/image";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatDuration } from "../data/tracks";
import { queueRows, upcomingIndex, type QueueState } from "../lib/play-queue";
import type { Track } from "../lib/types";
import { useI18n } from "./locale-provider";

const COLLAPSED_KEY = "turkify:queue-panel-collapsed:v1";

function Cover({ track, className }: { track: Track; className: string }) {
  return (
    <Image
      src={track.cover}
      alt=""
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
export function QueuePanel({ queue }: { queue: QueueState<Track> }) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef(0);
  const entries = queue.entries;
  const prevEntryCountRef = useRef(entries.length);

  // The list is long and updates while scrolled. Keep the viewport where the
  // user left it, including when the panel was collapsed in the meantime.
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    const previousCount = prevEntryCountRef.current;
    prevEntryCountRef.current = entries.length;
    if (entries.length === 0) savedScrollTopRef.current = 0;
    if (!el) return;
    if (savedScrollTopRef.current > 0 && (entries.length !== previousCount || !collapsed)) {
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

  if (queue.entries.length === 0) return null;

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      window.localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0");
    } catch {
      // Not remembered this time; the panel still toggles.
    }
  };
  const waiting = queue.entries.length - upcomingIndex(queue);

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
          onScroll={(event) => {
            savedScrollTopRef.current = event.currentTarget.scrollTop;
          }}
          className="queue-scroll min-h-0 overflow-y-auto pr-1 pb-3 pl-4"
        >
          <ol className="flex flex-col gap-1">
            {queueRows(queue).map(({ entry, status }) => (
              <li
                key={entry.key}
                aria-current={status === "playing" ? "true" : undefined}
                className={`flex items-center gap-3 rounded-md px-2 py-1.5 transition-colors ${
                  status === "playing"
                    ? "bg-[#A855F7]/15 ring-2 ring-inset ring-[#A855F7]/55"
                    : status === "played"
                      ? "opacity-40"
                      : ""
                }`}
              >
                <Cover track={entry.track} className="h-10 w-10 shrink-0 rounded object-cover" />
                <div className="min-w-0 flex-1">
                  <p className={`truncate text-sm text-white ${status === "playing" ? "font-bold" : ""}`}>
                    {entry.track.title}
                  </p>
                  <p className="truncate text-xs text-[#B3B3B3]">{entry.track.artist}</p>
                </div>
                <span className="shrink-0 text-xs text-[#B3B3B3] tabular-nums">
                  {formatDuration(entry.track.duration)}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </aside>
  );
}
