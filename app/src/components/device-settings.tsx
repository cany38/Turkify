"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "./locale-provider";
import { TransferExport } from "./transfer-export";
import { parsePairingUrl, type DeviceStatus } from "../lib/devices";

/**
 * Settings, just above the Server section: which computers run Turkify, which
 * one is the main device, and whether each is up.
 *
 * Switching device navigates to that server. It moves no data - each device
 * keeps its own library - so the wording promises only what happens.
 */
interface TransferJob {
  deviceUrl: string;
  state: "running" | "done" | "error" | "cancelled";
  total: number;
  copied: number;
  failed: number;
  currentFile: string | null;
  error: string | null;
}

export function DeviceSettings() {
  const { t } = useI18n();
  const [devices, setDevices] = useState<DeviceStatus[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<TransferJob | null>(null);
  const liveRef = useRef(true);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/devices", { cache: "no-store" });
      if (!response.ok) return;
      const data = (await response.json()) as { devices?: DeviceStatus[] };
      if (liveRef.current) setDevices(data.devices ?? []);
    } catch {
      // A failed poll leaves the last known list on screen rather than blanking it.
    }
    try {
      const response = await fetch("/api/transfer", { cache: "no-store" });
      if (!response.ok) return;
      const data = (await response.json()) as { job?: TransferJob | null };
      if (liveRef.current) setJob(data.job ?? null);
    } catch {
      // Progress is a nicety; losing a poll must not disturb the list.
    }
  }, []);

  const startTransfer = useCallback(async (deviceUrl: string) => {
    setBusy(true);
    try {
      const response = await fetch("/api/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: deviceUrl }),
      });
      const data = (await response.json()) as { job?: TransferJob; error?: string };
      if (!liveRef.current) return;
      if (data.job) setJob(data.job);
      if (data.error) setError(data.error);
    } catch {
      // Nothing started; the next poll shows the truth.
    } finally {
      if (liveRef.current) setBusy(false);
    }
  }, []);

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
      try {
        const response = await fetch("/api/devices", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(next),
        });
        if (!response.ok) return;
        const data = (await response.json()) as { devices?: DeviceStatus[] };
        if (liveRef.current) setDevices(data.devices ?? []);
      } catch {
        // Leave the list as it was; the next poll will correct it.
      } finally {
        if (liveRef.current) setBusy(false);
      }
    },
    [],
  );

  const currentList = devices ?? [];
  const mainUrl = currentList.find((d) => d.main)?.url ?? "";

  const handleAdd = useCallback(async () => {
    const parsed = parsePairingUrl(url);
    if (!parsed) {
      setError(t.settings.devicesInvalidUrl);
      return;
    }
    setError(null);
    const trimmed = name.trim();
    await save({
      devices: [
        ...currentList.map((d) => ({ id: d.id, name: d.name, url: d.url })),
        {
          id: parsed.url.replace(/[^A-Za-z0-9]/g, "-").slice(0, 64),
          name: trimmed || parsed.url.replace(/^https?:\/\//, ""),
          url: parsed.url,
          ...(parsed.token ? { token: parsed.token } : {}),
        },
      ],
      mainUrl,
    });
    setName("");
    setUrl("");
    setAdding(false);
  }, [url, name, currentList, mainUrl, save, t]);

  const handleRemove = useCallback(
    async (id: string) => {
      const kept = currentList.filter((d) => d.id !== id);
      await save({
        devices: kept.map((d) => ({ id: d.id, name: d.name, url: d.url })),
        mainUrl: kept.some((d) => d.url === mainUrl) ? mainUrl : "",
      });
    },
    [currentList, mainUrl, save],
  );

  const handleSetMain = useCallback(
    async (deviceUrl: string) => {
      await save({
        devices: currentList.map((d) => ({ id: d.id, name: d.name, url: d.url })),
        mainUrl: deviceUrl,
      });
    },
    [currentList, save],
  );

  return (
    <section aria-labelledby="devices-title" className="mt-8">
      <h2 id="devices-title" className="text-xl font-bold sm:text-2xl">
        {t.settings.devicesTitle}
      </h2>
      <p className="mt-1 text-sm text-[#B3B3B3]">{t.settings.devicesDescription}</p>

      <ul className="mt-4 flex flex-col gap-2">
        {currentList.map((device) => {
          const offline = device.status === "offline";
          const here = device.status === "self";
          return (
            <li
              key={device.id}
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
                  {device.main && (
                    <span className="ml-2 rounded-full bg-[#1DB954] px-2 py-0.5 text-[10px] font-extrabold text-black">
                      {t.settings.devicesMainBadge}
                    </span>
                  )}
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
                <a
                  href={offline ? undefined : device.url}
                  aria-disabled={offline}
                  title={offline ? t.settings.devicesOfflineHint : t.settings.devicesSwitch}
                  className={`min-h-[36px] rounded-full px-4 py-2 text-xs font-bold ${
                    offline
                      ? "cursor-default bg-[#3A3A3A] text-[#808080]"
                      : "bg-[#1DB954] text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                  }`}
                  onClick={(event) => {
                    if (offline) event.preventDefault();
                  }}
                >
                  {t.settings.devicesSwitch}
                </a>
              )}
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
              {!device.main && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSetMain(device.url)}
                  className="min-h-[36px] rounded-full px-3 py-2 text-xs font-medium text-[#B3B3B3] hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                >
                  {t.settings.devicesSetMain}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRemove(device.id)}
                aria-label={`${t.settings.devicesRemove}: ${device.name}`}
                className="min-h-[36px] rounded-full px-3 py-2 text-xs font-medium text-[#B3B3B3] hover:bg-[#282828] hover:text-[#E22134] focus-visible:outline-2 focus-visible:outline-[#E22134]"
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

      {job && job.state !== "cancelled" && (
        <div className="mt-3 rounded-lg bg-[#181818] px-4 py-3">
          {job.state === "running" ? (
            <>
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-white">
                  {t.settings.devicesTransferProgress({ copied: job.copied, total: job.total })}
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
            <p role="status" className={job.state === "error" ? "text-sm text-[#FFB4BC]" : "text-sm text-[#1DB954]"}>
              {job.state === "error"
                ? job.error
                : `${t.settings.devicesTransferDone({ copied: job.copied })}${
                    job.failed > 0 ? ` ${t.settings.devicesTransferFailed({ count: job.failed })}` : ""
                  }`}
            </p>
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
            disabled={busy}
            onClick={() => void handleAdd()}
            className="min-h-[40px] rounded-full bg-[#1DB954] px-4 text-sm font-bold text-black hover:scale-105 focus-visible:outline-2 focus-visible:outline-[#1DB954]"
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

      <TransferExport />
    </section>
  );
}
