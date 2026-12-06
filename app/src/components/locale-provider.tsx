"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  MESSAGES,
  parseLocale,
  readStoredLocale,
  writeStoredLocale,
} from "../lib/i18n";
import type { Locale, Messages } from "../lib/i18n";

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  /** The current language's dictionary. */
  t: Messages;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function LocaleProvider({ children }: { children: ReactNode }) {
  // First render is always the default language (hydration safety); the
  // stored preference is read after mount and applied.
  const [locale, setLocaleState] = useState<Locale>(DEFAULT_LOCALE);
  const localeChosenRef = useRef(false);

  // One-time read; no automatic write effect exists, so the stored
  // preference cannot be overwritten before the read lands. Cancellable async
  // init stops a late write from corrupting state on StrictMode replay.
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => readStoredLocale())
      .then((stored) => {
        if (cancelled || localeChosenRef.current) return;
        if (stored !== null) setLocaleState(stored);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Another tab changing the language writes the same localStorage key.
  // Adopt it here too instead of leaving this tab on a stale dictionary.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== LOCALE_STORAGE_KEY) return;
      try {
        if (event.storageArea && event.storageArea !== window.localStorage) return;
      } catch {
        return;
      }
      const next = event.key === null ? readStoredLocale() : parseLocale(event.newValue);
      localeChosenRef.current = true;
      setLocaleState(next ?? DEFAULT_LOCALE);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Update the document language when the language changes.
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  // Writes happen only on user pick (no read-write race).
  const setLocale = useCallback((next: Locale) => {
    localeChosenRef.current = true;
    setLocaleState(next);
    writeStoredLocale(next);
  }, []);

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, t: MESSAGES[locale] }),
    [locale, setLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be called inside LocaleProvider.");
  }
  return ctx;
}

const LOCALES: Locale[] = ["tr", "az", "en"];

const LOCALE_SHORT: Record<Locale, string> = { tr: "TR", en: "EN", az: "AZ" };

/**
 * Small, measured language control. Reuses the current palette (`#282828`
 * ground, white pill when active); no new colors/gradients. Keeps the 44px
 * touch target and visible `focus-visible`.
 */
export function LocaleSwitcher() {
  const { locale, setLocale, t } = useI18n();
  const names: Record<Locale, string> = {
    tr: t.locale.turkish,
    en: t.locale.english,
    az: t.locale.azerbaijani,
  };
  return (
    <div
      role="group"
      aria-label={t.locale.label}
      className="inline-flex items-center gap-1 rounded-full bg-[#282828] p-1"
    >
      {LOCALES.map((l) => {
        const active = l === locale;
        return (
          <button
            key={l}
            type="button"
            onClick={() => {
              if (!active) setLocale(l);
            }}
            aria-pressed={active}
            aria-label={names[l]}
            title={names[l]}
            className={`flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full px-3 text-xs font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] ${
              active
                ? "bg-white text-black"
                : "text-[#B3B3B3] hover:text-white"
            }`}
          >
            {LOCALE_SHORT[l]}
          </button>
        );
      })}
    </div>
  );
}
