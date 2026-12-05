"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

import { UPDATER_ENABLED } from "../lib/build-flavor";
import {
  getServerUpdateSnapshot,
  getUpdateSnapshot,
  startUpdateCenter,
  subscribeUpdate,
} from "../lib/update-store";
import { CloseIcon } from "./icons";
import { useI18n } from "./locale-provider";

/**
 * A short-lived update nudge on the home screen. The checked update stays in
 * Settings; this only points at it. Clicking the message opens that section.
 */
export function UpdateNotice({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const { t } = useI18n();
  const snapshot = useSyncExternalStore(
    subscribeUpdate,
    getUpdateSnapshot,
    getServerUpdateSnapshot,
  );
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!UPDATER_ENABLED) return;
    startUpdateCenter();
  }, []);

  const available = snapshot.status?.available === true && snapshot.status.version !== null;

  useEffect(() => {
    if (!available) return;
    const timer = window.setTimeout(() => setDismissed(true), 12_000);
    return () => window.clearTimeout(timer);
  }, [available, snapshot.status?.version]);

  if (!UPDATER_ENABLED || dismissed || snapshot.host !== true || !available) return null;

  const version = snapshot.status?.version ?? "";
  const open = () => {
    if (onOpenSettings === undefined) return;
    setDismissed(true);
    onOpenSettings();
  };

  return (
    <div className="pointer-events-none fixed right-3 top-3 z-[80] w-[min(92vw,23rem)] sm:right-5 sm:top-5">
      <div
        role="status"
        className="pointer-events-auto rounded-2xl border border-[#3A3A3A] bg-[#1B1B1B] p-3 shadow-[0_16px_40px_rgba(0,0,0,0.55)]"
      >
        <div className="flex items-start gap-2">
          <button
            type="button"
            onClick={open}
            className="flex min-w-0 flex-1 items-start gap-3 rounded-xl p-1 text-left hover:bg-[#242424] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            <span aria-hidden className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full bg-[#1DB954]" />
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-white">{t.updates.noticeTitle}</span>
              <span className="mt-0.5 block text-xs leading-5 text-[#C8C8C8]">
                {t.updates.noticeBody({ version })}
              </span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => setDismissed(true)}
            aria-label={t.updates.noticeDismiss}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] hover:bg-[#333333] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
        {onOpenSettings !== undefined && (
          <button
            type="button"
            onClick={open}
            className="mt-2 min-h-[36px] w-full rounded-full bg-[#282828] px-3 text-xs font-bold text-[#1DB954] hover:bg-[#333333] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            {t.updates.noticeOpen}
          </button>
        )}
      </div>
    </div>
  );
}
