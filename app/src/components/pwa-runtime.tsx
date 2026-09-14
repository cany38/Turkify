"use client";

import { useEffect, useState, type ReactNode } from "react";
import { createPwaRuntimeFetch } from "../lib/pwa-local-api";

export function PwaRuntime({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const httpFetch = window.fetch.bind(window);
    window.fetch = createPwaRuntimeFetch(httpFetch);
    void navigator.storage?.persist?.().catch(() => false);
    queueMicrotask(() => {
      if (!cancelled) setReady(true);
    });
    return () => {
      cancelled = true;
      window.fetch = httpFetch;
    };
  }, []);

  if (!ready) {
    return (
      <main className="grid min-h-dvh place-items-center bg-[#121212] text-sm text-[#B3B3B3]">
        Turkify hazırlanıyor…
      </main>
    );
  }

  return children;
}
