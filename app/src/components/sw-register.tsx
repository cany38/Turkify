"use client";

import { useEffect } from "react";

/** Registers the service worker; needed for the installable app (PWA). */
export function SwRegister() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    let registration: ServiceWorkerRegistration | null = null;
    navigator.serviceWorker
      .register("/sw.js", { scope: "/pwa" })
      .then((value) => {
        registration = value;
      })
      .catch((error) => {
        // A failed registration keeps the app running in a plain tab, but the
        // reason still belongs in the console.
        console.warn("Service worker registration failed", error);
      });

    // A tab left open for days would otherwise keep running the old worker.
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      registration?.update().catch(() => {
        // Offline or the server is unreachable; the next visit tries again.
      });
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);
  return null;
}
