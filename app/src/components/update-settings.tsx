"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";

import { UPDATER_ENABLED } from "../lib/build-flavor";
import { formatUpdateDate, RELEASES_URL } from "../lib/update";
import { installUpdate } from "../lib/update-install";
import {
  checkForUpdates,
  getServerUpdateSnapshot,
  getUpdateSnapshot,
  startUpdateCenter,
  subscribeUpdate,
} from "../lib/update-store";
import { localeTag } from "../lib/i18n";
import { useI18n } from "./locale-provider";

/**
 * Settings card for the in-app updater.
 *
 * Every state comes from the local HTTP API: a current version, a real feed
 * error, a release note, or a platform that has no installable artifact
 * (macOS, Linux deb) and is sent to the Releases page instead. The card owns no
 * timer: the single startup check lives in the notice/root, and opening
 * Settings only fills in an answer that has not arrived yet.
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
  }, [focusToken]);

  // A browser (the iPhone PWA included) has no desktop marker; Beta is off.
  if (!UPDATER_ENABLED || snapshot.host !== true || snapshot.routePresent === false) {
    return null;
  }

  const { status, install, error } = snapshot;
  const available = status?.available === true && status.version !== null;
  const supported = status?.supported === true;
  const current = status?.current ?? "—";
  const date = formatUpdateDate(status?.date ?? null, localeTag(locale));
  const percent = install.progress?.percent ?? null;
  const progressText =
    install.progress?.phase === "download" && percent !== null
      ? t.updates.downloadProgress({ percent })
      : t.updates.installing;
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
            disabled={snapshot.checking || install.active}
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

        {status !== null && !supported && (
          <div className="mt-3 border-t border-[#3E3E3E] pt-3">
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

        {status !== null && supported && available && (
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

            <div className="mt-3 flex flex-wrap items-center gap-3">
              {install.browserOpened ? (
                <p role="status" className="text-sm font-medium text-[#1DB954]">
                  {t.updates.browserOpened}
                </p>
              ) : null}
              {install.done ? (
                <p role="status" className="text-sm font-medium text-[#1DB954]">
                  {t.updates.installDone}
                </p>
              ) : install.active ? (
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-[#E6E6E6]">{progressText}</p>
                  <div
                    role="progressbar"
                    aria-label={t.updates.progressLabel}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent ?? undefined}
                    className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#282828]"
                  >
                    <div
                      className={`h-full rounded-full bg-[#1DB954] transition-[width] ${
                        percent === null ? "w-1/3 animate-pulse" : ""
                      }`}
                      style={percent === null ? undefined : { width: `${percent}%` }}
                    />
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void installUpdate()}
                  className="min-h-[40px] rounded-full bg-[#1DB954] px-5 text-sm font-bold text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
                >
                  {t.updates.install}
                </button>
              )}
            </div>

            {install.permissionRequired ? (
              <p
                role="alert"
                className="mt-3 rounded-lg bg-[#3A171B] px-4 py-3 text-sm text-[#FFB4BC]"
              >
                {t.updates.permissionRequired}
              </p>
            ) : install.error !== null ? (
              <p
                role="alert"
                className="mt-3 rounded-lg bg-[#3A171B] px-4 py-3 text-sm text-[#FFB4BC]"
              >
                <span className="font-semibold">{t.updates.installFailed}</span>{" "}
                {install.error}
              </p>
            ) : null}
          </div>
        )}

        {status !== null && supported && !available && snapshot.checked && snapshot.error === null && (
          <p className="mt-3 text-sm text-[#B3B3B3]">{t.updates.upToDate}</p>
        )}
      </div>
    </section>
  );
}
