"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { UPDATER_ENABLED } from "../lib/build-flavor";
import {
  getServerUpdateSnapshot,
  getUpdateSnapshot,
  startUpdateCenter,
  subscribeUpdate,
} from "../lib/update-store";
import { CloseIcon } from "./icons";
import { useI18n } from "./locale-provider";

const DISMISSED_UPDATE_VERSION_KEY = "turkify:update-notice-dismissed:v1";

function readDismissedUpdateVersion(): string | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage.getItem(DISMISSED_UPDATE_VERSION_KEY);
  } catch {
    return null;
  }
}

function writeDismissedUpdateVersion(version: string): void {
  try {
    window.localStorage.setItem(DISMISSED_UPDATE_VERSION_KEY, version);
  } catch {
    // Storage may be blocked; the in-memory dismissal still applies.
  }
}

/**
 * The one automatic check and its small, dismissible notice.
 *
 * The check is scheduled for about 15 s after the window opens and never
 * blocks paint. It is not rendered at all in a browser, an old package or the
 * Windows Beta: `startUpdateCenter` decides that once from the desktop marker
 * and the build flag before any request exists.
 */
export function UpdateNotice({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const { t } = useI18n();
  const snapshot = useSyncExternalStore(
    subscribeUpdate,
    getUpdateSnapshot,
    getServerUpdateSnapshot,
  );
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(() =>
    readDismissedUpdateVersion(),
  );

  useEffect(() => {
    if (!UPDATER_ENABLED) return;
    startUpdateCenter();
  }, []);

  const dismiss = useCallback((version: string) => {
    setDismissedVersion(version);
    writeDismissedUpdateVersion(version);
  }, []);

  if (!UPDATER_ENABLED || snapshot.host !== true) return null;
  const status = snapshot.status;
  const version = status?.version ?? null;
  if (status?.available !== true || version === null) return null;
  if (dismissedVersion === version) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[11.5rem] z-40 flex justify-center px-4 md:bottom-32">
      <div
        role="status"
        className="pointer-events-auto flex max-w-[92vw] items-center gap-3 rounded-full bg-[#282828] py-2 pl-4 pr-2 text-xs text-[#E6E6E6] shadow-[0_8px_24px_rgba(0,0,0,0.55)] ring-1 ring-[#3E3E3E]"
      >
        <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-[#1DB954]" />
        <span className="min-w-0">
          <span className="font-semibold text-white">{t.updates.noticeTitle}: </span>
          {t.updates.noticeBody({ version })}
        </span>
        {onOpenSettings !== undefined && (
          <button
            type="button"
            onClick={() => {
              dismiss(version);
              onOpenSettings();
            }}
            className="min-h-[32px] shrink-0 rounded-full px-3 text-xs font-bold text-[#1DB954] hover:bg-[#3E3E3E] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
          >
            {t.updates.noticeOpen}
          </button>
        )}
        <button
          type="button"
          onClick={() => dismiss(version)}
          aria-label={t.updates.noticeDismiss}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#3E3E3E] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
        >
          <CloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}