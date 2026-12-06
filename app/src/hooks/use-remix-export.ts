"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RemixSettings } from "../lib/audio-effects";
import type { Track } from "../lib/types";
import {
  REMIX_SINGLE_SHOT_MAX_BYTES,
  RemixRenderError,
  chunkPlan,
  remixFileName,
  renderRemix,
} from "../lib/remix-export";
import type { RemixExportFormat } from "../lib/remix-export";
import { isVideoTrack } from "../lib/podcast";
import { getPlayableUrl } from "./use-audio-player";
import { useI18n } from "../components/locale-provider";
import type { Messages } from "../lib/i18n";

export type RemixExportStatus =
  | { phase: "idle" }
  | { phase: "rendering" }
  | { phase: "saving" }
  | { phase: "done"; name: string; dir: string }
  | { phase: "error"; message: string };

export interface RemixDirInfo {
  dir: string;
  /** false means the user never picked; the OS downloads folder is showing. */
  custom: boolean;
  /** Why the folder is currently unwritable; null when fine. */
  problem: string | null;
}

async function readError(response: Response, t: Messages): Promise<string> {
  try {
    // Drain the body so the connection can be reused; the server text is not
    // shown because it is Turkish and may contain technical paths.
    await response.json();
  } catch {
    // Body is not JSON; the status below is enough for a localized message.
  }
  if (response.status === 413) return t.remixExport.fileTooLarge;
  if (response.status === 404) return t.remixExport.uploadNotFound;
  if (response.status >= 500) return t.remixExport.saveFailed;
  return t.remixExport.serverError({ status: response.status });
}

/** An error whose message is already localized and safe to show. */
class LocalizedRemixError extends Error {}

function remixErrorMessage(err: unknown, t: Messages): string {
  if (err instanceof RemixRenderError) {
    return err.code === "UNSUPPORTED_AUDIO"
      ? t.remixExport.unsupportedAudio
      : t.remixExport.wavTooLarge;
  }
  if (err instanceof LocalizedRemixError) return err.message;
  return t.remixExport.exportFailed;
}

/**
 * Pours the remix into a file inside the user's chosen folder.
 *
 * The target folder lives on the server; here it is only read and shown,
 * so the user never re-picks a location per download.
 */

interface SavedBlob {
  name: string;
  dir: string;
}

function readSavedRecord(data: unknown, fallbackName: string, fallbackDir: string): SavedBlob {
  const record = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  return {
    name: typeof record.name === "string" ? record.name : fallbackName,
    dir: typeof record.dir === "string" ? record.dir : fallbackDir,
  };
}

function randomUploadId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Fall through to the Math.random fallback below.
  }
  return `zz-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffff_ffff)
    .toString(36)
    .padStart(7, "0")}`;
}

/** Small files ride one request, as before. */
async function saveSingleBlob(
  name: string,
  blob: Blob,
  format: RemixExportFormat,
  fallbackDir: string,
  t: Messages,
): Promise<SavedBlob> {
  const saved = await fetch(
    `/api/remix/save?name=${encodeURIComponent(name)}&format=${format}`,
    {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: blob,
    },
  );
  if (!saved.ok) throw new LocalizedRemixError(await readError(saved, t));
  const data: unknown = await saved.json();
  const record = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  // WAV answers carry the exact byte count; converted answers carry the
  // converted size, which only has to be a plausible file.
  if (format === "wav") {
    if (record.bytes !== blob.size) {
      throw new LocalizedRemixError(
        t.remixExport.saveIncomplete({
          bytes: typeof record.bytes === "number" ? String(record.bytes) : "?",
          total: String(blob.size),
        }),
      );
    }
  } else if (typeof record.bytes !== "number" || record.bytes < 1024) {
    throw new LocalizedRemixError(t.remixExport.convertFailed({ format: format.toUpperCase() }));
  }
  return readSavedRecord(data, name, fallbackDir);
}

/**
 * Large files ride sequential chunks the server appends.
 *
 * One request body is cut at ~10 MiB by the platform, which used to save
 * every full-length remix as a ~50 second stub. Chunks stay at 4 MiB; the
 * last answer carries the total, which must equal the blob or the save
 * counts as failed. Any failure aborts the upload server side so no half
 * file lingers.
 *
 * Every chunk echoes the original display name: the server matches its stem
 * against the registered upload, while the working file on disk keeps the
 * claimed (possibly uniquified) name.
 */
async function saveChunkedBlob(
  name: string,
  blob: Blob,
  format: RemixExportFormat,
  fallbackDir: string,
  t: Messages,
): Promise<SavedBlob> {
  const chunks = chunkPlan(blob.size);
  if (chunks.length === 0) throw new LocalizedRemixError(t.remixExport.nothingToSave);
  const uploadId = randomUploadId();
  const abort = () => {
    void fetch(`/api/remix/save?uploadId=${encodeURIComponent(uploadId)}`, {
      method: "DELETE",
    }).catch(() => undefined);
  };
  try {
    for (const chunk of chunks) {
      const part = blob.slice(chunk.start, chunk.end);
      const saved = await fetch(
        `/api/remix/save?name=${encodeURIComponent(name)}` +
          `&format=${format}` +
          `&uploadId=${encodeURIComponent(uploadId)}` +
          `&index=${chunk.index}&count=${chunks.length}&total=${blob.size}`,
        {
          method: "POST",
          headers: { "Content-Type": "audio/wav" },
          body: part,
        },
      );
      if (!saved.ok) throw new LocalizedRemixError(await readError(saved, t));
      const data: unknown = await saved.json();
      const record = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
      const last = chunk.index === chunks.length - 1;
      if (last) {
        if (record.saved !== true) throw new LocalizedRemixError(t.remixExport.saveInterrupted);
        if (format === "wav") {
          if (record.bytes !== blob.size) {
            throw new LocalizedRemixError(
              t.remixExport.saveIncomplete({
                bytes: typeof record.bytes === "number" ? String(record.bytes) : "?",
                total: String(blob.size),
              }),
            );
          }
        } else if (typeof record.bytes !== "number" || record.bytes < 1024) {
          throw new LocalizedRemixError(t.remixExport.convertFailed({ format: format.toUpperCase() }));
        }
        return readSavedRecord(data, name, fallbackDir);
      }
      if (record.saved === true) throw new LocalizedRemixError(t.remixExport.serverFinishedEarly);
    }
    throw new LocalizedRemixError(t.remixExport.saveInterrupted);
  } catch (err) {
    abort();
    throw err;
  }
}
export function useRemixExport() {
  const { t } = useI18n();
  const [dirInfo, setDirInfo] = useState<RemixDirInfo | null>(null);
  const [status, setStatus] = useState<RemixExportStatus>({ phase: "idle" });
  const runningRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/download-dir", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: unknown) => {
        if (cancelled || typeof data !== "object" || data === null) return;
        const record = data as Record<string, unknown>;
        if (typeof record.dir !== "string") return;
        setDirInfo({
          dir: record.dir,
          custom: record.custom === true,
          problem: typeof record.problem === "string" ? record.problem : null,
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  /** Returns the error text, null on success. */
  const changeDir = useCallback(async (next: string): Promise<string | null> => {
    let response: Response;
    try {
      response = await fetch("/api/download-dir", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dir: next }),
      });
    } catch {
      return t.remixExport.serverUnreachable;
    }
    if (!response.ok) return await readError(response, t);
    const data: unknown = await response.json().catch(() => null);
    const dir =
      typeof data === "object" && data !== null && typeof (data as Record<string, unknown>).dir === "string"
        ? ((data as Record<string, unknown>).dir as string)
        : next;
    setDirInfo({ dir, custom: true, problem: null });
    return null;
  }, [t]);

  const exportRemix = useCallback(
    async (
      track: Track,
      settings: RemixSettings,
      format: RemixExportFormat = "wav",
    ): Promise<void> => {
      if (runningRef.current) return;
      const url = getPlayableUrl(track);
      if (!url) {
        setStatus({ phase: "error", message: t.remixExport.noSource });
        return;
      }
      runningRef.current = true;
      setStatus({ phase: "rendering" });
      try {
        const response = await fetch(url);
        if (!response.ok) throw new LocalizedRemixError(t.remixExport.fetchFailed);
        const audioData = await response.arrayBuffer();
        const blob = await renderRemix(audioData, settings, isVideoTrack(track));

        setStatus({ phase: "saving" });
        const name = remixFileName(track.title, track.artist, settings, format);
        const fallbackDir = dirInfo?.dir ?? "";
        const result =
          blob.size <= REMIX_SINGLE_SHOT_MAX_BYTES
            ? await saveSingleBlob(name, blob, format, fallbackDir, t)
            : await saveChunkedBlob(name, blob, format, fallbackDir, t);
        setStatus({ phase: "done", name: result.name, dir: result.dir });
      } catch (err) {
        const message = remixErrorMessage(err, t);
        setStatus({ phase: "error", message: message.slice(0, 280) });
      } finally {
        runningRef.current = false;
      }
    },
    [dirInfo, t],
  );

  const resetStatus = useCallback(() => {
    if (runningRef.current) return;
    setStatus({ phase: "idle" });
  }, []);

  return { dirInfo, status, changeDir, exportRemix, resetStatus };
}
