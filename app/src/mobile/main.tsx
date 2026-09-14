import { registerPlugin } from "@capacitor/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "../app/globals.css";
import { LocaleProvider } from "../components/locale-provider";
import { TurkifyApp } from "../components/turkify-app";
import {
  createRuntimeFetch,
  type NativeRuntimeBridge,
  type NativeRuntimeRequest,
  type NativeRuntimeResponse,
} from "./bootstrap";

interface TurkifyNativePlugin {
  request(request: NativeRuntimeRequest): Promise<NativeRuntimeResponse>;
}

const plugin = registerPlugin<TurkifyNativePlugin>("Turkify");
const nativeBridge: NativeRuntimeBridge = {
  request: (request) => plugin.request(request),
};

globalThis.fetch = createRuntimeFetch(
  "android",
  globalThis.fetch.bind(globalThis),
  nativeBridge,
);

const root = document.getElementById("root");
if (!root) throw new Error("Turkify root element is missing.");

createRoot(root).render(
  <StrictMode>
    <LocaleProvider>
      <TurkifyApp />
    </LocaleProvider>
  </StrictMode>,
);
