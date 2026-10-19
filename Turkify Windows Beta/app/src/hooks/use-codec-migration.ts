"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AudioFormat } from "../lib/audio-format";
import type { CodecMigrationFailure } from "../lib/codec-migration";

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

export function useCodecMigration() {
  const [status, setStatus] = useState<CodecMigrationStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Polling must not wipe an action error or overwrite fresher status: a
  // refresh already in flight when request() runs carries stale data.
  const requestSeqRef = useRef(0);
  const requestErrorRef = useRef(false);

  const refresh = useCallback(async (): Promise<CodecMigrationStatus | null> => {
    const seqAtStart = requestSeqRef.current;
    const response = await fetch("/api/codec-migration", { cache: "no-store" });
    const next = await readResponse(response);
    if (seqAtStart !== requestSeqRef.current) return next;
    setStatus(next);
    return next;
  }, []);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const seqAtStart = requestSeqRef.current;
      let next: CodecMigrationStatus | null = null;
      try {
        next = await refresh();
        // A later poll clears only poll errors; an action error stays until
        // the next action. A refresh overlapping request() is stale.
        if (!stopped && seqAtStart === requestSeqRef.current && !requestErrorRef.current) setError(null);
      } catch (pollError) {
        if (!stopped && seqAtStart === requestSeqRef.current && !requestErrorRef.current) {
          setError(pollError instanceof Error ? pollError.message : "Durum alınamadı.");
        }
      }
      if (!stopped) timer = setTimeout(poll, next?.state === "running" ? 900 : 4_000);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [refresh]);

  const request = useCallback(
    async (body: Record<string, string>): Promise<boolean> => {
      if (busy) return false;
      requestSeqRef.current += 1;
      requestErrorRef.current = false;
      setBusy(true);
      setError(null);
      try {
        const response = await fetch("/api/codec-migration", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        setStatus(await readResponse(response));
        return true;
      } catch (requestError) {
        requestErrorRef.current = true;
        setError(
          requestError instanceof Error ? requestError.message : "İşlem başlatılamadı.",
        );
        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy],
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
