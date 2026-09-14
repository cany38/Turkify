"use client";

import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "./confirm-dialog";
import { useI18n } from "./locale-provider";
import type { Messages } from "../lib/i18n";

interface ServerInfo {
  running: boolean;
  url: string;
  uptimeSeconds: number;
  version: string;
}

function formatUptime(totalSeconds: number, t: Messages["settings"]): string {
  if (totalSeconds < 60) return t.serverJustNow;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return t.serverUptimeMinutes({ count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t.serverUptimeHours({ count: hours });
  return t.serverUptimeDays({ count: Math.floor(hours / 24) });
}

/**
 * Bottom of Settings: server status. The Launcher starts windowless; the
 * user sees here whether it runs and can stop it.
 */
export function ServerSettings() {
  const { t } = useI18n();
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [stopped, setStopped] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/server", { cache: "no-store" });
      if (!response.ok) return;
      const data = (await response.json()) as ServerInfo;
      if (data.running) {
        setInfo(data);
        setStopped(false);
      }
    } catch {
      // Unreachable means pass silently: an open page implies the server is up.
    }
  }, []);

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), 15000);
    return () => clearInterval(id);
  }, [refresh]);

  const handleStop = useCallback(async () => {
    setConfirmStop(false);
    setStopping(true);
    try {
      await fetch("/api/server/stop", { method: "POST" });
    } catch {
      // No answer may still mean a dead server; the section below shows it.
    }
    setInfo(null);
    setStopped(true);
    setStopping(false);
  }, []);

  const running = info !== null && !stopped;

  return (
    <section aria-labelledby="settings-server-title">
      <h2 id="settings-server-title" className="text-xl font-bold sm:text-2xl">
        {t.settings.serverTitle}
      </h2>
      <p className="mt-2 max-w-2xl text-[15px] text-[#B3B3B3]">
        {t.settings.serverDescription}
      </p>
      <div className="mt-4 flex max-w-2xl flex-wrap items-center justify-between gap-3 rounded-lg bg-[#181818] px-4 py-3">
        <span className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className={`h-2.5 w-2.5 shrink-0 rounded-full ${running ? "bg-[#1DB954]" : "bg-[#E22134]"}`}
          />
          <span className="flex min-w-0 flex-col">
            <span className={`text-[15px] font-medium ${running ? "text-[#1DB954]" : "text-[#B3B3B3]"}`}>
              {running ? t.settings.serverRunning : stopped ? t.settings.serverStopped : t.settings.serverUnreachable}
            </span>
            {info && (
              <span className="truncate text-sm text-[#B3B3B3]">
                {t.settings.serverAddress}: {info.url} • {t.settings.serverUptime}:{" "}
                {formatUptime(info.uptimeSeconds, t.settings)} •{" "}
                {t.settings.serverVersion({ version: info.version })}
              </span>
            )}
          </span>
        </span>
        <button
          type="button"
          disabled={!running || stopping}
          onClick={() => setConfirmStop(true)}
          className="flex min-h-[44px] items-center justify-center rounded-full bg-[#282828] px-5 text-sm font-bold text-white transition-colors hover:bg-[#E22134] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E22134] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-[#282828]"
        >
          {stopping ? t.settings.serverStopping : t.settings.serverStop}
        </button>
      </div>

      {confirmStop && (
        <ConfirmDialog
          title={t.settings.serverStopTitle}
          message={t.settings.serverStopMessage}
          confirmLabel={t.settings.serverStopConfirm}
          cancelLabel={t.settings.serverCancel}
          onConfirm={() => void handleStop()}
          onCancel={() => setConfirmStop(false)}
        />
      )}
    </section>
  );
}
