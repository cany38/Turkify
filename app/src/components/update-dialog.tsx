"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { formatUpdateDate } from "../lib/update";
import { installUpdate } from "../lib/update-install";
import {
  getServerUpdateSnapshot,
  getUpdateSnapshot,
  subscribeUpdate,
} from "../lib/update-store";
import { localeTag } from "../lib/i18n";
import { useI18n } from "./locale-provider";
import { CloseIcon } from "./icons";

export function UpdateDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, locale } = useI18n();
  const snapshot = useSyncExternalStore(
    subscribeUpdate,
    getUpdateSnapshot,
    getServerUpdateSnapshot,
  );

  const status = snapshot.status;
  const visible =
    open &&
    typeof document !== "undefined" &&
    status?.available === true &&
    status.supported === true;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!visible) return;
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement ? active : null;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && document.contains(opener)) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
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
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [visible, onClose]);

  if (!visible) return null;

  const install = snapshot.install;
  const notes = status.notesI18n?.[locale] ?? status.notes;
  const percent = install.progress?.percent ?? null;
  const progressText =
    install.progress?.phase === "download" && percent !== null
      ? t.updates.downloadProgress({ percent })
      : t.updates.installing;
  const date = formatUpdateDate(status.date, localeTag(locale));

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-end justify-center bg-black/70 p-4 sm:items-center"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-dialog-title"
        tabIndex={-1}
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-[#343434] bg-[#181818] p-5 shadow-2xl focus:outline-none sm:p-6"
      >
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold uppercase tracking-wide text-[#1DB954]">
              {t.updates.title}
            </p>
            <h2 id="update-dialog-title" className="mt-1 text-xl font-bold text-white">
              {t.updates.availableTitle({ version: status.version ?? "" })}
            </h2>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label={t.updates.close}
            title={t.updates.close}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] hover:bg-[#2A2A2A] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-4 text-sm text-[#B3B3B3]">
          {t.updates.currentVersion}: <span className="font-semibold text-white">{status.current}</span>
        </p>

        {notes !== null && (
          <>
            <h3 className="mt-5 text-xs font-semibold uppercase tracking-wide text-[#8A8A8A]">
              {t.updates.notesLabel}
            </h3>
            <p className="mt-2 whitespace-pre-line text-sm leading-6 text-[#E6E6E6]">
              {notes}
            </p>
          </>
        )}

        {date !== null && (
          <p className="mt-3 text-xs text-[#8A8A8A]">
            {t.updates.dateLabel}: {date}
          </p>
        )}

        <div className="mt-5">
          {install.done ? (
            <p role="status" className="text-sm font-medium text-[#1DB954]">
              {t.updates.installDone}
            </p>
          ) : install.active ? (
            <>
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
            </>
          ) : (
            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => void installUpdate()}
                className="min-h-[42px] rounded-full bg-[#1DB954] px-5 text-sm font-bold text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
              >
                {t.updates.install}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[42px] rounded-full px-4 text-sm font-medium text-[#B3B3B3] hover:bg-[#2A2A2A] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
              >
                {t.updates.close}
              </button>
            </div>
          )}
        </div>

        {install.error !== null && (
          <p role="alert" className="mt-4 rounded-lg bg-[#3A171B] px-4 py-3 text-sm text-[#FFB4BC]">
            <span className="font-semibold">{t.updates.installFailed}</span> {install.error}
          </p>
        )}
      </div>
    </div>,
    document.body,
  );
}
