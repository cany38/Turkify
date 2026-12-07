"use client";

import { useLayoutEffect, useRef } from "react";

import { queueRows, upcomingIndex, type QueueState } from "../lib/play-queue";
import type { Track } from "../lib/types";
import { useI18n } from "./locale-provider";
import { TrackCover } from "./track-cover";

function QueueGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 6h13M3 12h13M3 18h8" />
      <path d="M17.5 14.5v7M14 18h7" />
    </svg>
  );
}

/**
 * The "Add to queue" line on phones. Collapsed it is a small pill in a
 * corner, so it stays out of the way; a tap opens a card that never grows
 * past about half the screen and scrolls under the finger. The caller places
 * it (page header, or under the full-screen player's menu) and owns `open`,
 * so both places show the same state. Hidden while the queue is empty.
 */
export function MobileQueuePanel({
  queue,
  open,
  onToggle,
  smartIds = [],
}: {
  queue: QueueState<Track>;
  open: boolean;
  onToggle: () => void;
  /** External radio suggestions; they wear the purple radio badge. */
  smartIds?: string[];
}) {
  const { t } = useI18n();
  const entries = queue.entries;
  const scrollRef = useRef<HTMLOListElement | null>(null);
  const savedScrollTopRef = useRef(0);
  const prevEntryCountRef = useRef(entries.length);

  // The card unmounts its list when closed. Keep the scroll offset so opening
  // it again (or a queue update while closed) does not jump back to the top.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const previousCount = prevEntryCountRef.current;
    prevEntryCountRef.current = entries.length;
    if (entries.length === 0) savedScrollTopRef.current = 0;
    if (!el) return;
    if (savedScrollTopRef.current > 0 && (entries.length !== previousCount || open)) {
      el.scrollTop = savedScrollTopRef.current;
    }
  }, [entries, open]);

  if (entries.length === 0) return null;
  const waiting = queue.entries.length - upcomingIndex(queue);
  const toggleLabel = open ? t.queuePanel.collapse : t.queuePanel.expand;

  if (!open) {
    return (
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={false}
        aria-label={`${t.queuePanel.title}: ${t.queuePanel.upcoming({ count: waiting })}. ${toggleLabel}`}
        className="flex h-10 items-center gap-1.5 rounded-full border border-[#3E3E3E] bg-black/80 px-3 text-[#E5E5E5] shadow-lg backdrop-blur focus-visible:outline-2 focus-visible:outline-[#1DB954]"
      >
        <QueueGlyph className="h-[18px] w-[18px]" />
        <span className="text-sm font-bold tabular-nums">{waiting}</span>
      </button>
    );
  }

  return (
    <section
      aria-label={t.queuePanel.title}
      className="flex max-h-[45vh] w-[clamp(14rem,58vw,22rem)] flex-col overflow-hidden rounded-xl border border-[#282828] bg-black shadow-2xl"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 py-1 pr-1 pl-3">
        <div className="min-w-0">
          <h2 className="text-sm font-bold text-white">{t.queuePanel.title}</h2>
          <p className="truncate text-[11px] text-[#B3B3B3]">{t.queuePanel.upcoming({ count: waiting })}</p>
        </div>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={true}
          aria-label={toggleLabel}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5" aria-hidden="true">
            <path d="m6 15 6-6 6 6" />
          </svg>
        </button>
      </div>
      {/* overscroll-contain: reaching the end does not drag the page along. */}
      <ol
        ref={scrollRef}
        onScroll={(event) => {
          savedScrollTopRef.current = event.currentTarget.scrollTop;
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2 [touch-action:pan-y]"
      >
        {queueRows(queue).map(({ entry, status }) => {
          const radio = smartIds.includes(entry.track.id);
          return (
            <li
              key={entry.key}
              aria-current={status === "playing" ? "true" : undefined}
              className={`flex items-center gap-2.5 rounded-md px-1.5 py-1.5 ${
                status === "playing"
                  ? "bg-[#A855F7]/15 ring-2 ring-inset ring-[#A855F7]/55"
                  : radio
                    ? "bg-[#A855F7]/10 ring-1 ring-inset ring-[#A855F7]/40"
                    : status === "played"
                      ? "opacity-40"
                      : ""
              }`}
            >
              <TrackCover
                src={entry.track.cover}
                fallbackSrc={entry.track.fallbackCover}
                className="h-9 w-9 shrink-0 rounded"
              />
              <div className="min-w-0 flex-1">
                <p className={`truncate text-[13px] text-white ${status === "playing" ? "font-bold" : ""}`}>
                  {entry.track.title}
                </p>
                <p className="truncate text-[11px] text-[#B3B3B3]">{entry.track.artist}</p>
              </div>
              {radio && (
                <span className="shrink-0 rounded-full bg-[#A855F7] px-2 py-0.5 text-[10px] font-bold text-white">
                  {t.queuePanel.radioBadge}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
