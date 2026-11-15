"use client";

import { CloseIcon } from "./icons";
import { useI18n } from "./locale-provider";
import type { LibrarySaveError, LibrarySaveNotice } from "../hooks/use-library";

/** Every code the notice can render, error and informational alike. */
type NoticeCode = Exclude<LibrarySaveError, null> | Exclude<LibrarySaveNotice, null>;

/**
 * Library save notice.
 *
 * The local copy always writes, but the server record can refuse a save
 * (unreadable file, oversized body). Without this the change would stay local
 * only and vanish on the next reload, so the user has to see it.
 *
 * A save that landed but dropped an oversized cover is not a failure - the
 * record is safe on the server - so it shows as quiet information instead of
 * an error. `message` stays the error channel; `notice` carries the info.
 */
export function LibrarySaveNotice({
  message,
  notice,
  onDismiss,
  onDismissNotice,
}: {
  message?: LibrarySaveError | LibrarySaveNotice;
  notice?: LibrarySaveNotice;
  onDismiss: () => void;
  onDismissNotice?: () => void;
}) {
  const { t } = useI18n();
  // An error outranks the quieter cover notice when both are pending.
  const code: NoticeCode | null = message ?? notice ?? null;
  if (!code) return null;
  const isError = code === "unreadable" || code === "tooLarge";
  const text = isError
    ? code === "unreadable"
      ? t.library.saveErrorUnreadable
      : t.library.saveErrorTooLarge
    : t.library.saveErrorCoverDropped;

  if (isError) {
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

  return (
    <div
      role="status"
      className="mb-4 flex items-center gap-3 rounded-lg border border-[#3E3E3E] bg-[#282828] px-4 py-3 text-[#B3B3B3] shadow-lg"
    >
      <p className="min-w-0 flex-1 text-sm font-medium leading-5">{text}</p>
      <button
        type="button"
        onClick={onDismissNotice ?? onDismiss}
        aria-label={t.externalSearch.dismissError}
        title={t.externalSearch.dismissError}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#3E3E3E] hover:text-white focus-visible:outline-2 focus-visible:outline-[#B3B3B3]"
      >
        <CloseIcon className="h-5 w-5" />
      </button>
    </div>
  );
}
