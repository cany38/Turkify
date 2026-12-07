"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "./locale-provider";
import { ConfirmDialog } from "./confirm-dialog";
import { parsePairingUrl, type DeviceStatus } from "../lib/devices";
import { completedTransferAnnouncementKey, readSettingsAdoptionResult } from "../lib/android-runtime";

/**
 * Settings, just above the Server section: which devices run Turkify, which
 * one is the main device, and whether each is up. A device here is any
 * Turkify that answers on an address - a computer, or a phone with sharing
 * switched on.
 *
 * Switching device navigates to that server. It moves no data - each device
 * keeps its own library - so the wording promises only what happens.
 */
interface TransferJob {
  id: string;
  deviceUrl: string;
  state: "running" | "done" | "error" | "cancelled";
  total: number;
  copied: number;
  failed: number;
  libraryMerged?: boolean;
  syncError?: string | null;
  settingsState?: "pulled" | "not_staged" | "error";
  settingsError?: string | null;
  historyEntries?: number;
  currentFile: string | null;
  error: string | null;
}

/**
 * Tailscale addresses (100.64.0.0/10) reach the other device through an
 * end-to-end encrypted tunnel, so their http is private. Any other cleartext
 * hop crosses a network the user has to vouch for - ask once before the
 * pairing key rides over it.
 */
function cleartextOutsideTailscale(deviceUrl: string): boolean {
  try {
    const url = new URL(deviceUrl);
    if (url.protocol !== "http:") return false;
    return !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(url.hostname);
  } catch {
    return true;
  }
}

export function DeviceSettings() {
  const { t } = useI18n();
  const [devices, setDevices] = useState<DeviceStatus[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  // A write that failed. Kept apart from `error` because the add form is only
  // on screen while it is open, and a failed remove has no form to sit in.
  const [saveError, setSaveError] = useState<string | null>(null);
  // The list never arrived: the section cannot be edited until it does.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<TransferJob | null>(null);
  const [adoptionError, setAdoptionError] = useState<string | null>(null);
  // A transfer that could not start. It used to land in the add-device form's
  // error slot, which is only on screen while that form is open, so pressing
  // Transfer looked like it did nothing at all.
  const [transferError, setTransferError] = useState<string | null>(null);
  // A cleartext transfer waits here for the in-app confirmation instead of
  // the native dialog, so it looks and reads like the rest of the app.
  const [pendingCleartextUrl, setPendingCleartextUrl] = useState<string | null>(null);
  const liveRef = useRef(true);
  // True once a list has reached the screen; a later dropped poll must not
  // raise a load error over a working section.
  const loadedRef = useRef(false);
  // Bumped whenever a transfer we started lands, so a poll that was already in
  // flight cannot put the previous job back on screen.
  const jobEpochRef = useRef(0);
  const announcedJobIdsRef = useRef(new Set<string>());
  const announcedCopiedRef = useRef<{ id: string; copied: number } | null>(null);

  /**
   * Tells the library to re-read the folder, both while the copy runs and
   * once it settles.
   *
   * A transfer publishes each track only when it is complete - audio, cover
   * and record together - so the folder grows one finished song at a time.
   * Announcing only at the end left the list frozen for the whole job, which
   * over a thousand songs is a long time to stare at a screen that looks
   * stuck. The completed announcement stays separate and still fires exactly
   * once per job, because the closing pass merges likes and playlists after
   * the last file lands.
   */
  const announceProgress = useCallback((nextJob: TransferJob | null | undefined) => {
    if (nextJob && nextJob.state === "running" && typeof nextJob.id === "string" && nextJob.id) {
      const previous = announcedCopiedRef.current;
      const seen = previous && previous.id === nextJob.id ? previous.copied : undefined;
      if (seen !== nextJob.copied) {
        announcedCopiedRef.current = { id: nextJob.id, copied: nextJob.copied };
        // A job first seen with nothing copied has nothing to show yet.
        if (!(seen === undefined && nextJob.copied === 0)) {
          window.dispatchEvent(new CustomEvent("turkify-library-updated"));
        }
      }
    }
    const key = completedTransferAnnouncementKey(nextJob);
    if (!key || announcedJobIdsRef.current.has(key)) return;
    announcedJobIdsRef.current.add(key);
    window.dispatchEvent(new CustomEvent("turkify-library-updated"));
  }, []);

  useEffect(() => {
    const handleAdoptionResult = (event: Event) => {
      const result = readSettingsAdoptionResult((event as CustomEvent<unknown>).detail);
      if (!result) return;
      setAdoptionError(result.ok ? null : result.message);
    };
    window.addEventListener("turkify-settings-adoption-result", handleAdoptionResult);
    return () => window.removeEventListener("turkify-settings-adoption-result", handleAdoptionResult);
  }, []);

  const load = useCallback(async () => {
    const epoch = jobEpochRef.current;
    // Both reads run together: a device probe can take seconds when a machine
    // is down, and the progress bar must not wait behind it.
    const [devicesResult, transferResult] = await Promise.allSettled([
      fetch("/api/devices", { cache: "no-store" }),
      fetch("/api/transfer", { cache: "no-store" }),
    ]);
    if (devicesResult.status === "fulfilled" && devicesResult.value.ok) {
      try {
        const data = (await devicesResult.value.json()) as { devices?: DeviceStatus[] };
        if (liveRef.current) {
          setDevices(data.devices ?? []);
          loadedRef.current = true;
          // A successful read proves the list reached the screen, so a stale
          // read error no longer describes anything.
          setLoadError(null);
        }
      } catch {
        // A failed poll leaves the last known list on screen rather than blanking it.
        if (liveRef.current && !loadedRef.current) setLoadError(t.settings.devicesLoadFailed);
      }
    } else if (liveRef.current && !loadedRef.current) {
      // Only a cold start with nothing on screen needs to explain itself; an
      // established list keeps working through a dropped poll.
      setLoadError(t.settings.devicesLoadFailed);
    }
    if (transferResult.status === "fulfilled" && transferResult.value.ok) {
      try {
        const data = (await transferResult.value.json()) as { job?: TransferJob | null };
        // A poll that started before a fresh transfer must not restore the old job.
        if (liveRef.current && jobEpochRef.current === epoch) setJob(data.job ?? null);
        announceProgress(data.job);
      } catch {
        // Progress is a nicety; losing a poll must not disturb the list.
      }
    }
  }, [announceProgress]);

  const doTransfer = useCallback(async (deviceUrl: string) => {
    setBusy(true);
    setAdoptionError(null);
    setTransferError(null);
    try {
      const response = await fetch("/api/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: deviceUrl }),
      });
      const data = (await response.json()) as { job?: TransferJob; error?: string };
      if (!liveRef.current) return;
      if (data.job) {
        // Any poll already in flight belongs to the previous job.
        jobEpochRef.current += 1;
        setJob(data.job);
      }
      if (data.error) setTransferError(data.error);
      else if (!response.ok) setTransferError(`HTTP ${response.status}`);
      // A tiny transfer can finish inside the start request itself.
      announceProgress(data.job);
    } catch {
      // Nothing started; the next poll shows the truth.
    } finally {
      if (liveRef.current) setBusy(false);
    }
  }, [announceProgress]);

  const startTransfer = useCallback(
    (deviceUrl: string) => {
      if (cleartextOutsideTailscale(deviceUrl)) {
        setPendingCleartextUrl(deviceUrl);
        return;
      }
      void doTransfer(deviceUrl);
    },
    [doTransfer],
  );

  const confirmCleartextTransfer = useCallback(() => {
    const deviceUrl = pendingCleartextUrl;
    setPendingCleartextUrl(null);
    if (deviceUrl) void doTransfer(deviceUrl);
  }, [pendingCleartextUrl, doTransfer]);

  const stopTransfer = useCallback(async () => {
    try {
      await fetch("/api/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cancel: true }),
      });
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    liveRef.current = true;
    // The first read is deferred rather than run in the effect body, so no
    // state is set during the same tick that mounts the section.
    const first = setTimeout(() => void load(), 0);
    // Status is only useful while it is fresh; a device can go down any time.
    const id = setInterval(() => void load(), 3000);
    return () => {
      liveRef.current = false;
      clearTimeout(first);
      clearInterval(id);
    };
  }, [load]);

  const save = useCallback(
    async (next: { devices: { id: string; name: string; url: string; token?: string }[]; mainUrl: string }) => {
      setBusy(true);
      setSaveError(null);
      try {
        const response = await fetch("/api/devices", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(next),
        });
        if (!response.ok) {
          // The server kept the old list; say so instead of reporting success.
          if (liveRef.current) setSaveError(t.settings.devicesSaveFailed);
          return false;
        }
        const data = (await response.json()) as { devices?: DeviceStatus[] };
        if (liveRef.current) setDevices(data.devices ?? []);
        return true;
      } catch (err) {
        // Leave the list as it was; the next poll will correct it.
        if (liveRef.current) {
          setSaveError(
            t.settings.devicesSaveFailedWithReason({
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        return false;
      } finally {
        if (liveRef.current) setBusy(false);
      }
    },
    [t],
  );

  const currentList = devices ?? [];
  const mainUrl = currentList.find((d) => d.main)?.url ?? "";
  // The list is the whole PUT body, so a null/empty read would delete every
  // stored device and its pairing token. Edits wait for a real list.
  const devicesReady = devices !== null;

  const handleAdd = useCallback(async () => {
    if (!devicesReady) return;
    const parsed = parsePairingUrl(url);
    if (!parsed) {
      setError(t.settings.devicesInvalidUrl);
      return;
    }
    setError(null);
    setSaveError(null);
    const trimmed = name.trim();
    const saved = await save({
      devices: [
        // Adding an address that is already listed replaces that entry, so a
        // pasted pairing URL renews its token instead of being dropped as a
        // duplicate behind the old one.
        ...currentList
          .filter((d) => d.url !== parsed.url)
          .map((d) => ({ id: d.id, name: d.name, url: d.url })),
        {
          id: parsed.url.replace(/[^A-Za-z0-9]/g, "-").slice(0, 64),
          name: trimmed || parsed.url.replace(/^https?:\/\//, ""),
          url: parsed.url,
          ...(parsed.token ? { token: parsed.token } : {}),
        },
      ],
      mainUrl,
    });
    // A failed write keeps the typed address on screen so it can be retried.
    if (!saved) return;
    setName("");
    setUrl("");
    setAdding(false);
  }, [devicesReady, url, name, currentList, mainUrl, save, t]);

  const handleRemove = useCallback(
    async (url: string) => {
      if (!devicesReady) return;
      // Remove one device by its unique origin. Ids are derived from the
      // URL and can collide, which used to delete two devices at once.
      const kept = currentList.filter((d) => d.url !== url);
      await save({
        devices: kept.map((d) => ({ id: d.id, name: d.name, url: d.url })),
        mainUrl: kept.some((d) => d.url === mainUrl) ? mainUrl : "",
      });
    },
    [devicesReady, currentList, mainUrl, save],
  );

  return (
    <section aria-labelledby="devices-title" className="mt-8">
      <h2 id="devices-title" className="text-xl font-bold sm:text-2xl">
        {t.settings.devicesTitle}
      </h2>
      <p className="mt-1 text-sm text-[#B3B3B3]">{t.settings.devicesDescription}</p>

      {loadError && (
        <p role="alert" className="mt-3 rounded-lg bg-[#181818] px-4 py-3 text-sm text-[#FFB4BC]">
          {loadError}
        </p>
      )}

      <ul className="mt-4 flex flex-col gap-2">
        {currentList.map((device) => {
          const offline = device.status === "offline";
          const here = device.status === "self";
          return (
            <li
              key={device.url}
              className="flex flex-wrap items-center gap-3 rounded-lg bg-[#181818] px-4 py-3"
            >
              <span
                aria-hidden="true"
                className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                  here || device.status === "online" ? "bg-[#1DB954]" : "bg-[#E22134]"
                }`}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold text-white">
                  {device.name}
                </span>
                <span className="block truncate text-xs text-[#B3B3B3]">
                  {device.url.replace(/^https?:\/\//, "")}
                  {" · "}
                  <span className={here || device.status === "online" ? "text-[#1DB954]" : "text-[#E22134]"}>
                    {here
                      ? t.settings.devicesThisDevice
                      : device.status === "online"
                        ? t.settings.devicesOnline
                        : t.settings.devicesOffline}
                  </span>
                </span>
              </span>

              {!here && (
                <button
                  type="button"
                  disabled={busy || offline || !device.hasToken || job?.state === "running"}
                  onClick={() => void startTransfer(device.url)}
                  title={device.hasToken ? t.settings.devicesTransfer : t.settings.devicesTransferNoKey}
                  className={`min-h-[36px] rounded-full px-3 py-2 text-xs font-bold ${
                    offline || !device.hasToken
                      ? "cursor-default bg-[#3A3A3A] text-[#808080]"
                      : "bg-[#282828] text-white hover:bg-[#3A3A3A] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                  }`}
                >
                  {job?.state === "running" && job.deviceUrl === device.url
                    ? t.settings.devicesTransferring
                    : t.settings.devicesTransfer}
                </button>
              )}
              <button
                type="button"
                disabled={busy || !devicesReady}
                onClick={() => void handleRemove(device.url)}
                aria-label={`${t.settings.devicesRemove}: ${device.name}`}
                className="min-h-[36px] rounded-full px-3 py-2 text-xs font-medium text-[#B3B3B3] hover:bg-[#282828] hover:text-[#E22134] focus-visible:outline-2 focus-visible:outline-[#E22134] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t.settings.devicesRemove}
              </button>
            </li>
          );
        })}
        {devices !== null && currentList.length === 0 && (
          <li className="rounded-lg bg-[#181818] px-4 py-3 text-sm text-[#B3B3B3]">
            {t.settings.devicesEmpty}
          </li>
        )}
      </ul>

      {saveError && (
        <p role="alert" className="mt-3 rounded-lg bg-[#181818] px-4 py-3 text-sm text-[#FFB4BC]">
          {saveError}
        </p>
      )}

      {transferError && (
        <p role="alert" className="mt-3 rounded-lg bg-[#181818] px-4 py-3 text-sm text-[#FFB4BC]">
          {transferError}
        </p>
      )}

      {job && job.state !== "cancelled" && !(transferError && job.error === transferError) && (
        <div className="mt-3 rounded-lg bg-[#181818] px-4 py-3">
          {job.state === "running" ? (
            <>
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-white">
                  {t.settings.devicesTransferProgress({ copied: job.copied, total: job.total })}
                  {/* Failures used to be invisible until the run ended, so a
                      source that had gone looked the same as one still
                      working. */}
                  {job.failed > 0
                    ? ` · ${t.settings.devicesTransferFailed({ count: job.failed })}`
                    : ""}
                  {job.currentFile ? ` · ${job.currentFile}` : ""}
                </p>
                <button
                  type="button"
                  onClick={() => void stopTransfer()}
                  className="min-h-[32px] shrink-0 rounded-full px-3 text-xs font-medium text-[#B3B3B3] hover:bg-[#282828] hover:text-[#E22134] focus-visible:outline-2 focus-visible:outline-[#E22134]"
                >
                  {t.settings.devicesTransferCancel}
                </button>
              </div>
              <div
                role="progressbar"
                aria-label={t.settings.devicesTransferProgress({ copied: job.copied, total: job.total })}
                aria-valuemin={0}
                aria-valuemax={job.total}
                aria-valuenow={job.copied}
                className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#333333]"
              >
                <span
                  className="block h-full bg-[#1DB954] transition-[width]"
                  style={{ width: `${job.total > 0 ? (job.copied / job.total) * 100 : 0}%` }}
                />
              </div>
            </>
          ) : (
            <>
              <p role="status" className={job.state === "error" ? "text-sm text-[#FFB4BC]" : "text-sm text-[#1DB954]"}>
                {job.state === "error"
                  ? job.error
                  : `${t.settings.devicesTransferDone({ copied: job.copied })}${
                      job.failed > 0 ? ` ${t.settings.devicesTransferFailed({ count: job.failed })}` : ""
                    }`}
              </p>
              {job.state === "done" && job.syncError && (
                <p
                  role="alert"
                  className="mt-2 rounded-lg border border-[#5A2B2F] bg-[#2A1417] px-3 py-2 text-sm leading-5 text-[#FFB4BC]"
                >
                  {job.syncError}
                </p>
              )}
              {job.state === "done" && job.settingsState === "pulled" && (
                <p role="status" className="mt-2 text-sm text-[#1DB954]">
                  {t.settings.devicesTransferSettingsPulled({ history: job.historyEntries ?? 0 })}
                </p>
              )}
              {job.state === "done" && job.settingsState === "not_staged" && (
                <p
                  role="alert"
                  className="mt-2 rounded-lg border border-[#5A4720] bg-[#2A2110] px-3 py-2 text-sm leading-5 text-[#FFCC80]"
                >
                  {t.settings.devicesTransferSettingsMissing}
                </p>
              )}
              {job.state === "done" && job.settingsState === "error" && (
                <p
                  role="alert"
                  className="mt-2 rounded-lg border border-[#5A2B2F] bg-[#2A1417] px-3 py-2 text-sm leading-5 text-[#FFB4BC]"
                >
                  {t.settings.devicesTransferSettingsFailed({
                    error: job.settingsError ?? "Unknown error",
                  })}
                </p>
              )}
              {job.state === "done" && adoptionError && (
                <p
                  role="alert"
                  className="mt-2 rounded-lg border border-[#5A2B2F] bg-[#2A1417] px-3 py-2 text-sm leading-5 text-[#FFB4BC]"
                >
                  {t.settings.devicesTransferSettingsFailed({ error: adoptionError })}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {adding ? (
        <div className="mt-3 flex flex-wrap items-start gap-2 rounded-lg bg-[#181818] p-3">
          <label className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="sr-only">{t.settings.devicesNamePlaceholder}</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t.settings.devicesNamePlaceholder}
              className="min-h-[40px] rounded-lg bg-[#282828] px-3 text-sm text-white placeholder:text-[#808080] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
            />
          </label>
          <label className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="sr-only">{t.settings.devicesUrlPlaceholder}</span>
            <input
              value={url}
              onChange={(event) => {
                setUrl(event.target.value);
                if (error) setError(null);
                if (saveError) setSaveError(null);
              }}
              placeholder={t.settings.devicesUrlPlaceholder}
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="min-h-[40px] rounded-lg bg-[#282828] px-3 text-sm text-white placeholder:text-[#808080] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
            />
          </label>
          <button
            type="button"
            disabled={busy || !devicesReady}
            onClick={() => void handleAdd()}
            className="min-h-[40px] rounded-full bg-[#1DB954] px-4 text-sm font-bold text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:scale-100"
          >
            {t.settings.devicesAdd}
          </button>
          <p className="basis-full text-xs text-[#B3B3B3]">{t.settings.devicesUrlHint}</p>
          {error && (
            <p role="alert" className="basis-full text-xs text-[#FFB4BC]">
              {error}
            </p>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setAdding(true)}
          className="mt-3 min-h-[40px] rounded-full bg-[#282828] px-4 text-sm font-medium text-white hover:bg-[#3A3A3A] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
        >
          {t.settings.devicesAdd}
        </button>
      )}
      {pendingCleartextUrl && (
        <ConfirmDialog
          title={t.settings.devicesTransferCleartextTitle}
          message={t.settings.devicesTransferCleartextWarning}
          confirmLabel={t.settings.devicesTransfer}
          cancelLabel={t.settings.serverCancel}
          tone="primary"
          onConfirm={confirmCleartextTransfer}
          onCancel={() => setPendingCleartextUrl(null)}
        />
      )}
    </section>
  );
}
