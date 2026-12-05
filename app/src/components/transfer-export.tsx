"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "./locale-provider";
import { readStoredAudioFormat } from "../lib/audio-format";
import { readStoredEq, readStoredRemix, TRACK_REMIX_STORAGE_KEY } from "../lib/audio-effects";
import { loadListeningHistory } from "../lib/listening-history";
import { loadYoutubeKey } from "../lib/youtube-key";
import { readWrappedTransferFields } from "../lib/wrapped-transfer";

interface TransferSummary {
  tracks: number;
  covers: number;
  bytes: number;
  skippedLarge: number;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

function readTrackRemixMap(): unknown {
  try {
    return JSON.parse(window.localStorage.getItem(TRACK_REMIX_STORAGE_KEY) ?? "{}");
  } catch {
    return {};
  }
}

/** Everything the phone should adopt that the server never sees; it validates each field again. */
function collectBrowserSettings() {
  return {
    youtube: loadYoutubeKey(),
    audioFormat: readStoredAudioFormat(),
    eq: readStoredEq(),
    remix: readStoredRemix(),
    trackRemix: readTrackRemixMap(),
    history: loadListeningHistory(),
    ...readWrappedTransferFields(window.localStorage),
  };
}

/**
 * Settings → Devices → "Send to iPhone". The iPhone app is a Safari PWA and
 * cannot reach this computer over plain http, so the library travels as one
 * file instead: songs, covers, likes, playlists, API keys, EQ and history.
 */
export function TransferExport() {
  const { t } = useI18n();
  const [summary, setSummary] = useState<TransferSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const liveRef = useRef(true);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/transfer-export", { cache: "no-store" });
      const data = (await response.json()) as { summary?: TransferSummary; error?: string };
      if (!liveRef.current) return;
      if (!response.ok || !data.summary) {
        setError(data.error ?? t.settings.transferExportUnavailable);
        return;
      }
      setSummary(data.summary);
      setError(null);
    } catch {
      if (liveRef.current) setError(t.settings.transferExportUnavailable);
    }
  }, [t]);

  useEffect(() => {
    liveRef.current = true;
    const timer = setTimeout(() => void load(), 0);
    return () => {
      liveRef.current = false;
      clearTimeout(timer);
    };
  }, [load]);

  const download = useCallback(() => {
    // A form post, not fetch: the browser streams the archive to disk instead
    // of holding the whole library in page memory first.
    const form = document.createElement("form");
    form.method = "POST";
    form.action = "/api/transfer-export";
    form.hidden = true;
    const field = document.createElement("input");
    field.type = "hidden";
    field.name = "settings";
    field.value = JSON.stringify(collectBrowserSettings());
    form.append(field);
    document.body.append(form);
    form.submit();
    form.remove();
    setStarted(true);
  }, []);

  return (
    <div aria-labelledby="transfer-export-title" role="group" className="mt-6 max-w-2xl rounded-lg bg-[#181818] p-4">
      <h3 id="transfer-export-title" className="text-base font-bold text-white">
        {t.settings.transferExportTitle}
      </h3>
      <p className="mt-1 text-sm text-[#B3B3B3]">{t.settings.transferExportDescription}</p>
      {summary && (
        <p className="mt-3 text-sm text-white">
          {summary.tracks === 0
            ? t.settings.transferExportEmpty
            : t.settings.transferExportSummary({
                tracks: summary.tracks,
                covers: summary.covers,
                size: formatBytes(summary.bytes),
              })}
          {summary.skippedLarge > 0 ? ` ${t.settings.transferExportSkipped({ count: summary.skippedLarge })}` : ""}
        </p>
      )}
      <button
        type="button"
        disabled={summary === null}
        onClick={download}
        className="mt-3 min-h-[40px] rounded-full bg-[#1DB954] px-4 text-sm font-bold text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:scale-100"
      >
        {t.settings.transferExportButton}
      </button>
      {started && (
        <p role="status" className="mt-2 text-sm text-[#1DB954]">
          {t.settings.transferExportStarted}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-[#FFB4BC]">
          {error}
        </p>
      )}
      <p className="mt-3 text-xs text-[#B3B3B3]">{t.settings.transferExportSteps}</p>
      <p className="mt-1 text-xs text-[#B3B3B3]">{t.settings.transferExportKeysWarning}</p>
    </div>
  );
}
