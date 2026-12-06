"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RemixSettings } from "../lib/audio-effects";
import type { Track } from "../lib/types";
import { buildRemixFileName, RemixRenderError, renderRemix } from "../lib/remix-export";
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
    async (track: Track, settings: RemixSettings): Promise<void> => {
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
        const name = buildRemixFileName(track.title, track.artist, settings);
        const saved = await fetch(`/api/remix/save?name=${encodeURIComponent(name)}`, {
          method: "POST",
          headers: { "Content-Type": "audio/wav" },
          body: blob,
        });
        if (!saved.ok) throw new LocalizedRemixError(await readError(saved, t));
        const data: unknown = await saved.json();
        const record = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
        const savedName = typeof record.name === "string" ? record.name : name;
        const savedDir = typeof record.dir === "string" ? record.dir : (dirInfo?.dir ?? "");
        setStatus({ phase: "done", name: savedName, dir: savedDir });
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
