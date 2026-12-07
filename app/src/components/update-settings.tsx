"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { UPDATER_ENABLED } from "../lib/build-flavor";
import { RELEASES_URL } from "../lib/update";
import {
  checkForUpdates,
  getServerUpdateSnapshot,
  getUpdateSnapshot,
  startUpdateCenter,
  subscribeUpdate,
} from "../lib/update-store";
import { useI18n } from "./locale-provider";
import { CheckIcon } from "./icons";
import { UpdateDialog } from "./update-dialog";

interface Props {
  /** Increments when the top-right notice sends the user here. */
  focusToken?: number;
}

export function UpdateSettings({ focusToken = 0 }: Props) {
  const { t } = useI18n();
  const snapshot = useSyncExternalStore(
    subscribeUpdate,
    getUpdateSnapshot,
    getServerUpdateSnapshot,
  );
  const sectionRef = useRef<HTMLElement | null>(null);
  const handledFocusRef = useRef(0);
  const [dialogOpen, setDialogOpen] = useState(false);

  useEffect(() => {
    if (!UPDATER_ENABLED) return;
    startUpdateCenter();
    const current = getUpdateSnapshot();
    if (current.host === true && !current.checked && !current.checking) {
      void checkForUpdates();
    }
  }, []);

  useEffect(() => {
    if (focusToken === 0 || handledFocusRef.current === focusToken) return;
    handledFocusRef.current = focusToken;
    const reduceMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    sectionRef.current?.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "center",
    });
    if (snapshot.status?.available === true && snapshot.status.supported === true) {
      window.setTimeout(() => setDialogOpen(true), 0);
    }
  }, [focusToken, snapshot.status]);

  if (!UPDATER_ENABLED || snapshot.host !== true || snapshot.routePresent === false) {
    return null;
  }

  const status = snapshot.status;
  const supported = status?.supported === true;
  const available = supported && status?.available === true && status.version !== null;
  const upToDate = status !== null && supported && !available && snapshot.checked && snapshot.error === null;
  const current = status?.current ?? "?";
  const headline = available
    ? t.updates.availableTitle({ version: status?.version ?? "" })
    : upToDate
      ? t.updates.upToDate
      : snapshot.checking
        ? t.updates.checking
        : t.updates.description;

  return (
    <>
      <section
        ref={sectionRef}
        id="update-settings"
        aria-labelledby="update-settings-title"
        className="mt-8 rounded-xl border border-[#2E2E2E] bg-[#181818] p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="update-settings-title" className="text-xl font-bold sm:text-2xl">
              {t.updates.title}
            </h2>
            {upToDate ? (
              <p className="mt-2 inline-flex items-center gap-2 rounded-full bg-[#1E5E3A] px-3 py-1.5 text-sm font-semibold text-white">
                <CheckIcon className="h-4 w-4" />
                {t.updates.upToDate}
              </p>
            ) : (
              <p className={`mt-1 text-sm leading-6 ${available ? "text-[#D8F8B7]" : "text-[#B3B3B3]"}`}>
                {headline}
              </p>
            )}
          </div>
          <span className="shrink-0 rounded-full bg-[#252525] px-3 py-1.5 text-xs text-[#B3B3B3]">
            {t.updates.currentVersion}: <span className="font-semibold text-white">{current}</span>
          </span>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={snapshot.checking || snapshot.install.active}
            onClick={() => void checkForUpdates()}
            className="min-h-[40px] rounded-full bg-[#282828] px-4 text-sm font-medium text-white hover:bg-[#3A3A3A] focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {snapshot.checking ? t.updates.checking : t.updates.check}
          </button>
          {available && (
            <button
              type="button"
              onClick={() => setDialogOpen(true)}
              className="min-h-[40px] rounded-full bg-[#1DB954] px-5 text-sm font-bold text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
            >
              {t.updates.install}
            </button>
          )}
        </div>

        {snapshot.error !== null && (
          <p role="alert" className="mt-3 rounded-lg bg-[#3A171B] px-4 py-3 text-sm text-[#FFB4BC]">
            <span className="font-semibold">{t.updates.checkFailed}</span> {snapshot.error}
          </p>
        )}

        {status !== null && !supported && (
          <div className="mt-4 border-t border-[#3E3E3E] pt-4">
            <p className="text-sm font-semibold text-white">{t.updates.unsupportedTitle}</p>
            <p className="mt-1 text-sm leading-6 text-[#B3B3B3]">
              {t.updates.unsupportedDescription}
            </p>
            <a
              href={RELEASES_URL}
              target="_blank"
              rel="noreferrer noopener"
              className="mt-3 inline-flex min-h-[40px] items-center rounded-full bg-[#282828] px-4 text-sm font-medium text-white hover:bg-[#3A3A3A] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
            >
              {t.updates.openReleases}
            </a>
          </div>
        )}
      </section>

      <UpdateDialog open={dialogOpen} onClose={() => setDialogOpen(false)} />
    </>
  );
}
