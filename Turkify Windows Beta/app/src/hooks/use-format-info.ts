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
  const [knownKeys] = useState(() => new Set(Object.keys(infoByKey)));

  // Immediately sync latest stored cache whenever audioFormat changes or updates
  useEffect(() => {
    const stored = readStoredFormatInfo();
    setInfoByKey((prev) => ({ ...stored, ...prev }));
    for (const key of Object.keys(stored)) {
      knownKeys.add(key);
    }
  }, [audioFormat, knownKeys]);

  // Listen for background updates across components
  useEffect(() => {
    const handleUpdate = (event: Event) => {
      const custom = event as CustomEvent<{ key: string; info: FormatInfo }>;
      if (custom.detail?.key && custom.detail?.info) {
        knownKeys.add(custom.detail.key);
        setInfoByKey((prev) => ({ ...prev, [custom.detail.key]: custom.detail.info }));
      }
    };
    window.addEventListener("turkify:format-info-updated", handleUpdate);
    return () => window.removeEventListener("turkify:format-info-updated", handleUpdate);
  }, [knownKeys]);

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
        setInfoByKey((prev) => ({ ...prev, [key]: info }));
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
    if (remembered !== undefined) {
      current[track.id] = remembered;
      continue;
    }
    // Instant optimistic fallback while probe is running so badge never lags on format switch
    current[track.id] = {
      codec: audioFormat === "opus" ? "opus" : "aac",
      bitrate: null,
      ext: audioFormat === "opus" ? "opus" : "m4a",
      sampleRate: null,
    };
  }
  return current;
}
