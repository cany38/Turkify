"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import type { ExternalTrack, LocalTrack } from "../lib/types";
import { stableDownloadTrackId } from "../lib/library-identity";
import { audioFormatExtension } from "../lib/audio-format";
import { parseDispositionFileName } from "../lib/download-headers";
import type { AudioFormat } from "../lib/audio-format";
import { mediaDownloadQueue, type DownloadPriority, type DownloadQueueBatch } from "../lib/download-queue";
import { createProgressId } from "../lib/android-runtime";
import { useI18n } from "../components/locale-provider";
import type { PodcastQuality } from "../lib/podcast";

export interface DownloadState {
  trackId: string;
  /** "queued" waits its turn in the serial queue; progress starts once it runs. */
  stage: "queued" | "downloading" | "needs-aac-confirmation" | "done" | "error";
  message?: string;
  percent?: number;
  phase?: "matching" | "downloading";
  /** When the Opus request fails for another reason too, the user may try AAC. */
  aacRetryAvailable?: boolean;
  /** YouTube's bot check refused the download; the row shows how to get a new IP. */
  youtubeBlocked?: boolean;
}

/** Podcast rows pick a quality: audio-only, or a video capped at a height. */
export interface PodcastDownloadOptions {
  quality: PodcastQuality;
  podcast: true;
}

// Server counterpart of ongoing requests: track -> progress id.
// A closing tab cancels them in bulk via beacon.
const activeProgressIds = new Map<string, string>();

function sendCancel(progressIds: string[]): void {
  if (progressIds.length === 0) return;
  try {
    const body = JSON.stringify({ progressIds });
    // On the phone only `fetch` reaches the native bridge; a beacon goes to
    // the WebView's own server and the download was never told to stop.
    if (!Capacitor.isNativePlatform() && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon("/api/download/cancel", blob)) return;
    }
    void fetch("/api/download/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // ignore
  }
}

let pagehideWired = false;
if (typeof window !== "undefined" && !pagehideWired) {
  pagehideWired = true;
  window.addEventListener("pagehide", () => {
    sendCancel(Array.from(new Set(activeProgressIds.values())));
  });
}

export function enqueueQueuedDownload<T>(input: {
  id: string;
  formatOverride?: AudioFormat;
  run: (signal: AbortSignal) => Promise<T>;
}): Promise<T | undefined> {
  const priority: DownloadPriority = input.formatOverride ? "codec" : "normal";
  return mediaDownloadQueue.enqueue({ id: input.id, priority, run: input.run });
}

export function useDownload(audioFormat: AudioFormat) {
  const { t } = useI18n();
  const [states, setStates] = useState<Record<string, DownloadState>>({});
  // Downloads continue across page changes; finished/cancelled info lives here.
  const controllersRef = useRef(new Map<string, AbortController>());
  const cancelledRef = useRef(new Set<string>());
  const queueIdsRef = useRef(new Map<string, string>());
  const doneTimersRef = useRef(new Map<string, number>());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const timers = doneTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const clearStateEntry = useCallback((id: string) => {
    setStates((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const performDownload = useCallback(async (
      track: ExternalTrack,
      onSaved: (local: LocalTrack) => void,
      formatOverride?: AudioFormat,
      onFailure?: (message: string) => void,
      queueSignal?: AbortSignal,
      podcastOptions?: PodcastDownloadOptions,
    ): Promise<boolean> => {
      const id = track.id;
      const requestedFormat = formatOverride ?? audioFormat;
      const videoMode = podcastOptions !== undefined && podcastOptions.quality !== "audio";
      const allowAacFallback = !videoMode && requestedFormat === "opus";
      const videoHeight = videoMode ? Number.parseInt(podcastOptions!.quality, 10) : 0;
      const progressId = createProgressId();
      const controller = new AbortController();
      const abortFromQueue = () => controller.abort();
      if (queueSignal?.aborted) controller.abort();
      queueSignal?.addEventListener("abort", abortFromQueue, { once: true });
      controllersRef.current.set(id, controller);
      activeProgressIds.set(id, progressId);
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // One poll chain per attempt: a retry bumps the generation so the old
      // chain stops rescheduling instead of doubling the progress requests.
      let pollGeneration = 0;
      const poll = async (generation: number) => {
        try {
          const response = await fetch(`/api/download?id=${progressId}`, { cache: "no-store" });
          const data = await response.json();
          if (!stopped && generation === pollGeneration && typeof data.percent === "number") setStates((prev) => ({ ...prev, [id]: { trackId: id, stage: "downloading", percent: data.percent, ...(data.phase === "matching" ? { phase: "matching" as const } : {}) } }));
        } catch { /* The download request determines success or failure. */ }
        if (!stopped && generation === pollGeneration) timer = setTimeout(() => poll(generation), 700);
      };

      setStates((prev) => ({ ...prev, [id]: { trackId: id, stage: "downloading" } }));

      const isSpotify = track.source === "spotify";
      const payload: Record<string, unknown> = {
        progressId,
        source: track.source,
        title: track.title,
        artist: track.artist,
        album: track.album,
        cover: track.cover,
        format: requestedFormat,
        ...(formatOverride ? { priority: "codec" } : {}),
        ...(podcastOptions ? { podcast: true } : {}),
        ...(videoMode ? { mode: "video", quality: String(videoHeight) } : {}),
      };
      // Expected duration weeds out the wrong version at match time.
      if (track.duration > 0) {
        payload.duration = String(Math.round(track.duration));
      }
      if (track.source === "youtube") {
        payload.videoId = track.videoId;
      }
      if (track.source === "instagram") {
        payload.instagramUrl = track.externalUrl;
      }
      if (isSpotify) {
        const rawId = (track as { id: string }).id;
        payload.spotifyId = rawId;
        payload.spotifyUrl = (track as { externalUrl: string }).externalUrl ?? "";
      }

      const MAX_RETRIES = 2; // Up to 3 total attempts with exponential backoff
      let res: Response | null = null;
      try {
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
          if (attempt > 0) {
            if (controller.signal.aborted || queueSignal?.aborted || cancelledRef.current.has(id)) {
              // Keep the flag: the bulk summary asks isCancelled() after this
              // settles; deleting it here made a cancelled track count as failed.
              clearStateEntry(id);
              return false;
            }
            const backoffMs = 1000 * Math.pow(2, attempt - 1);
            setStates((prev) => ({
              ...prev,
              [id]: {
                trackId: id,
                stage: "downloading",
                message: `Yeniden deneniyor (${attempt}/${MAX_RETRIES})...`,
                percent: prev[id]?.percent,
              },
            }));
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, backoffMs);
              controller.signal.addEventListener("abort", () => {
                clearTimeout(t);
                resolve();
              }, { once: true });
            });
            if (controller.signal.aborted || queueSignal?.aborted || cancelledRef.current.has(id)) {
              // Keep the flag: the bulk summary asks isCancelled() after this
              // settles; deleting it here made a cancelled track count as failed.
              clearStateEntry(id);
              return false;
            }
          }

          pollGeneration += 1;
          const generation = pollGeneration;
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => poll(generation), 700);
          try {
            res = await fetch("/api/download", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
              signal: controller.signal,
            });
          } catch {
            // Cancelling is not an error: the row goes idle, stays out of the queue count.
            if (controller.signal.aborted || cancelledRef.current.has(id)) {
              // Keep the flag: the bulk summary asks isCancelled() after this
              // settles; deleting it here made a cancelled track count as failed.
              clearStateEntry(id);
              return false;
            }
            if (attempt < MAX_RETRIES) continue;
            const msg = t.download.failedGeneric;
            setStates((prev) => ({
              ...prev,
              [id]: {
                trackId: id,
                stage: "error",
                message: msg,
                ...(allowAacFallback ? { aacRetryAvailable: true } : {}),
              },
            }));
            onFailure?.(msg);
            return false;
          }

          if (res.ok) {
            const declaredSize = Number(res.headers.get("X-File-Size") ?? res.headers.get("Content-Length"));
            if (Number.isFinite(declaredSize) && declaredSize > 0 && declaredSize < 1024) {
              void res.body?.cancel().catch(() => undefined);
              if (attempt < MAX_RETRIES) continue;
              stopped = true;
              const msg = t.download.fileTooSmall;
              setStates((prev) => ({
                ...prev,
                [id]: {
                  trackId: id,
                  stage: "error",
                  message: msg,
                  ...(allowAacFallback ? { aacRetryAvailable: true } : {}),
                },
              }));
              onFailure?.(msg);
              return false;
            }
            break;
          }

          let youtubeBlocked = false;
          let reason = "";
          try {
            const data = (await res.json()) as {
              code?: string;
              error?: string;
              name?: string;
              fileName?: string;
              libraryId?: string | null;
            };
            // The real reason (403, bot check, too large...) instead of a bare
            // "failed"; Python/Java class names are dropped for readability.
            if (typeof data.error === "string") {
              reason = data.error.replace(/\b[A-Za-z.]*(?:Error|Exception): /g, "").trim();
            }
            if (data.code === "ALREADY_IN_LIBRARY" && (data.name || data.fileName)) {
              // The first request committed the file but its response was
              // lost. Treat the retry's duplicate answer as the success it is.
              const headers = new Headers();
              headers.set("X-Saved-File", encodeURIComponent(data.name ?? data.fileName ?? ""));
              if (data.libraryId) headers.set("X-Library-Id", data.libraryId);
              res = new Response(null, { status: 200, headers });
              break;
            }
            if (data.code === "OPUS_UNAVAILABLE" && allowAacFallback) {
              setStates((prev) => ({
                ...prev,
                [id]: {
                  trackId: id,
                  stage: "needs-aac-confirmation",
                  percent: prev[id]?.percent,
                },
              }));
              return false;
            }
            if (data.code === "YOUTUBE_RATE_LIMITED") {
              youtubeBlocked = true;
              mediaDownloadQueue.pauseFor(60_000);
              const blockedMsg = reason || t.download.failedGeneric;
              setStates((prev) => ({ ...prev, [id]: { trackId: id, stage: "error", youtubeBlocked: true, message: blockedMsg } }));
              onFailure?.(blockedMsg);
              return false;
            }
          } catch {
            // Fall through to the localized generic below.
          }
          const msg = reason || t.download.failedGeneric;
          // Do not retry on non-transient client errors
          if (res.status === 400 || res.status === 404 || res.status === 409 || res.status === 413 || res.status === 499) {
            setStates((prev) => ({
              ...prev,
              [id]: {
                trackId: id,
                stage: "error",
                youtubeBlocked,
                message: msg,
                ...(allowAacFallback ? { aacRetryAvailable: true } : {}),
              },
            }));
            onFailure?.(msg);
            return false;
          }
          if (attempt < MAX_RETRIES) continue;
          setStates((prev) => ({
            ...prev,
            [id]: {
              trackId: id,
              stage: "error",
              youtubeBlocked,
              message: msg,
              ...(allowAacFallback ? { aacRetryAvailable: true } : {}),
            },
          }));
          onFailure?.(msg);
          return false;
        }

        if (!res) return false;
        const declaredSize = Number(res.headers.get("X-File-Size") ?? res.headers.get("Content-Length"));
        stopped = true;
        // The file already sits in Musics on the server; hauling the same
        // bytes to the browser again would stall the tick for nothing.
        void res.body?.cancel().catch(() => undefined);

        const disposition = res.headers.get("Content-Disposition") ?? "";
        const savedFile = res.headers.get("X-Saved-File");
        const libraryId = res.headers.get("X-Library-Id")?.trim() ?? "";
        const headerTitle = res.headers.get("X-Track-Title");
        const headerArtist = res.headers.get("X-Track-Artist");
        const headerAlbum = res.headers.get("X-Track-Album");
        const headerCover = res.headers.get("X-Track-Cover");
        const nativePath = res.headers.get("X-Native-Path");
        const nativeCoverPath = res.headers.get("X-Cover-Native-Path");

        let decodedTitle: string | null = null;
        let decodedArtist: string | null = null;
        let decodedAlbum: string | null = null;
        let decodedCover: string | null = null;
        try {
          if (headerTitle) decodedTitle = decodeURIComponent(headerTitle);
        } catch {
          decodedTitle = headerTitle;
        }
        try {
          if (headerArtist) decodedArtist = decodeURIComponent(headerArtist);
        } catch {
          decodedArtist = headerArtist;
        }
        try {
          if (headerAlbum) decodedAlbum = decodeURIComponent(headerAlbum);
        } catch {
          decodedAlbum = headerAlbum;
        }
        try {
          if (headerCover) decodedCover = decodeURIComponent(headerCover);
        } catch {
          decodedCover = headerCover;
        }

        const safeBase = sanitizeFileStem(decodedTitle ?? track.title);
        // The file name comes from the server first, generated locally when missing.
        let fileName: string | undefined;
        if (savedFile) {
          try {
            fileName = decodeURIComponent(savedFile).trim();
          } catch {
            fileName = savedFile.trim();
          }
          if (!fileName) fileName = undefined;
        }
        if (!fileName && disposition) {
          const parsed = parseDispositionFileName(disposition);
          if (parsed) fileName = parsed;
        }
        if (!fileName) fileName = `${safeBase}${audioFormatExtension(requestedFormat)}`;
        // The server already wrote the file into the Musics folder; id and address derive from disk, no blob kept.
        const localId = libraryId
          ? stableDownloadTrackId(libraryId)
          : `disk-${fileName}`;
        const objectUrl = nativePath
          ? Capacitor.convertFileSrc(decodeURIComponent(nativePath))
          : `/api/media?f=${encodeURIComponent(fileName)}`;
        const local: LocalTrack = {
          id: localId,
          title: (decodedTitle ?? track.title).slice(0, 80),
          artist: (decodedArtist ?? track.artist).slice(0, 80) || t.download.fallbackArtist,
          album: (decodedAlbum ?? track.album).slice(0, 80) || t.download.fallbackAlbum,
          duration: track.duration || 0,
          cover: nativeCoverPath
            ? Capacitor.convertFileSrc(decodeURIComponent(nativeCoverPath))
            : decodedCover ?? track.cover ?? "/covers/demo-01.svg",
          source: "local",
          objectUrl,
          origin: track.source,
          externalId: track.id,
          fileName,
          ...(podcastOptions ? { podcast: true } : {}),
          ...(videoMode ? { videoHeight } : {}),
          ...(Number.isFinite(declaredSize) && declaredSize > 0
            ? { fileSize: declaredSize }
            : {}),
        };

        onSaved(local);

        if (!mountedRef.current) return true;
        setStates((prev) => ({ ...prev, [id]: { trackId: id, stage: "done" } }));
        const prevDoneTimer = doneTimersRef.current.get(id);
        if (prevDoneTimer !== undefined) window.clearTimeout(prevDoneTimer);
        const doneTimer = window.setTimeout(() => {
          doneTimersRef.current.delete(id);
          if (!mountedRef.current) return;
          setStates((prev) => {
            const next = { ...prev };
            const cur = next[id];
            if (cur && cur.stage === "done") delete next[id];
            return next;
          });
        }, 4000);
        doneTimersRef.current.set(id, doneTimer);
        return true;
      } catch {
        // Cancelling is not an error: the row goes idle, stays out of the queue count.
        if (controller.signal.aborted || cancelledRef.current.has(id)) {
          // Keep the flag for isCancelled(); it is consumed there.
          clearStateEntry(id);
          return false;
        }
        const msg = t.download.failedGeneric;
        setStates((prev) => ({
          ...prev,
          [id]: {
            trackId: id,
            stage: "error",
            message: msg,
            ...(allowAacFallback ? { aacRetryAvailable: true } : {}),
          },
        }));
        onFailure?.(msg);
        return false;
      }
      finally {
        stopped = true;
        controllersRef.current.delete(id);
        activeProgressIds.delete(id);
        if (timer) clearTimeout(timer);
        queueSignal?.removeEventListener("abort", abortFromQueue);
      }
    }, [audioFormat, clearStateEntry, t]);

  const download = useCallback(
    async (
      track: ExternalTrack,
      onSaved: (local: LocalTrack) => void,
      formatOverride?: AudioFormat,
      podcastOptions?: PodcastDownloadOptions,
    ): Promise<boolean> => {
      const id = track.id;
      if (mediaDownloadQueue.has(id)) return false;
      // A new request starts clean: a cancel that landed as the previous
      // attempt finished must not make this one's real error read "cancelled".
      cancelledRef.current.delete(id);
      let didRun = false;
      queueIdsRef.current.set(id, id);
      // The task waits its turn behind the serial queue; it only turns
      // "downloading" (and starts reporting progress) when the queue runs it,
      // so a waiting row never sits on a frozen "0 %".
      setStates((prev) => ({ ...prev, [id]: { trackId: id, stage: "queued" } }));
      const queued = enqueueQueuedDownload({
        id,
        formatOverride,
        run: (signal) => {
          didRun = true;
          return performDownload(track, onSaved, formatOverride, undefined, signal, podcastOptions);
        },
      });
      const result = await queued;
      queueIdsRef.current.delete(id);
      if (result === undefined && !didRun) {
        setStates((prev) => {
          const cur = prev[id];
          if (!cur || (cur.stage !== "queued" && cur.stage !== "downloading")) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
        return false;
      }
      return result === true;
    },
    [performDownload],
  );

  const downloadBatch = useCallback(
    async (
      batchId: string,
      tracks: ExternalTrack[],
      onSaved: (local: LocalTrack) => void,
      callbacks?: Pick<DownloadQueueBatch<boolean>, "onTaskStart" | "onTaskSettled">,
      podcastOptionsFor?: (track: ExternalTrack) => PodcastDownloadOptions | undefined,
    ): Promise<boolean[]> => {
      // enqueue() drops an id that is already queued and never calls back, so
      // the bulk summary would wait forever for a task that never ran. Detect
      // those here and settle them as skipped instead.
      const skipped = new Set<string>();
      for (const track of tracks) {
        cancelledRef.current.delete(track.id);
        queueIdsRef.current.set(track.id, track.id);
        if (mediaDownloadQueue.has(track.id)) skipped.add(track.id);
      }
      for (const track of tracks) {
        if (!skipped.has(track.id)) continue;
        queueIdsRef.current.delete(track.id);
        callbacks?.onTaskSettled?.(track.id, undefined);
      }
      const queued = mediaDownloadQueue.enqueueBatch({
        id: batchId,
        priority: "normal",
        tasks: tracks
          .filter((track) => !skipped.has(track.id))
          .map((track) => ({
            id: track.id,
            run: (signal) => performDownload(track, onSaved, undefined, undefined, signal, podcastOptionsFor?.(track)),
          })),
        ...callbacks,
      });
      const results = await queued;
      for (const track of tracks) queueIdsRef.current.delete(track.id);
      let cursor = 0;
      return tracks.map((track) => {
        if (skipped.has(track.id)) return false;
        const result = results[cursor];
        cursor += 1;
        return result === true;
      });
    },
    [performDownload],
  );

  const clearError = useCallback((trackId: string) => {
    setStates((prev) => {
      const cur = prev[trackId];
      if (!cur || (cur.stage !== "error" && cur.stage !== "needs-aac-confirmation")) return prev;
      const next = { ...prev };
      delete next[trackId];
      return next;
    });
  }, []);

  /**
   * Stops the currently downloading request: the server kills yt-dlp, no
   * half file lands in Musics, downloads halt. A closing tab cuts the
   * request itself from the browser, same path runs.
   */
  const cancelDownload = useCallback((trackId: string) => {
    cancelledRef.current.add(trackId);
    // The queue id belongs to this panel's own enqueue: cancelling it stops a
    // task still waiting in line, before any controller exists for it.
    const queueId = queueIdsRef.current.get(trackId);
    if (queueId) mediaDownloadQueue.cancel(queueId);
    const ownsRun = controllersRef.current.has(trackId);
    controllersRef.current.get(trackId)?.abort();
    if (ownsRun) {
      const progressId = activeProgressIds.get(trackId);
      if (progressId) {
        activeProgressIds.delete(trackId);
        sendCancel([progressId]);
      }
    }
    if (ownsRun || queueId) {
      clearStateEntry(trackId);
      return;
    }
    // The id belongs to another hook instance's run (e.g. the second panel
    // showing the same song). Clearing this panel's optimistic row is safe;
    // killing the other instance's real download is not.
    setStates((prev) => {
      const cur = prev[trackId];
      if (!cur || (cur.stage !== "queued" && cur.stage !== "downloading")) return prev;
      const next = { ...prev };
      delete next[trackId];
      return next;
    });
  }, [clearStateEntry]);

  const stopBatch = useCallback((batchId: string) => {
    mediaDownloadQueue.stopBatch(batchId);
  }, []);

  /** Read once so a bulk queue never mistakes a cancelled track for failed. */
  const isCancelled = useCallback((trackId: string) => {
    if (!cancelledRef.current.has(trackId)) return false;
    cancelledRef.current.delete(trackId);
    return true;
  }, []);

  return { states, download, downloadBatch, clearError, cancelDownload, stopBatch, isCancelled };
}

function sanitizeFileStem(value: string): string {
  const base = value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "").replace(/[\u200B-\u200D\uFEFF]/g, "").replace(/[\x00-\x1F\x7F\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return base.length > 0 ? base : "parca";
}
