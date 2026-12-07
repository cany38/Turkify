"use client";

import { useEffect, useRef } from "react";
import { useNavLayer } from "../lib/nav-history";

interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  /** Danger red by default; primary green for safe-to-proceed confirmations. */
  tone?: "danger" | "primary";
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Confirm dialog for irreversible actions.
 *
 * Focus lands on the Cancel button at open and Escape closes; even an
 * accidental touch hitting Enter cannot trigger deletion.
 */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  tone = "danger",
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  // A confirmation is a level of its own: back cancels it, exactly like the
  // backdrop or its Cancel button, so nothing is deleted by a back press.
  useNavLayer("confirm-dialog", true, onCancel);

  useEffect(() => {
    openerRef.current = (document.activeElement as HTMLElement) ?? null;
    cancelRef.current?.focus({ preventScroll: true });
    return () => {
      if (openerRef.current && document.contains(openerRef.current)) {
        openerRef.current.focus({ preventScroll: true });
      } else {
        (document.activeElement as HTMLElement)?.blur?.();
      }
    };
  }, []);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onCancel();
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
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (active === first || !root.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !root.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [onCancel]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        aria-hidden="true"
        onClick={onCancel}
        className="absolute inset-0 cursor-default bg-black/70"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-message"
        className="relative z-10 w-[min(28rem,100%)] rounded-lg border border-[#282828] bg-[#181818] p-6 shadow-xl"
      >
        <h2 id="confirm-dialog-title" className="text-xl font-bold text-white">
          {title}
        </h2>
        <p id="confirm-dialog-message" className="mt-2 text-[15px] text-[#B3B3B3]">
          {message}
        </p>
        <div className="mt-6 flex flex-wrap justify-end gap-3">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            className="flex min-h-[44px] items-center justify-center rounded-full bg-[#282828] px-5 text-sm font-bold text-white transition-colors hover:bg-[#3E3E3E] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={
              tone === "primary"
                ? "flex min-h-[44px] items-center justify-center rounded-full bg-[#1DB954] px-5 text-sm font-bold text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
                : "flex min-h-[44px] items-center justify-center rounded-full bg-[#E22134] px-5 text-sm font-bold text-white transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E22134]"
            }
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
