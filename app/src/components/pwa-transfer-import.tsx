"use client";

import { useCallback, useRef, useState } from "react";

import { useI18n } from "./locale-provider";
import {
  TransferArchiveError,
  importTransferArchive,
  type TransferImportProgress,
  type TransferImportResult,
} from "../lib/pwa-transfer-import";

/**
 * Settings → Devices in the PWA: reads the file a computer made with
 * "Send to iPhone". The paired-device list is hidden here because Safari
 * cannot reach the computer's plain-http address from this HTTPS page.
 */
export function PwaTransferImport() {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<TransferImportProgress | null>(null);
  const [result, setResult] = useState<TransferImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const importFile = useCallback(
    async (file: File) => {
      setBusy(true);
      setError(null);
      setResult(null);
      setProgress({ done: 0, total: 0 });
      try {
        setResult(await importTransferArchive(file, { onProgress: setProgress }));
      } catch (err) {
        setError(
          err instanceof TransferArchiveError
            ? t.settings.pwaImportInvalid
            : t.settings.pwaImportFailed({ error: err instanceof Error ? err.message : String(err) }),
        );
      } finally {
        setBusy(false);
        setProgress(null);
        // The song list, the library and the settings adoption all listen for
        // this; songs saved before a stop show up too.
        window.dispatchEvent(new CustomEvent("turkify-library-updated"));
      }
    },
    [t],
  );

  return (
    <section aria-labelledby="pwa-devices-title" className="mt-8">
      <h2 id="pwa-devices-title" className="text-xl font-bold sm:text-2xl">
        {t.settings.devicesTitle}
      </h2>
      <div className="mt-4 max-w-2xl rounded-lg bg-[#181818] p-4">
        <h3 className="text-base font-bold text-white">{t.settings.pwaImportTitle}</h3>
        <p className="mt-1 text-sm text-[#B3B3B3]">{t.settings.pwaImportDescription}</p>
        <p className="mt-2 text-xs text-[#B3B3B3]">{t.settings.pwaImportSteps}</p>
        <input
          ref={inputRef}
          type="file"
          accept=".tar,application/x-tar"
          tabIndex={-1}
          aria-hidden="true"
          className="sr-only"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void importFile(file);
          }}
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => inputRef.current?.click()}
          className="mt-3 min-h-[44px] rounded-full bg-[#1DB954] px-5 text-sm font-bold text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:scale-100"
        >
          {busy && progress ? t.settings.pwaImportWorking(progress) : t.settings.pwaImportButton}
        </button>
        {busy && progress && progress.total > 0 && (
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.done}
            className="mt-3 h-1.5 overflow-hidden rounded-full bg-[#333333]"
          >
            <span
              className="block h-full bg-[#1DB954] transition-[width]"
              style={{ width: `${(progress.done / progress.total) * 100}%` }}
            />
          </div>
        )}
        {result && (
          <div role="status" className="mt-3 flex flex-col gap-1 text-sm text-[#1DB954]">
            <p>{t.settings.pwaImportDone({ added: result.added, updated: result.updated, covers: result.covers })}</p>
            <p>{t.settings.pwaImportLibrary({ likes: result.likes, playlists: result.playlists })}</p>
            {result.settings && <p>{t.settings.pwaImportSettings}</p>}
            {result.skipped > 0 && (
              <p className="text-[#B3B3B3]">{t.settings.pwaImportSkipped({ count: result.skipped })}</p>
            )}
            {result.libraryError && <p className="text-[#FFB4BC]">{t.settings.pwaImportLibraryFailed}</p>}
          </div>
        )}
        {error && (
          <p role="alert" className="mt-3 text-sm text-[#FFB4BC]">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
