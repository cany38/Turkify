"use client";

import { useI18n } from "./locale-provider";

export function WrappedEntry({ year, onOpen }: { year: number; onOpen: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid="wrapped-entry"
      aria-label={t.wrapped.entryAria({ year })}
      title={t.wrapped.entryAria({ year })}
      className="wrapped-entry"
    >
      <span className="wrapped-entry__copy">
        <span className="wrapped-entry__badge">{t.wrapped.entryBadge({ year })}</span>
        <span className="wrapped-entry__title">{t.wrapped.entryTitle}</span>
      </span>
      <span className="wrapped-entry__arrow" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
          <path d="M5 12h14M13 6l6 6-6 6" />
        </svg>
      </span>
    </button>
  );
}
