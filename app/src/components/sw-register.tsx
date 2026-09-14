"use client";

import { useEffect } from "react";

/** Registers the service worker; needed for the installable app (PWA). */
export function SwRegister() {
  useEffect(() => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js", { scope: "/pwa" }).catch(() => {
        // A failed registration keeps the app running in a plain tab.
      });
    }
  }, []);
  return null;
}
