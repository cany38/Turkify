"use client";

import { useEffect, useState } from "react";

import {
  readWrappedMetaEnabled,
  writeWrappedMetaEnabled,
} from "../lib/wrapped-meta-settings";
import { useI18n } from "./locale-provider";

/**
 * Visible opt-out for Wrapped's iTunes enrichment.
 *
 * The default stays ON to preserve existing behavior; switching it off is a
 * real request gate, not only a display preference.
 */
export function WrappedMetaSettings() {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    setEnabled(readWrappedMetaEnabled());
  }, []);

  const update = (next: boolean) => {
    setEnabled(next);
    // The runtime override inside the settings module still protects this
    // session if localStorage is unavailable.
    writeWrappedMetaEnabled(next);
  };

  return (
    <section aria-labelledby="wrapped-meta-settings-title" className="max-w-2xl">
      <h2 id="wrapped-meta-settings-title" className="text-xl font-bold sm:text-2xl">
        {t.settings.wrappedMetaTitle}
      </h2>
      <p className="mt-1 text-sm leading-6 text-[#B3B3B3]">
        {t.settings.wrappedMetaDescription}
      </p>
      <div className="mt-4 flex items-center justify-between gap-3 rounded-lg bg-[#181818] px-4 py-4">
        <div className="min-w-0">
          <p id="wrapped-meta-toggle-label" className="text-sm text-white">
            {t.settings.wrappedMetaToggle}
          </p>
          <p id="wrapped-meta-toggle-state" className="mt-0.5 text-xs text-[#B3B3B3]">
            {enabled ? t.settings.wrappedMetaOn : t.settings.wrappedMetaOff}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-labelledby="wrapped-meta-toggle-label"
          aria-describedby="wrapped-meta-toggle-state"
          onClick={() => update(!enabled)}
          className="flex min-h-[44px] shrink-0 items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
        >
          <span
            aria-hidden="true"
            className={`relative h-6 w-11 rounded-full transition-colors ${
              enabled ? "bg-[#1DB954]" : "bg-[#535353]"
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${
                enabled ? "translate-x-5" : ""
              }`}
            />
          </span>
        </button>
      </div>
    </section>
  );
}