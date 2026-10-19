"use client";

import { useEffect, useState } from "react";
import type { ExternalTrack } from "../lib/types";
import { buildFormatCacheKey } from "../lib/audio-format";
import type { AudioFormat } from "../lib/audio-format";
import {
  readStoredFormatInfo,
  type FormatInfo,
} from "../lib/format-info-cache";
import { enqueueFormatProbes, readFormatQueueResult } from "../lib/format-queue";

export type { FormatInfo } from "../lib/format-info-cache";

/**
 * Collects the real audio format of result-list tracks in the background.
 *
 * Search APIs give no codec info, so each row's source needs probing at
 * ~2-3 seconds a row. Every probe goes to one module queue; a single fetch
 * flies at a time, playback priority holds, and cancel happens at one point.
 */
export function useFormatInfo(
  tracks: ExternalTrack[],
  audioFormat: AudioFormat,
): Record<string, FormatInfo | null> {
  const [infoByKey, setInfoByKey] = useState<Record<string, FormatInfo | null>>(
    () => readStoredFormatInfo(),
  );
  // Keys the badge already knows. Kept out of the effect deps on purpose:
  // re-running the effect after every finished probe pushed one more waiter
  // for every row still in flight, and the queue is module level, so those
  // waiters piled up for the whole session. Delivered keys are added here.
  const [knownKeys] = useState(() => new Set(Object.keys(infoByKey)));

  useEffect(() => {
    const targets = tracks.map((track) => ({ track, key: buildFormatCacheKey(audioFormat, track) }));
    const pending = targets.filter(({ key }) => !knownKeys.has(key));
    if (pending.length === 0) return;

    // The returned cleanup drops this round's waiters: a list that scrolled
    // out or unmounted must not keep a state setter alive in the queue.
    return enqueueFormatProbes(
      pending.map(({ track }) => track),
      audioFormat,
      (key, info) => {
        knownKeys.add(key);
        setInfoByKey((prev) => (key in prev ? prev : { ...prev, [key]: info }));
      },
    );
  }, [tracks, audioFormat, knownKeys]);

  const current: Record<string, FormatInfo | null> = {};
  for (const track of tracks) {
    const key = buildFormatCacheKey(audioFormat, track);
    if (key in infoByKey) {
      current[track.id] = infoByKey[key] ?? null;
      continue;
    }
    // Answered while this row had no waiter (scrolled away, another list):
    // the queue keeps it, and nothing else would ever ask for it again.
    const remembered = readFormatQueueResult(key);
    if (remembered !== undefined) current[track.id] = remembered;
  }
  return current;
}
