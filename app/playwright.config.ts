import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  workers: 1,
  reporter: "list",
  projects: [
    // share-gateway.spec.ts bu kopyada yok; tek `unit` projesi tum .spec.ts
    // dosyalarini kapsar.
    { name: "unit", testMatch: /(?<!\.e2e)\.spec\.ts$/ },
  ],
});
