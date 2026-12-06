"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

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
const AUTO_DISMISS_MS = 12_000;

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
 * A short-lived update nudge on the home screen. The checked update stays in
 * Settings; this only points at it. Clicking the message opens that section.
 * Dismissal is remembered per version so a remount cannot bring it back.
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
  const [autoReadyVersion, setAutoReadyVersion] = useState<string | null>(null);
  const noticeRef = useRef<HTMLDivElement | null>(null);

  const status = snapshot.status;
  const available = status?.available === true && status.version !== null;
  const version = status?.version ?? null;
  const dismissed = version !== null && dismissedVersion === version;
  const autoDismissReady = version !== null && autoReadyVersion === version;

  useEffect(() => {
    if (!UPDATER_ENABLED) return;
    startUpdateCenter();
  }, []);

  const dismiss = useCallback((nextVersion: string) => {
    setDismissedVersion(nextVersion);
    writeDismissedUpdateVersion(nextVersion);
  }, []);

  useEffect(() => {
    if (!UPDATER_ENABLED || !available || version === null || dismissed) {
      return;
    }
    const timer = window.setTimeout(() => {
      const root = noticeRef.current;
      if (root?.contains(document.activeElement)) {
        // Hiding a focused notice would drop focus to the body. Wait until
        // focus leaves, then dismiss on the blur handler below.
        setAutoReadyVersion(version);
        return;
      }
      dismiss(version);
    }, AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [available, dismissed, version, dismiss]);

  if (!UPDATER_ENABLED || snapshot.host !== true || !available || version === null) {
    return null;
  }
  if (dismissed) return null;

  const open = () => {
    if (onOpenSettings === undefined) return;
    dismiss(version);
    onOpenSettings();
  };

  return (
    <div className="pointer-events-none fixed right-3 top-3 z-[80] w-[min(92vw,23rem)] sm:right-5 sm:top-5">
      <div
        ref={noticeRef}
        role="status"
        onBlur={(event) => {
          if (!autoDismissReady || dismissed) return;
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          dismiss(version);
        }}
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
            onClick={() => dismiss(version)}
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