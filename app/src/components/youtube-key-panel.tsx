"use client";

import { useEffect, useRef, useState } from "react";
import type { YoutubeKey } from "../lib/types";
import { isValidYoutubeApiKey } from "../lib/youtube-key";
import {
  YT_VERIFY_STEP_ORDER,
  isYtVerifyEvent,
  type YtVerifyStatus,
  type YtVerifyStepId,
} from "../lib/youtube-verify";
import { useI18n } from "./locale-provider";

interface YoutubeKeyPanelProps {
  /** The stored key's value, or "" when none is saved. */
  initialKey: string;
  /** True while a key is stored, which is what shows the remove button. */
  hasKey: boolean;
  onSave: (key: YoutubeKey) => void;
  /** Clears the stored key; the section falls back to the empty form. */
  onRemove: () => void;
}

/** The green tick lingers for a moment after the save. */
const SAVE_DELAY_MS = 1200;

type StatusMap = Record<YtVerifyStepId, YtVerifyStatus>;

const IDLE_STATUSES: StatusMap = { format: "pending", key: "pending" };

/**
 * First four and last four characters, everything between replaced by dots.
 *
 * The saved card exists to confirm *which* key is stored, not to hand the
 * secret back to the screen: a shoulder, a screenshot or a shared display
 * should never get the middle of it.
 */
function maskKey(key: string): string {
  const value = key.trim();
  if (value.length <= 8) return "•".repeat(value.length);
  return `${value.slice(0, 4)}${"•".repeat(value.length - 8)}${value.slice(-4)}`;
}

function StatusMark({ status, label }: { status: YtVerifyStatus; label: string }) {
  const base = "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold";
  if (status === "ok") {
    return (
      <span role="img" aria-label={label} className={`${base} bg-[#1DB954] text-black`}>
        ✓
      </span>
    );
  }
  if (status === "fail") {
    return (
      <span role="img" aria-label={label} className={`${base} bg-[#E22134] text-white`}>
        ✕
      </span>
    );
  }
  if (status === "running") {
    return (
      <span
        role="img"
        aria-label={label}
        className={`${base} animate-spin border-2 border-[#B3B3B3] border-t-transparent`}
      />
    );
  }
  return <span role="img" aria-label={label} className={`${base} border border-[#535353]`} />;
}

/**
 * The optional YouTube key, kept in Settings as a backup.
 *
 * Search and download work without a key, so this section is not a setup step:
 * it is the second road, taken only when the keyless one stops answering. The
 * steps to obtain a key stay folded behind a button so the section reads as one
 * short paragraph until someone actually needs them.
 *
 * Once a key is stored the section is finished business, not a form: the only
 * thing left to do with it is take it away, so the form, the steps and the
 * verify button all give way to a single card showing which key is saved.
 */
export function YoutubeKeyPanel({ initialKey, hasKey, onSave, onRemove }: YoutubeKeyPanelProps) {
  const { t } = useI18n();
  const [apiKey, setApiKey] = useState(initialKey);
  const [error, setError] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<StatusMap>(IDLE_STATUSES);
  const [isVerifying, setIsVerifying] = useState(false);
  const [saved, setSaved] = useState(false);
  const [stepsOpen, setStepsOpen] = useState(false);
  const saveTimerRef = useRef<number | undefined>(undefined);
  const verifyAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(saveTimerRef.current);
      verifyAbortRef.current?.abort();
    };
  }, []);

  const stepLabels: Record<YtVerifyStepId, string> = {
    format: t.youtubeKey.stepFormat,
    key: t.youtubeKey.stepKey,
  };

  const statusLabels: Record<YtVerifyStatus, string> = {
    pending: t.youtubeKey.statusPending,
    running: t.youtubeKey.statusRunning,
    ok: t.youtubeKey.statusOk,
    fail: t.youtubeKey.statusFail,
  };

  async function handleVerifyAndSave() {
    const key: YoutubeKey = { apiKey: apiKey.trim() };
    setError(null);
    setSaved(false);
    setIsVerifying(true);
    setStatuses({ format: "running", key: "pending" });

    // 1) Format: catch a bad paste before hitting the network.
    if (!isValidYoutubeApiKey(key.apiKey)) {
      setStatuses({ format: "fail", key: "pending" });
      setError(t.youtubeKey.invalidKey);
      setIsVerifying(false);
      return;
    }
    setStatuses({ format: "ok", key: "pending" });

    // 2) The server step streams as NDJSON; tick each line as it lands.
    verifyAbortRef.current?.abort();
    const controller = new AbortController();
    verifyAbortRef.current = controller;
    try {
      const res = await fetch("/api/youtube/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(key),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(t.youtubeKey.verifyRequestFailed({ status: res.status }));
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const seen: StatusMap = { format: "ok", key: "pending" };
      let buffer = "";
      let failure: string | null = null;

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || !mountedRef.current || controller.signal.aborted) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              continue;
            }
            if (!isYtVerifyEvent(parsed)) continue;
            seen[parsed.step] = parsed.status;
            if (mountedRef.current) setStatuses({ ...seen });
            if (parsed.status === "fail") {
              failure = parsed.message ?? t.youtubeKey.keyFailed;
            }
          }
        }
      } finally {
        void reader.cancel().catch(() => undefined);
      }

      if (!mountedRef.current || controller.signal.aborted) return;

      if (failure || seen.key !== "ok") {
        setError(failure ?? t.youtubeKey.keyFailed);
        setIsVerifying(false);
        return;
      }

      setSaved(true);
      setIsVerifying(false);
      // Save at once: a delayed write is lost if the panel unmounts first.
      onSave(key);
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setSaved(false);
      }, SAVE_DELAY_MS);
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setStatuses((current) => ({
        format: current.format,
        key: current.key === "running" ? "fail" : current.key,
      }));
      setError(err instanceof Error ? err.message : t.youtubeKey.keyFailed);
      setIsVerifying(false);
    } finally {
      if (verifyAbortRef.current === controller) verifyAbortRef.current = null;
    }
  }

  function handleRemove() {
    onRemove();
    setApiKey("");
    setStatuses(IDLE_STATUSES);
    setError(null);
    setSaved(false);
  }

  if (hasKey) {
    return (
      <section aria-labelledby="youtube-key-title" className="mt-8">
        <h2 id="youtube-key-title" className="text-xl font-bold sm:text-2xl">
          {t.youtubeKey.title}
        </h2>

        <div className="mt-4 flex max-w-xl flex-col gap-4 rounded-xl border border-[#282828] bg-[#181818] p-4">
          <div className="flex items-start gap-3">
            <span
              role="img"
              aria-label={t.youtubeKey.statusOk}
              className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#1DB954] text-[11px] font-bold text-black"
            >
              ✓
            </span>
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-sm font-medium text-white">{t.youtubeKey.savedBadge}</p>
              <p className="break-all font-mono text-sm tracking-wider text-[#B3B3B3]">
                {maskKey(initialKey)}
              </p>
            </div>
          </div>

          <div>
            <button
              type="button"
              onClick={handleRemove}
              className="flex min-h-[44px] items-center justify-center rounded-full bg-[#282828] px-5 text-sm font-bold text-white transition-colors hover:bg-[#E22134] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E22134]"
            >
              {t.youtubeKey.removeSaved}
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby="youtube-key-title" className="mt-8">
      <h2 id="youtube-key-title" className="text-xl font-bold sm:text-2xl">
        {t.youtubeKey.title}
      </h2>
      <p className="mt-2 max-w-2xl text-[15px] text-[#B3B3B3]">{t.youtubeKey.intro}</p>

      <div className="mt-3">
        <button
          type="button"
          aria-expanded={stepsOpen}
          onClick={() => setStepsOpen((open) => !open)}
          className="min-h-[40px] rounded-full bg-[#282828] px-4 text-sm font-medium text-white transition-colors hover:bg-[#3A3A3A] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
        >
          {stepsOpen ? t.youtubeKey.howToHide : t.youtubeKey.howToShow}
        </button>
      </div>

      {stepsOpen && (
        <ol className="mt-3 flex max-w-2xl list-decimal flex-col gap-2 pl-6 text-[15px] text-white">
          {t.youtubeKey.steps.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ol>
      )}

      <div className="mt-4 flex max-w-xl flex-col gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor="youtube-api-key" className="text-sm font-medium text-white">
            {t.youtubeKey.apiKeyLabel}
          </label>
          <input
            id="youtube-api-key"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={t.youtubeKey.apiKeyPlaceholder}
            autoComplete="off"
            spellCheck={false}
            className="min-h-[44px] rounded-lg border border-[#282828] bg-[#121212] px-3 text-sm text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          />
        </div>

        <div className="flex flex-col gap-2 rounded-lg border border-[#282828] bg-[#121212] p-3">
          <p className="text-sm font-medium text-white">{t.youtubeKey.verifyTitle}</p>
          <ul className="flex flex-col gap-2" aria-live="polite">
            {YT_VERIFY_STEP_ORDER.map((id) => (
              <li key={id} className="flex items-center gap-2 text-sm">
                <StatusMark status={statuses[id]} label={statusLabels[statuses[id]]} />
                <span className={statuses[id] === "pending" ? "text-[#6A6A6A]" : "text-white"}>
                  {stepLabels[id]}
                </span>
              </li>
            ))}
          </ul>
        </div>

        {error && (
          <p role="alert" className="text-sm text-white">
            {error}
          </p>
        )}
        {saved && (
          <p role="status" className="text-sm font-medium text-[#1DB954]">
            {t.youtubeKey.verifiedSaved}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void handleVerifyAndSave()}
            disabled={isVerifying}
            className="flex min-h-[44px] items-center justify-center rounded-full bg-white px-6 text-sm font-bold text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:scale-100"
          >
            {isVerifying ? t.youtubeKey.verifying : t.youtubeKey.verifyAndSave}
          </button>
        </div>
      </div>
    </section>
  );
}
