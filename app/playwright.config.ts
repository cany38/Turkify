import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  workers: 1,
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:3403",
  },
  projects: [
    // Windows'taki `unit` projesiyle parite. iOS'ta `share-gateway.spec.ts`
    // yok, bu yuzden `unit-isolated` eklenmedi. pwa.spec.ts bir tarayici
    // testidir ama `.e2e` adini tasimadigi icin `unit` icinde kosar;
    // webServer yine de ayakta kalir.
    { name: "unit", testMatch: /(?<!\.e2e)\.spec\.ts$/ },
  ],
  webServer: {
    command: "node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port 3403",
    url: "http://127.0.0.1:3403/pwa",
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
