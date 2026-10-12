"use client";

import { useEffect } from "react";

/** Sent by the device list when it starts a transfer, so the watch speeds up at once. */
export const TRANSFER_STARTED_EVENT = "turkify-transfer-started";

const RUNNING_POLL_MS = 2_000;
const IDLE_POLL_MS = 10_000;

interface WatchedJob {
  id?: unknown;
  state?: unknown;
  copied?: unknown;
}

/**
 * Tells the library to re-read itself while a device transfer runs and once
 * more when it settles, wherever the user is in the app.
 *
 * This used to live in the device list, which exists only on the Settings
 * screen. Leave Settings during a long transfer - to listen to music, say -
 * and nothing re-read the library: the songs that arrived stayed hidden, the
 * likes and lists merged on the server were never picked up, and the page's
 * next save pushed its pre-merge state straight back over them.
 *
 * One announcement per poll that brought new tracks, plus a final one when
 * the job settles, because the closing pass merges likes, lists and settings
 * after the last file lands. `mark` is the copied count while running and -1
 * once settled, so a finished job announces exactly once.
 */
export function useTransferWatch(): void {
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let announced: { id: string; mark: number } | null = null;

    const announce = (job: WatchedJob | null | undefined): boolean => {
      if (!job || typeof job.id !== "string" || !job.id) return false;
      const running = job.state === "running";
      const mark = running ? (typeof job.copied === "number" ? job.copied : 0) : -1;
      const seen = announced && announced.id === job.id ? announced.mark : undefined;
      if (seen !== mark) {
        announced = { id: job.id, mark };
        // A job first seen with nothing copied has nothing to show yet.
        if (!(seen === undefined && mark === 0)) {
          window.dispatchEvent(new CustomEvent("turkify-library-updated"));
        }
      }
      return running;
    };

    // One poll at a time: a start event arriving mid-poll asks for another
    // right after, instead of starting a second timer chain.
    let inFlight = false;
    let again = false;
    const poll = async () => {
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      window.clearTimeout(timer);
      let running = false;
      try {
        const response = await fetch("/api/transfer", { cache: "no-store" });
        if (response.ok) {
          const data = (await response.json()) as { job?: WatchedJob | null };
          running = announce(data.job);
        }
      } catch {
        // A missed poll is caught up by the next one.
      } finally {
        inFlight = false;
      }
      if (disposed) return;
      if (again) {
        again = false;
        void poll();
        return;
      }
      timer = window.setTimeout(() => void poll(), running ? RUNNING_POLL_MS : IDLE_POLL_MS);
    };

    const started = () => void poll();
    window.addEventListener(TRANSFER_STARTED_EVENT, started);
    timer = window.setTimeout(() => void poll(), 0);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      window.removeEventListener(TRANSFER_STARTED_EVENT, started);
    };
  }, []);
}
