import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  testMatch: "format-link-bitrate.e2e.spec.ts",
  workers: 1,
  reporter: "line",
  use: {
    baseURL: "http://localhost:3410",
    headless: true,
    viewport: { width: 1280, height: 900 },
    actionTimeout: 20_000,
    navigationTimeout: 60_000,
  },
});
