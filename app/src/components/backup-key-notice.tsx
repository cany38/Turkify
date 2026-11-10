"use client";

import { useSyncExternalStore } from "react";
import { CloseIcon } from "./icons";
import { useI18n } from "./locale-provider";
import { backupKeyUsed, dismissBackupKeyNotice, subscribeBackupKey } from "../lib/backup-key-signal";

/**
 * Bottom-of-screen notice for the backup key.
 *
 * The keyless road is the primary one, so a silent switch to the stored key
 * would otherwise be invisible. This says it plainly, above the player bar.
 */
export function BackupKeyNotice() {
  const { t } = useI18n();
  const used = useSyncExternalStore(subscribeBackupKey, backupKeyUsed, () => false);
  if (!used) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[8.5rem] z-40 flex justify-center px-4 md:bottom-24">
      <div
        role="status"
        className="pointer-events-auto flex max-w-[92vw] items-center gap-3 rounded-full bg-[#282828] py-2 pl-4 pr-2 text-xs text-[#E6E6E6] shadow-[0_8px_24px_rgba(0,0,0,0.55)] ring-1 ring-[#3E3E3E]"
      >
        <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-[#F5A623]" />
        <span className="min-w-0">{t.externalSearch.backupKeyNotice}</span>
        <button
          type="button"
          onClick={dismissBackupKeyNotice}
          aria-label={t.externalSearch.dismissError}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#3E3E3E] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
        >
          <CloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}