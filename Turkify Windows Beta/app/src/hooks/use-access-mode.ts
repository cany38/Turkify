"use client";

import { useEffect, useState } from "react";

import { hostAccessMode, type AccessMode } from "../lib/access-mode";

/**
 * Whether this browser is the host's own or a companion on the network.
 *
 * The first value comes from `location.hostname`, so the very first render is
 * already right and the download buttons never flash on the phone before
 * disappearing. The server confirms it afterwards, which also covers a proxy
 * or a hostname the client cannot judge on its own.
 */
export function useAccessMode(): { accessMode: AccessMode; downloadsEnabled: boolean; confirmed: boolean } {
  const [accessMode, setAccessMode] = useState<AccessMode>(() => {
    if (typeof window === "undefined") return "local";
    return hostAccessMode(window.location.hostname);
  });
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/server", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { accessMode?: string };
        if (cancelled) return;
        if (data.accessMode === "lan" || data.accessMode === "local") {
          setAccessMode(data.accessMode);
          setConfirmed(true);
        }
      } catch {
        // No answer: the hostname guess stands. Playback keeps working.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return { accessMode, downloadsEnabled: accessMode === "local", confirmed };
}
