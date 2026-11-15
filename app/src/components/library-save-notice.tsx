"use client";

import { CloseIcon } from "./icons";
import { useI18n } from "./locale-provider";
import type { LibrarySaveError } from "../hooks/use-library";

/**
 * Library save warning.
 *
 * The local copy always writes, but the server record can refuse a save
 * (unreadable file, oversized body). Without this the change would stay local
 * only and vanish on the next reload, so the user has to see it.
 */
export function LibrarySaveNotice({
  message,
  onDismiss,
}: {
  message: LibrarySaveError;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  if (!message) return null;
  const text =
    message === "unreadable"
      ? t.library.saveErrorUnreadable
      : message === "tooLarge"
        ? t.library.saveErrorTooLarge
        : t.library.saveErrorCoverDropped;
  return (
    <div
      role="alert"
      className="mb-4 flex items-center gap-3 rounded-lg border border-[#FF4D5E] bg-[#45121A] px-4 py-3 text-[#FFD9DD] shadow-lg"
    >
      <p className="min-w-0 flex-1 text-sm font-semibold leading-5">{text}</p>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t.externalSearch.dismissError}
        title={t.externalSearch.dismissError}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#FF4D5E] transition-colors hover:bg-[#6A1D29] focus-visible:outline-2 focus-visible:outline-[#FF4D5E]"
      >
        <CloseIcon className="h-5 w-5" />
      </button>
    </div>
  );
}
