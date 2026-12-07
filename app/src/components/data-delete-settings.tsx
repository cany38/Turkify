"use client";

import { useEffect, useRef, useState } from "react";

import {
  clearLocalProfileData,
  nextDeleteStage,
  publishDataDeleteFailed,
  publishDataDeleted,
  type DataDeleteStage,
} from "../lib/data-delete";
import { revokeAccess } from "../lib/access-gate";
import { useI18n } from "./locale-provider";

export function DataDeleteSettings() {
  const { t } = useI18n();
  const [deleteStage, setDeleteStage] = useState<DataDeleteStage>("closed");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const dialogOpen = deleteStage === "orange" || deleteStage === "red";

  const closeDialog = () => {
    setDeleteStage("closed");
    setDeleteError(null);
  };

  const openDialog = () => {
    setDeleteError(null);
    setDeleteStage(nextDeleteStage(deleteStage, "open"));
  };

  useEffect(() => {
    if (dialogOpen) {
      if (!wasOpenRef.current) {
        const active = document.activeElement;
        openerRef.current = active instanceof HTMLElement ? active : null;
        wasOpenRef.current = true;
      }
      cancelRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const opener = openerRef.current;
    openerRef.current = null;
    if (opener && document.contains(opener)) {
      opener.focus({ preventScroll: true });
    }
  }, [deleteStage, dialogOpen]);

  useEffect(
    () => () => {
      const opener = openerRef.current;
      if (opener && document.contains(opener)) {
        opener.focus({ preventScroll: true });
      }
    },
    [],
  );

  useEffect(() => {
    if (!dialogOpen) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (deleteBusy) return;
        closeDialog();
        return;
      }
      if (event.key !== "Tab") return;
      const root = dialogRef.current;
      if (!root) return;
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => !el.hasAttribute("disabled"));
      if (focusables.length === 0) {
        event.preventDefault();
        root.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (active === first || active === root || !root.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || active === root || !root.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [deleteBusy, dialogOpen]);

  useEffect(() => {
    if (deleteBusy) dialogRef.current?.focus({ preventScroll: true });
  }, [deleteBusy]);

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
      try {
        revokeAccess(window.localStorage);
      } catch {
        // The server-side deletion is already done. Reload still resets the
        // in-memory session even when storage is blocked.
      }
      const at = Date.now();
      try {
        clearLocalProfileData(window.localStorage, at);
      } catch {
        // The server-side deletion is already done; the reload still drops
        // the in-memory library.
      }
      publishDataDeleted(at);
      setDeleteStage("done");
      window.location.reload();
    } catch (error) {
      publishDataDeleteFailed(Date.now());
      setDeleteError(error instanceof Error ? error.message : String(error));
      setDeleteBusy(false);
    }
  };

  return (
    <section aria-labelledby="data-delete-settings" className="mt-8 border-t-2 border-[#7A1F1F] pt-6">
      <h2 id="data-delete-settings" className="text-xl font-bold text-[#FFB4BC]">
        {t.settings.dataDeleteTitle}
      </h2>
      <p className="mt-2 text-sm leading-6 text-[#B3B3B3]">
        {t.settings.dataDeleteDescription}
      </p>
      <button
        type="button"
        onClick={openDialog}
        className="mt-4 min-h-[44px] rounded-full bg-[#7A1F1F] px-5 text-sm font-bold text-white hover:bg-[#992626] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D62F2F]"
      >
        {t.settings.dataDeleteOpen}
      </button>

      {dialogOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            aria-hidden="true"
            onClick={() => {
              if (!deleteBusy) closeDialog();
            }}
            className="absolute inset-0 cursor-default bg-black/75"
          />
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="data-delete-title"
            aria-describedby="data-delete-message"
            tabIndex={-1}
            className={`relative z-10 w-[min(32rem,100%)] rounded-xl p-6 shadow-2xl focus:outline-none ${
              deleteStage === "orange" ? "bg-[#5A3A12]" : "bg-[#4A1515]"
            }`}
          >
            <h3 id="data-delete-title" className="text-xl font-bold text-white">
              {deleteStage === "orange"
                ? t.settings.dataDeleteDialogTitle
                : t.settings.dataDeleteConfirmTitle}
            </h3>
            <p id="data-delete-message" className="mt-2 text-[15px] leading-6 text-[#F3E4D4]">
              {deleteStage === "orange"
                ? t.settings.dataDeleteOrangeMessage
                : t.settings.dataDeleteRedMessage}
            </p>
            {deleteError ? (
              <p role="alert" className="mt-3 rounded-lg bg-[#3A171B] px-4 py-3 text-sm text-[#FFB4BC]">
                {t.settings.dataDeleteFailed({ error: deleteError })}
              </p>
            ) : null}
            <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:justify-end">
              <button
                ref={cancelRef}
                type="button"
                disabled={deleteBusy}
                onClick={closeDialog}
                className="min-h-[44px] rounded-full px-5 text-sm font-bold text-[#F3E4D4] hover:bg-black/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-60"
              >
                {t.settings.dataDeleteCancel}
              </button>
              {deleteStage === "orange" ? (
                <button
                  type="button"
                  onClick={() => setDeleteStage(nextDeleteStage(deleteStage, "continue"))}
                  className="min-h-[44px] rounded-full bg-[#F5C518] px-5 text-sm font-bold text-black hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                >
                  {t.settings.dataDeleteContinue}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={deleteBusy}
                  onClick={() => void confirmDelete()}
                  className="min-h-[44px] rounded-full bg-[#D62F2F] px-5 text-sm font-bold text-white hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {deleteBusy ? t.settings.dataDeleteDeleting : t.settings.dataDeleteConfirm}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}