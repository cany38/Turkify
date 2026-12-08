"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import type { ExternalTrack } from "../lib/types";
import { buildFormatCacheKey } from "../lib/audio-format";
import type { AudioFormat } from "../lib/audio-format";
import {
  readStoredFormatInfo,
  knownFormatKeys,
  shouldProbeFormatKey,
  mergeFormatInfo,
  type FormatInfo,
} from "../lib/format-info-cache";
import {
  dequeueUnwantedFormatProbes,
  enqueueFormatProbes,
  formatQueueCancelRevision,
  readFormatQueueResult,
  subscribeFormatQueueCancel,
} from "../lib/format-queue";

export type { FormatInfo } from "../lib/format-info-cache";

/**
 * Rows probed in one pass. The list arrives in visible order, so the first
 * rows are the ones on screen; the rest wait until the list grows. Without
 * this the first paint queued every drawn row and the badges took minutes.
 */
const PROBE_BATCH = 12;

/** The badge shown before the probe answers, and kept when it answers null. */
const OPTIMISTIC_FORMATS: Record<AudioFormat, FormatInfo> = {
  opus: { codec: "opus", bitrate: null, ext: "opus", sampleRate: null },
  aac: { codec: "aac", bitrate: null, ext: "m4a", sampleRate: null },
};

/**
 * One shared object per format: the same input returns the same reference, so
 * a row still waiting for its probe keeps a stable prop and its memoized card
 * is not redrawn on every list render.
 */
function optimisticFormat(audioFormat: AudioFormat): FormatInfo {
  return OPTIMISTIC_FORMATS[audioFormat];
}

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
  const [knownKeys] = useState(() => new Set(knownFormatKeys(infoByKey)));
  // Which keys got any answer at all (including a null/codec-only one), so a
  // batch can finish even when the queue stopped retrying without a bitrate.
  const [answeredKeys] = useState(() => new Set<string>());
  // Bumped once a probe batch is fully answered, so the effect asks for the
  // next batch; without it the effect never re-runs (knownKeys is a stable
  // Set) and rows past the first batch keep their optimistic badge all session.
  const [batchRevision, setBatchRevision] = useState(0);
  // A playback start drains the queue; this changes so the effect re-asks.
  const cancelRevision = useSyncExternalStore(
    subscribeFormatQueueCancel,
    formatQueueCancelRevision,
    () => 0,
  );

  // Immediately sync the latest stored cache whenever the format changes.
  useEffect(() => {
    const stored = readStoredFormatInfo();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the format cache lives in localStorage; merge the stored entries after render so the badges pick up the newly selected format.
    setInfoByKey((prev) => ({ ...stored, ...prev }));
    for (const key of knownFormatKeys(stored)) {
      knownKeys.add(key);
    }
  }, [audioFormat, knownKeys]);

  useEffect(() => {
    const targets = tracks.map((track) => ({ track, key: buildFormatCacheKey(audioFormat, track) }));
    // A row the queue already answered - but this hook never heard back from -
    // is not asked again; the badge reads it straight from the queue.
    const pending = targets.filter(
      ({ key }) => shouldProbeFormatKey(key, knownKeys, readFormatQueueResult(key)),
    );
    if (pending.length === 0) return;

    // One batch at a time: the list arrives in visible order, so the first
    // rows are the ones on screen. When the batch is fully answered the
    // revision below changes and the next batch starts, so rows past the first
    // screen are not left optimistic for the whole session.
    const batch = pending.slice(0, PROBE_BATCH);
    const batchKeys = new Set(batch.map(({ key }) => key));

    // The returned cleanup drops this round's waiters: a list that scrolled
    // out or unmounted must not keep a state setter alive in the queue. It
    // also drops the rows this view left queued but never started, so they do
    // not keep running yt-dlp and hold the badge slot while the rows now on
    // screen wait.
    const dropWaiters = enqueueFormatProbes(
      batch.map(({ track }) => track),
      audioFormat,
      (key, info) => {
        const wasAnswered = answeredKeys.has(key);
        answeredKeys.add(key);
        // Only a measured answer counts as known: a null/codec-only reply must
        // stay probeable, or the badge sticks on the optimistic value forever.
        if (info !== null && info.bitrate !== null) knownKeys.add(key);
        setInfoByKey((prev) => mergeFormatInfo(prev, key, info));
        // A remembered null is replayed synchronously by the queue. Do not
        // advance the batch again for the same answer, or a failed probe would
        // re-run this effect forever (React: maximum update depth).
        if (wasAnswered) return;
        for (const batchKey of batchKeys) {
          if (!answeredKeys.has(batchKey)) return;
        }
        setBatchRevision((revision) => revision + 1);
      },
    );
    return () => {
      dropWaiters();
      dequeueUnwantedFormatProbes();
    };
  }, [tracks, audioFormat, knownKeys, answeredKeys, cancelRevision, batchRevision]);

  const current: Record<string, FormatInfo | null> = {};
  for (const track of tracks) {
    const key = buildFormatCacheKey(audioFormat, track);
    if (key in infoByKey) {
      const cached = infoByKey[key];
      if (cached === null || cached.bitrate === null) {
        // Another list may have measured this key after this hook stored the
        // codec-only answer; prefer the measured value over the stale one.
        const measured = readFormatQueueResult(key);
        if (measured && measured.bitrate !== null) {
          current[track.id] = measured;
          continue;
        }
      }
      current[track.id] = cached ?? optimisticFormat(audioFormat);
      continue;
    }
    // Answered while this row had no waiter (scrolled away, another list):
    // the queue keeps it, and nothing else would ever ask for it again.
    const remembered = readFormatQueueResult(key);
    if (remembered !== undefined) {
      current[track.id] = remembered ?? optimisticFormat(audioFormat);
      continue;
    }
    // While the probe runs the badge shows the chosen format instead of
    // blinking away, and a null answer keeps that value rather than erasing it.
    current[track.id] = optimisticFormat(audioFormat);
  }
  return current;
}
