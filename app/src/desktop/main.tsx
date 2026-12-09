import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "../app/globals.css";
import { AccessGate } from "../components/access-gate";
import { LocaleProvider } from "../components/locale-provider";
import { TurkifyApp } from "../components/turkify-app";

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
