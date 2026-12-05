"use client";

import { useState } from "react";

import { nextDeleteStage, type DataDeleteStage } from "../lib/data-delete";
import { revokeAccess } from "../lib/access-gate";

export function DataDeleteSettings() {
  const [deleteStage, setDeleteStage] = useState<DataDeleteStage>("closed");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const confirmDelete = async () => {
    if (deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const response = await fetch("/api/data/delete", {
        method: "POST",
        headers: { Origin: window.location.origin, Referer: window.location.href },
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(text || `HTTP ${response.status}`);
      }
      setDeleteStage("done");
      revokeAccess(window.localStorage);
      window.location.reload();
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
      setDeleteBusy(false);
    }
  };

  return (
    <section aria-labelledby="data-delete-settings" className="mt-8 border-t-2 border-[#7A1F1F] pt-6">
      <h2 id="data-delete-settings" className="text-xl font-bold text-[#FFB4BC]">
        Tehlikeli bölge
      </h2>
      <p className="mt-2 text-sm leading-6 text-[#B3B3B3]">
        Bu işlem dinleme geçmişi, API anahtarları, arama geçmişi, şarkılar, videolar, listeler,
        beğeniler, kayıtlar ve ayarları siler. Şarkı ve videolar Geri Dönüşüm Kutusu&apos;na gider;
        ayarlar, listeler, eşleşmeler, anahtarlar ve pencere profili kalıcı silinir. Program ve
        kurulum klasörü korunur.
      </p>
      <button
        type="button"
        onClick={() => setDeleteStage(nextDeleteStage(deleteStage, "open"))}
        className="mt-4 min-h-[44px] rounded-full bg-[#7A1F1F] px-5 text-sm font-bold text-white hover:bg-[#992626] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D62F2F]"
      >
        Verileri sil
      </button>

      {deleteStage !== "closed" && deleteStage !== "done" ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <button
            type="button"
            aria-label="İptal"
            onClick={() => setDeleteStage(nextDeleteStage(deleteStage, "cancel"))}
            className="absolute inset-0 cursor-default bg-black/75"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="data-delete-title"
            className={`relative z-10 w-[min(32rem,100%)] rounded-xl p-6 shadow-2xl ${
              deleteStage === "orange" ? "bg-[#5A3A12]" : "bg-[#4A1515]"
            }`}
          >
            <h3 id="data-delete-title" className="text-xl font-bold text-white">
              {deleteStage === "orange" ? "Verileri sil" : "Verinizin silinmesini onaylıyor musunuz?"}
            </h3>
            <p className="mt-2 text-[15px] leading-6 text-[#F3E4D4]">
              {deleteStage === "orange"
                ? "Devam ederseniz tüm veriniz silinecek: dinleme geçmişi, API anahtarları, arama geçmişi, şarkılar, videolar, listeler, beğeniler, kayıtlar ve ayarlar."
                : "Şarkı ve videolar Geri Dönüşüm Kutusu'na gider; ayarlar, listeler, eşleşmeler, anahtarlar ve pencere profili kalıcı silinir. Program ve kurulum klasörü korunur."}
            </p>
            {deleteError ? (
              <p role="alert" className="mt-3 rounded-lg bg-[#3A171B] px-4 py-3 text-sm text-[#FFB4BC]">
                {deleteError}
              </p>
            ) : null}
            <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:justify-end">
              <button
                type="button"
                disabled={deleteBusy}
                onClick={() => setDeleteStage(nextDeleteStage(deleteStage, "cancel"))}
                className="min-h-[44px] rounded-full px-5 text-sm font-bold text-[#F3E4D4] hover:bg-black/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
              >
                İptal
              </button>
              {deleteStage === "orange" ? (
                <button
                  type="button"
                  onClick={() => setDeleteStage(nextDeleteStage(deleteStage, "continue"))}
                  className="min-h-[44px] rounded-full bg-[#F5C518] px-5 text-sm font-bold text-black hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                >
                  Devam et
                </button>
              ) : (
                <button
                  type="button"
                  disabled={deleteBusy}
                  onClick={() => void confirmDelete()}
                  className="min-h-[44px] rounded-full bg-[#D62F2F] px-5 text-sm font-bold text-white hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {deleteBusy ? "Siliniyor…" : "Onayla"}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
