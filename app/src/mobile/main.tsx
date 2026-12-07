import { registerPlugin } from "@capacitor/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "../app/globals.css";
import { AccessGate } from "../components/access-gate";
import { LocaleProvider } from "../components/locale-provider";
import { TurkifyApp } from "../components/turkify-app";
import {
  createRuntimeFetch,
  type NativeRuntimeBridge,
  type NativeRuntimeRequest,
  type NativeRuntimeResponse,
} from "./bootstrap";
import { syncSystemInsets } from "./system-insets";

interface TurkifyNativePlugin {
  request(request: NativeRuntimeRequest): Promise<NativeRuntimeResponse>;
}

declare global {
  interface Window {
    /** Read by the update card; the native updater lives behind /api/update. */
    __TURKIFY_APP__?: { shell: string; version: string | null; mode: string | null };
  }
}

const plugin = registerPlugin<TurkifyNativePlugin>("Turkify");
const nativeBridge: NativeRuntimeBridge = {
  request: (request) => plugin.request(request),
};

// The update card reads this marker instead of guessing from the user agent.
// The packaged Android app has a native updater route behind /api/update/*.
window.__TURKIFY_APP__ = { shell: "tauri", version: null, mode: "android" };

globalThis.fetch = createRuntimeFetch(
  "android",
  globalThis.fetch.bind(globalThis),
  nativeBridge,
);

// Keeps the bottom menu and player clear of a three-button navigation bar.
syncSystemInsets();

const root = document.getElementById("root");
if (!root) throw new Error("Turkify root element is missing.");

createRoot(root).render(
  <StrictMode>
    <LocaleProvider>
      <AccessGate>
        <TurkifyApp />
      </AccessGate>
    </LocaleProvider>
  </StrictMode>,
);
