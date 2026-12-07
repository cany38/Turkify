"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SmartNotice } from "../lib/smart-queue";
import { useI18n } from "./locale-provider";

/** How long a shuffle/repeat notice stays above the controls. */
const NOTICE_MS = 2600;

export interface SmartNoticeItem {
  id: number;
  kind: SmartNotice;
}

/**
 * Short notices above the play controls. One per kind: pressing again renews
 * it; two different notices stack (older on top) instead of overlapping.
 */
export function useSmartNotices() {
  const [notices, setNotices] = useState<SmartNoticeItem[]>([]);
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

export interface SuggestionError {
  id: number;
  message: string;
}

/** The latest suggestion failure, shown for a while; each failure has its own id. */
export function useSuggestionError(error: SuggestionError | null | undefined): SuggestionError | null {
  const [hiddenId, setHiddenId] = useState(0);
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setHiddenId(error.id), SUGGESTION_ERROR_MS);
    return () => window.clearTimeout(timer);
  }, [error]);
  return error && error.id !== hiddenId ? error : null;
}

/** Stack placed right above a row of play controls (its parent is `relative`). */
export function SmartNoticeStack({ notices, error }: { notices: SmartNoticeItem[]; error?: SuggestionError | null }) {
  const { t } = useI18n();
  if (notices.length === 0 && !error) return null;
  return (
    <div
      aria-live="polite"
      className="pointer-events-none absolute bottom-[calc(100%+0.5rem)] left-1/2 z-[70] flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col items-center gap-1.5"
    >
      {notices.map((notice) => (
        <p
          key={notice.id}
          role="status"
          className="rounded-full bg-[#A855F7] px-3 py-1.5 text-center text-xs font-semibold text-white shadow-lg"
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
      {error && (
        <p
          role="alert"
          className="rounded-2xl bg-[#E91429] px-3 py-1.5 text-center text-xs font-semibold text-white shadow-lg"
        >
          {t.player.smartFetchFailed}: {error.message}
        </p>
      )}
    </div>
  );
}
