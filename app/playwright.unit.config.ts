import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  testMatch: "smart-queue.spec.ts",
  workers: 1,
});
