"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AudioFormat } from "../lib/audio-format";
import type { CodecMigrationFailure } from "../lib/codec-migration";
import { useI18n } from "../components/locale-provider";

export interface CodecMigrationStatus {
  id: string;
  format: AudioFormat;
  state: "running" | "completed";
  total: number;
  completed: number;
  succeeded: number;
  skipped: number;
  failed: number;
  percent: number;
  currentTitle?: string;
  manualCount: number;
  failures: CodecMigrationFailure[];
}

async function readResponse(response: Response): Promise<CodecMigrationStatus | null> {
  const data = (await response.json()) as {
    job?: CodecMigrationStatus | null;
    error?: string;
  };
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data.job ?? null;
}

export function shouldApplyPollResponse(
  versionAtStart: number,
  currentVersion: number,
): boolean {
  return versionAtStart === currentVersion;
}

export interface CodecMigrationVersionTracker {
  beginPoll(): number;
  beginAction(): number;
  completeAction(): number;
  isCurrent(version: number): boolean;
}

/**
 * Monotonic request versions for the migration poll/action race.
 *
 * A poll captures a version when it starts. Starting an action invalidates
 * polls already in flight, and completing it invalidates polls that started
 * while the action was running. A poll started after the action result keeps
 * the current version and may apply the fresh server status.
 */
export function createCodecMigrationVersionTracker(): CodecMigrationVersionTracker {
  let currentVersion = 0;
  return {
    beginPoll: () => ++currentVersion,
    beginAction: () => ++currentVersion,
    completeAction: () => ++currentVersion,
    isCurrent: (version) => shouldApplyPollResponse(version, currentVersion),
  };
}

export function useCodecMigration() {
  const { t } = useI18n();
  const [status, setStatus] = useState<CodecMigrationStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Polls and actions share one monotonic version. A response is applied only
  // if no newer poll/action started or completed while it was in flight.
  const [versions] = useState(createCodecMigrationVersionTracker);
  const requestErrorRef = useRef(false);

  const fetchStatus = useCallback(async (): Promise<CodecMigrationStatus | null> => {
    const response = await fetch("/api/codec-migration", { cache: "no-store" });
    const data = (await response.json()) as {
      job?: CodecMigrationStatus | null;
    };
    if (!response.ok) throw new Error(t.settings.migrationStatusFailed);
    return data.job ?? null;
  }, [t]);

  const loadStatus = useCallback(
    async (version: number): Promise<CodecMigrationStatus | null> => {
      const next = await fetchStatus();
      if (!versions.isCurrent(version)) return next;
      setStatus(next);
      return next;
    },
    [fetchStatus, versions],
  );

  const refresh = useCallback(async (): Promise<CodecMigrationStatus | null> => {
    return loadStatus(versions.beginPoll());
  }, [loadStatus, versions]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const version = versions.beginPoll();
      let next: CodecMigrationStatus | null = null;
      try {
        next = await loadStatus(version);
        // A later poll clears only poll errors; an action error stays until
        // the next action. A poll overlapping an action is stale.
        if (!stopped && versions.isCurrent(version) && !requestErrorRef.current) setError(null);
      } catch {
        if (!stopped && versions.isCurrent(version) && !requestErrorRef.current) {
          setError(t.settings.migrationStatusFailed);
        }
      }
      if (!stopped) timer = setTimeout(poll, next?.state === "running" ? 900 : 4_000);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [loadStatus, t, versions]);

  const request = useCallback(
    async (body: Record<string, string>): Promise<boolean> => {
      if (busy) return false;
      versions.beginAction();
      requestErrorRef.current = false;
      setBusy(true);
      setError(null);
      try {
        const response = await fetch("/api/codec-migration", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = (await response.json()) as {
          job?: CodecMigrationStatus | null;
        };
        if (!response.ok) throw new Error(t.settings.migrationStartFailed);
        versions.completeAction();
        setStatus(data.job ?? null);
        return true;
      } catch {
        versions.completeAction();
        requestErrorRef.current = true;
        setError(t.settings.migrationStartFailed);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy, t, versions],
  );

  const start = useCallback(
    (format: AudioFormat) => request({ action: "start", format }),
    [request],
  );
  const retry = useCallback(
    (id: string) => request({ action: "retry", id }),
    [request],
  );
  const dismiss = useCallback((id: string) => request({ action: "dismiss", id }), [request]);

  return { status, busy, error, start, retry, refresh, dismiss };
}
