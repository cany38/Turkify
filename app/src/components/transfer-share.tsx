"use client";

import { useState } from "react";

import { loadListeningHistory } from "../lib/listening-history";
import {
  stageTransferSnapshot,
  type TransferStageSnapshot,
} from "../lib/transfer-stage";
import { useI18n } from "./locale-provider";

export type ShareSnapshot = TransferStageSnapshot;

/**
 * Opens this computer's keys + audio settings for the next device transfer.
 *
 * Keys live only in this browser, so the server cannot serve what it was
 * never given. This button stages a validated copy in server memory for 30
 * minutes (PUT, host-only); a paired phone pulls it during transfer and only
 * fills its own blanks. Nothing staged touches the disk.
 */
export function TransferShare({ snapshot }: { snapshot: ShareSnapshot }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [shared, setShared] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const share = async () => {
    if (busy) return;
    const history = loadListeningHistory();
    setBusy(true);
    setError(null);
    try {
      await stageTransferSnapshot(snapshot, history);
      setShared(true);
    } catch (err) {
      setShared(false);
      setError(err instanceof Error ? err.message : t.settings.shareFailed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="share-title" className="mt-8 max-w-2xl">
      <h2 id="share-title" className="text-xl font-bold sm:text-2xl">
        {t.settings.shareTitle}
      </h2>
      <p className="mt-2 text-[15px] text-[#B3B3B3]">{t.settings.shareDescription}</p>
      <p className="mt-1 text-sm text-[#8A8A8A]">{t.settings.shareIncludesHistory}</p>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => void share()}
          className="min-h-[44px] rounded-full bg-[#1DB954] px-5 text-sm font-bold text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:scale-100"
        >
          {busy ? t.settings.sharing : t.settings.shareButton}
        </button>
        {shared && !error && (
          <p role="status" className="text-sm font-medium text-[#1DB954]">
            {t.settings.shared}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-[#FFB4BC]">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
