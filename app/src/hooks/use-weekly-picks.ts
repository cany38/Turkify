"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ListeningHistory } from "../lib/listening-history";
import type { SongLike } from "../lib/smart-queue";
import { fetchSimilarTracks } from "../lib/spotify-similar";
import type { ExternalTrack } from "../lib/types";
import {
  composeWeeklyPicks,
  loadWeeklyPicks,
  nextStoredWeeklyPicks,
  nextWeekStart,
  rememberedWeeklySongs,
  pickWeeklySeeds,
  saveWeeklyPicks,
  weekKey,
  type StoredWeeklyPicks,
} from "../lib/weekly-picks";

/** Each seed's answer is asked for in full; the composer trims it. */
const ANSWER_SIZE = 30;

export type WeeklyPicksState =
  | { status: "hidden" }
  | { status: "loading" }
  | { status: "few-listens" }
  | { status: "error"; error: string }
  | { status: "ready"; tracks: ExternalTrack[]; seeds: string[] };

interface Options {
  /** The library and history have loaded; before that nothing is decided. */
  ready: boolean;
  /** Songs already owned: the seeds come from their listens, and none is picked. */
  tracks: (SongLike & { id: string })[];
  history: ListeningHistory;
}

/**
 * "Weekly picks" on the home page. A list is built once per week, the first
 * time the app is open after Sunday night turns into Monday, and kept in
 * this browser until the next week starts. A list built mid-week (the first
 * one, or after a failure) still lasts only until Monday.
 */
export function useWeeklyPicks({ ready, tracks, history }: Options): {
  state: WeeklyPicksState;
  retry: () => void;
} {
  const [hydrated, setHydrated] = useState(false);
  const [week, setWeek] = useState(() => weekKey(new Date()));
  const [stored, setStored] = useState<StoredWeeklyPicks | null>(null);
  const [failure, setFailure] = useState<{ week: string; error: string } | null>(null);
  const inFlightRef = useRef<string | null>(null);

  // Hydrate after mount to prevent SSR / client mismatch warnings
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage is browser-only; hydrate after the initial render to keep SSR markup stable.
    setHydrated(true);
    setWeek(weekKey(new Date()));
    setStored(loadWeeklyPicks());
  }, []);

  // A new week starts at local midnight; the page may be open across it, and
  // a computer that slept wakes up with the timer late, so focus checks too.
  useEffect(() => {
    const check = () => setWeek(weekKey(new Date()));
    const timer = window.setTimeout(check, nextWeekStart(new Date()).getTime() - Date.now() + 1000);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [week]);

  // Recency only orders the artists; whether there are any does not need the clock.
  const enough = useMemo(
    () => ready && pickWeeklySeeds(tracks, history, 0).length > 0,
    [ready, tracks, history],
  );
  const current = stored?.week === week ? stored : null;
  const failed = failure?.week === week ? failure.error : null;

  const latestRef = useRef({ tracks, history, stored });
  useEffect(() => {
    latestRef.current = { tracks, history, stored };
  }, [tracks, history, stored]);

  useEffect(() => {
    if (!ready || !enough || current || failed || inFlightRef.current === week) return;
    inFlightRef.current = week;
    const controller = new AbortController();
    void (async () => {
      try {
        const { tracks: library, history: listened, stored: before } = latestRef.current;
        const weekSeeds = pickWeeklySeeds(library, listened, Date.now());
        const answers = await Promise.all(
          weekSeeds.map((seed) => fetchSimilarTracks(seed.artist, seed.title, ANSWER_SIZE, controller.signal)),
        );
        if (controller.signal.aborted) return;
        inFlightRef.current = null;
        const errors = answers.flatMap((answer) => (answer.error ? [answer.error] : []));
        // One seed failing leaves the others; only a full failure is an error.
        if (errors.length === answers.length) {
          setFailure({ week, error: errors[0] });
          return;
        }
        const picks = composeWeeklyPicks(
          answers.map((answer) => answer.tracks),
          library,
          rememberedWeeklySongs(before, week),
          week,
        );
        const next = nextStoredWeeklyPicks(before, week, weekSeeds.map((seed) => seed.artist), picks);
        saveWeeklyPicks(next);
        setStored(next);
      } catch (err) {
        if (!controller.signal.aborted) {
          setFailure({ week, error: err instanceof Error ? err.message : String(err) });
        }
      }
    })();
    return () => {
      controller.abort();
      if (inFlightRef.current === week) inFlightRef.current = null;
    };
  }, [ready, enough, current, failed, week]);

  const retry = useCallback(() => setFailure(null), []);

  let state: WeeklyPicksState;
  if (!hydrated || !ready) state = { status: "loading" };
  else if (current) state = { status: "ready", tracks: current.tracks, seeds: current.seeds };
  else if (failed) state = { status: "error", error: failed };
  else if (!enough) state = { status: "few-listens" };
  else state = { status: "loading" };
  return { state, retry };
}
