"use client";

import { useState } from "react";

import { loadListeningHistory } from "../lib/listening-history";
import { stageTransferSnapshot, type TransferStageSnapshot } from "../lib/transfer-stage";
import { useI18n } from "./locale-provider";

/** Exports this Android phone's complete library as the iOS PWA tar archive. */
export function IPhoneTransferShare({ snapshot }: { snapshot: TransferStageSnapshot }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [shared, setShared] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const share = async () => {
    if (busy) return;
    setBusy(true);
    setShared(false);
    setError(null);
    try {
      await stageTransferSnapshot(snapshot, loadListeningHistory());
      const response = await fetch("/api/transfer-export", { method: "POST" });
      const data = (await response.json()) as { shared?: boolean; error?: string };
      if (!response.ok || !data.shared) throw new Error(data.error || t.settings.iphoneTransferFailed);
      setShared(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t.settings.iphoneTransferFailed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="iphone-transfer-title" className="mt-8 max-w-2xl">
      <h2 id="iphone-transfer-title" className="text-xl font-bold sm:text-2xl">
        {t.settings.iphoneTransferTitle}
      </h2>
      <p className="mt-2 text-[15px] text-[#B3B3B3]">{t.settings.iphoneTransferDescription}</p>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => void share()}
          className="min-h-[44px] rounded-full bg-[#1DB954] px-5 text-sm font-bold text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:scale-100"
        >
          {busy ? t.settings.iphoneTransferSharing : t.settings.iphoneTransferButton}
        </button>
        {shared && !error && (
          <p role="status" className="text-sm font-medium text-[#1DB954]">
            {t.settings.iphoneTransferShared}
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
