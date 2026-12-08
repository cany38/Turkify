"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import { useI18n } from "./locale-provider";
import type { Locale } from "../lib/i18n";
import {
  ACCESS_GATE,
  grantAccess,
  isAccessGateE2EMode,
  isAccessGranted,
  isNativeUiUnlocked,
  isUiUnlocked,
  shouldBypassAccessGate,
  UI_UNLOCK_STORAGE_KEY,
  verifyAccessPassword,
  type AccessGateParams,
} from "../lib/access-gate";

const TEST_BUILD = process.env.NEXT_PUBLIC_TURKIFY_ACCESS_GATE_TEST === "1";

// The shared i18n dictionary has no entry for infrastructure failures; these
// stay local so a storage/crypto problem is never reported as a wrong password.
const FAILURE_TEXT: Record<Locale, { verify: string; storage: string }> = {
  tr: {
    verify: "Parola doğrulanamadı. Lütfen tekrar dene.",
    storage: "Tarayıcı depolamasına erişilemedi. Depolama iznini kontrol edip tekrar dene.",
  },
  en: {
    verify: "The password could not be verified. Please try again.",
    storage: "Browser storage is unavailable. Check its permission and try again.",
  },
  az: {
    verify: "Şifrə doğrulanmadı. Zəhmət olmasa yenidən cəhd edin.",
    storage: "Brauzer yaddaşına giriş alınmadı. İcazəni yoxlayıb yenidən cəhd edin.",
  },
};

export function AccessGate({ children }: { children: ReactNode }) {
  const { locale, t } = useI18n();
  const [ready, setReady] = useState(false);
  const [granted, setGranted] = useState(false);
  const [params, setParams] = useState<AccessGateParams>(ACCESS_GATE);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lockTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const failureText = FAILURE_TEXT[locale];

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      try {
        if (shouldBypassAccessGate(window.location.search, TEST_BUILD)) {
          setGranted(true);
          return;
        }
        const nativeUi = (
          window as Window & { __turkifyUiNative?: { status?: () => unknown } }
        ).__turkifyUiNative;
        // Cold start with a Keychain-unlocked vault: the native shell already
        // opened the encrypted UI, so the plain loader (and its unlock marker)
        // never ran. Ask the shell; only an explicit "open" answer skips the
        // password screen.
        if (await isNativeUiUnlocked(nativeUi)) {
          try {
            window.localStorage.setItem(UI_UNLOCK_STORAGE_KEY, "1");
          } catch {
            // The gate is already past; storage is only an optimisation.
          }
          if (!cancelled) setGranted(true);
          return;
        }
        if (cancelled) return;
        const e2e = isAccessGateE2EMode(window.location.search, TEST_BUILD);
        const injected = e2e
          ? (window as Window & { __TURKIFY_ACCESS_GATE_TEST_PARAMS__?: AccessGateParams })
              .__TURKIFY_ACCESS_GATE_TEST_PARAMS__
          : undefined;
        const selected = injected ?? ACCESS_GATE;
        let granted = false;
        try {
          granted =
            isUiUnlocked(window.localStorage) || isAccessGranted(window.localStorage, selected);
        } catch {
          if (!cancelled) setError(failureText.storage);
        }
        if (!cancelled) {
          setParams(selected);
          setGranted(granted);
        }
      } finally {
        if (!cancelled) setReady(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [failureText]);

  useEffect(() => () => {
    if (lockTimer.current) clearTimeout(lockTimer.current);
  }, []);

  const reject = () => {
    setError(t.accessGate.wrong);
    setLocked(true);
    if (lockTimer.current) clearTimeout(lockTimer.current);
    lockTimer.current = setTimeout(() => setLocked(false), 1500);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || locked) return;
    setBusy(true);
    setError(null);
    try {
      let verified: boolean;
      try {
        verified = await verifyAccessPassword(password, params);
      } catch {
        setError(failureText.verify);
        return;
      }
      if (!verified) {
        reject();
        return;
      }
      try {
        grantAccess(window.localStorage, params);
        setGranted(true);
      } catch {
        setError(failureText.storage);
      }
    } finally {
      setBusy(false);
    }
  };

  if (!ready) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#121212] px-6 text-white">
        <img src="/turkify-logo.png" alt="Turkify" className="h-20 w-20 rounded-2xl" />
      </main>
    );
  }

  if (!granted) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#121212] px-6 py-10 text-white">
        <section className="w-full max-w-sm rounded-2xl border border-[#282828] bg-[#181818] p-6 shadow-2xl sm:p-8">
          <div className="mb-7 flex flex-col items-center text-center">
            <img src="/turkify-logo.png" alt="Turkify" className="mb-4 h-20 w-20 rounded-2xl" />
            <h1 className="text-2xl font-bold tracking-tight">{t.accessGate.title}</h1>
          </div>
          <form onSubmit={(event) => void submit(event)} className="space-y-4">
            <div>
              <label htmlFor="access-password" className="mb-2 block text-sm font-medium text-[#B3B3B3]">
                {t.accessGate.passwordLabel}
              </label>
              <input
                id="access-password"
                type="password"
                autoComplete="current-password"
                autoFocus
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="min-h-[48px] w-full rounded-xl border border-[#3D3D3D] bg-[#121212] px-4 text-white outline-none focus:border-[#1DB954] focus:ring-2 focus:ring-[#1DB954]/30"
              />
            </div>
            {error ? <p role="alert" className="text-sm font-medium text-[#FF7F87]">{error}</p> : null}
            <button
              type="submit"
              disabled={busy || locked}
              className="min-h-[48px] w-full rounded-full bg-[#1DB954] px-5 text-sm font-bold text-black transition hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? t.accessGate.checking : t.accessGate.open}
            </button>
          </form>
        </section>
      </main>
    );
  }

  return children;
}
