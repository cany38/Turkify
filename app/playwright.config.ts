import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  workers: 1,
  reporter: "list",
  projects: [
    // share-gateway.spec.ts bu kopyada yok; tek `unit` projesi tum .spec.ts
    // dosyalarini kapsar. `.spec.mjs` dosyalari `npm run test:unit` ile
    // node --test uzerinden kosar.
    { name: "unit", testMatch: /(?<!\.e2e)\.spec\.ts$/ },
    // `.e2e.spec.ts` dosyalari calisan bir dev sunucusuna karsi kosar; asagidaki
    // `webServer` onu kendisi baslatir (zaten acik bir sunucu varsa onu kullanir).
    { name: "e2e", testMatch: /\.e2e\.spec\.ts$/ },
  ],
  webServer: {
    command: "npm run dev",
    url: "http://localhost:3405",
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
