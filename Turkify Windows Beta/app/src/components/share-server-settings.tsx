"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "./locale-provider";
import { lanServerBlocker, parseLanServerStatus, type LanServerStatus } from "../lib/lan-server";

interface ShareServerSettingsProps {
  /** Stages this device's keys, audio settings and listening history again, now. */
  onOpen?: () => Promise<unknown>;
  /** Why staging them last failed; shown while sharing is open. */
  settingsError?: string | null;
}

/**
 * Aktarimin verme yarisi: Android'de telefondaki anahtar, burada
 * bilgisayardaki anahtar.
 *
 * Onceki durumda bilgisayar "calisiyorsa kaynaktir"di ama pratikte kaynagin
 * acik olmasi icin Lan.bat ile ayri baslatma gerekirdi. Artik `/api/lan-server`
 * rotasi bu bilgisayarda da var: acildiginda 0.0.0.0:3402 uzerinde yalnizca
 * okuma sunan ayri bir gecit dinler, kapatildiginda soket kapanir. Cekme
 * tarafinda hicbir sey degismez.
 *
 * Rota yoksa (eski paket) ilk okuma parse edilemez ve bolum hic
 * gosterilmez; calismayan anahtar gosterilmez.
 */
export function ShareServerSettings({ onOpen, settingsError = null }: ShareServerSettingsProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<LanServerStatus | null>(null);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const liveRef = useRef(true);
  // A platform without the route is decided once. Kept in a ref as well as
  // state so the poll can stop on the spot rather than waiting a render.
  const supportedRef = useRef<boolean | null>(null);

  const load = useCallback(async () => {
    if (supportedRef.current === false) return;
    const settle = (value: boolean) => {
      supportedRef.current = value;
      if (liveRef.current) setSupported(value);
    };
    try {
      const response = await fetch("/api/lan-server", { cache: "no-store" });
      if (response.status === 404 || response.status === 405) {
        // The route is not in this build, so this platform has no sharing.
        settle(false);
        return;
      }
      if (!response.ok) {
        // A 5xx or a proxy error is temporary: leave the section as it is and
        // ask again on the next tick instead of hiding it for the session.
        return;
      }
      const parsed = parseLanServerStatus(await response.json());
      settle(parsed !== null);
      if (parsed && liveRef.current) setStatus(parsed);
    } catch {
      // A failed request is not proof that the route is missing (the server
      // may be restarting); keep the ref untouched and retry on the next tick.
    }
  }, []);

  useEffect(() => {
    liveRef.current = true;
    const first = setTimeout(() => void load(), 0);
    // Slower than the device list: this only changes when the user flips the
    // switch or the phone moves between networks. `load` returns at once once
    // the platform is known not to have the route, so a desktop build polls
    // exactly nothing after its first read.
    const id = setInterval(() => void load(), 10_000);
    return () => {
      liveRef.current = false;
      clearTimeout(first);
      clearInterval(id);
    };
  }, [load]);

  const toggle = useCallback(
    async (enabled: boolean) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      setCopied(false);
      try {
        const response = await fetch("/api/lan-server", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled }),
        });
        const data = (await response.json()) as unknown;
        const parsed = parseLanServerStatus(data);
        if (!liveRef.current) return;
        if (parsed) {
          setStatus(parsed);
          // Opening sharing stages the keys, audio settings and listening
          // history again, so what goes out is what is on this screen now.
          if (enabled && parsed.enabled) void onOpen?.();
          return;
        }
        const message =
          typeof data === "object" && data !== null && typeof (data as { error?: unknown }).error === "string"
            ? (data as { error: string }).error
            : t.settings.shareServerFailed;
        setError(message);
      } catch {
        if (liveRef.current) setError(t.settings.shareServerFailed);
      } finally {
        if (liveRef.current) setBusy(false);
      }
    },
    [busy, onOpen, t],
  );

  const copy = useCallback(async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // A WebView without clipboard access still leaves the address on
      // screen in a field the user can select by hand.
      setCopied(false);
    }
  }, []);

  if (supported === false || supported === null) return null;

  const enabled = status?.enabled ?? false;
  const blocker = lanServerBlocker(status);
  const noAddress = blocker === "offline";
  const pairingUrl = status?.pairingUrl ?? null;
  // The switch itself failed (POST) or the gateway could not open (GET, e.g. a
  // port clash). The POST message wins: it is the newest.
  const shareError = error ?? (!enabled ? status?.error ?? null : null);

  return (
    <section aria-labelledby="share-server-title" className="mt-8">
      <h2 id="share-server-title" className="text-xl font-bold sm:text-2xl">
        {t.settings.shareServerDesktopTitle}
      </h2>
      <p className="mt-1 text-sm text-[#B3B3B3]">{t.settings.shareServerDesktopDescription}</p>

      <div className="mt-4 flex flex-wrap items-center gap-3 rounded-lg bg-[#181818] px-4 py-3">
        <span
          aria-hidden="true"
          className={`h-2.5 w-2.5 shrink-0 rounded-full ${enabled ? "bg-[#1DB954]" : "bg-[#666666]"}`}
        />
        <span className="min-w-0 flex-1 text-sm font-semibold text-white">
          {busy
            ? t.settings.shareServerStarting
            : enabled
              ? t.settings.shareServerOn
              : t.settings.shareServerOff}
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() => void toggle(!enabled)}
          className={`min-h-[40px] rounded-full px-4 text-sm font-bold transition-transform focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-50 ${
            enabled
              ? "bg-[#282828] text-white hover:bg-[#3A3A3A]"
              : "bg-[#1DB954] text-black hover:scale-105 disabled:hover:scale-100"
          }`}
        >
          {enabled ? t.settings.shareServerDisable : t.settings.shareServerEnable}
        </button>
      </div>

      {noAddress && (
        <p className="mt-2 text-xs text-[#8A8A8A]">{t.settings.shareServerOfflineHint}</p>
      )}

      {enabled && settingsError && (
        <p role="alert" className="mt-2 text-sm text-[#FFB4BC]">
          {t.settings.shareServerSettingsFailed({ error: settingsError })}
        </p>
      )}

      {enabled && pairingUrl && (
        <div className="mt-3 rounded-lg bg-[#181818] px-4 py-3">
          <label className="flex flex-col gap-2">
            <span className="text-xs font-medium text-[#B3B3B3]">
              {t.settings.shareServerAddressLabel}
            </span>
            <span className="flex flex-wrap items-center gap-2">
              <input
                readOnly
                value={pairingUrl}
                onFocus={(event) => event.currentTarget.select()}
                spellCheck={false}
                className="min-h-[40px] min-w-0 flex-1 rounded-lg bg-[#282828] px-3 font-mono text-xs text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
              />
              <button
                type="button"
                onClick={() => void copy(pairingUrl)}
                className="min-h-[40px] shrink-0 rounded-full bg-[#282828] px-4 text-sm font-medium text-white hover:bg-[#3A3A3A] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
              >
                {copied ? t.settings.shareServerCopied : t.settings.shareServerCopy}
              </button>
            </span>
          </label>
          <p className="mt-2 text-xs text-[#B3B3B3]">{t.settings.shareServerHint}</p>
          <p className="mt-1 text-xs text-[#8A8A8A]">{t.settings.shareServerFirewallHint}</p>
        </div>
      )}

      {shareError && (
        <p role="alert" className="mt-2 text-sm text-[#FFB4BC]">
          {shareError}
        </p>
      )}
    </section>
  );
}
