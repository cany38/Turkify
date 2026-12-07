"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";

import { formatUpdateDate } from "../lib/update";
import {
  checkForUpdates,
  getServerUpdateSnapshot,
  getUpdateSnapshot,
  openUpdateRelease,
  startUpdateCenter,
  subscribeUpdate,
} from "../lib/update-store";
import { localeTag } from "../lib/i18n";
import { useI18n } from "./locale-provider";

/**
 * Settings card for the iOS updater.
 *
 * The check is real (native `ios.json` read against CFBundleVersion). The
 * install is deliberately not: iOS has no in-app IPA install path, so the
 * card explains that and opens the official release page for the user.
 */
interface Props {
  /** Increments when the top-right notice sends the user here. */
  focusToken?: number;
}

export function UpdateSettings({ focusToken = 0 }: Props) {
  const { locale, t } = useI18n();
  const snapshot = useSyncExternalStore(
    subscribeUpdate,
    getUpdateSnapshot,
    getServerUpdateSnapshot,
  );
  const sectionRef = useRef<HTMLElement | null>(null);
  const handledFocusRef = useRef(0);

  useEffect(() => {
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
  }, [focusToken]);

  if (snapshot.host !== true || snapshot.routePresent === false) return null;

  const { status, error } = snapshot;
  const available = status?.available === true && status.version !== null;
  const current = status?.current ?? "—";
  const date = formatUpdateDate(status?.date ?? null, localeTag(locale));
  const notes = status?.notesI18n?.[locale] ?? status?.notes ?? null;

  return (
    <section ref={sectionRef} aria-labelledby="update-settings-title" className="mt-8">
      <h2 id="update-settings-title" className="text-xl font-bold sm:text-2xl">
        {t.updates.title}
      </h2>
      <p className="mt-1 text-sm leading-6 text-[#B3B3B3]">{t.updates.description}</p>

      <div className="mt-4 rounded-lg bg-[#181818] px-4 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-sm text-[#B3B3B3]">
            {t.updates.currentVersion}:{" "}
            <span className="font-semibold text-white">{current}</span>
          </p>
          <button
            type="button"
            disabled={snapshot.checking || snapshot.opening}
            onClick={() => void checkForUpdates()}
            className="min-h-[40px] rounded-full bg-[#282828] px-4 text-sm font-medium text-white hover:bg-[#3A3A3A] focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {snapshot.checking ? t.updates.checking : t.updates.check}
          </button>
        </div>

        {error !== null && (
          <p
            role="alert"
            className="mt-3 rounded-lg bg-[#3A171B] px-4 py-3 text-sm text-[#FFB4BC]"
          >
            <span className="font-semibold">{t.updates.checkFailed}</span> {error}
          </p>
        )}

        {status !== null && available && (
          <div className="mt-3 border-t border-[#3E3E3E] pt-3">
            <p className="text-sm font-bold text-[#1DB954]">
              {t.updates.availableTitle({ version: status.version ?? "" })}
            </p>
            {notes !== null && (
              <>
                <h3 className="mt-3 text-xs font-semibold uppercase tracking-wide text-[#8A8A8A]">
                  {t.updates.notesLabel}
                </h3>
                <p className="mt-1 whitespace-pre-line text-sm leading-6 text-[#E6E6E6]">
                  {notes}
                </p>
              </>
            )}
            {date !== null && (
              <p className="mt-2 text-xs text-[#8A8A8A]">
                {t.updates.dateLabel}: {date}
              </p>
            )}
            <p className="mt-3 text-sm leading-6 text-[#B3B3B3]">
              {t.updates.manualInstall}
            </p>
            <button
              type="button"
              disabled={snapshot.opening}
              onClick={() => void openUpdateRelease()}
              className="mt-3 inline-flex min-h-[40px] items-center rounded-full bg-[#1DB954] px-5 text-sm font-bold text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {snapshot.opening ? t.updates.opening : t.updates.openReleases}
            </button>
          </div>
        )}

        {status !== null && !available && snapshot.checked && error === null && (
          <p className="mt-3 text-sm text-[#B3B3B3]">{t.updates.upToDate}</p>
        )}
      </div>
    </section>
  );
}