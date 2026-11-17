import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  workers: 1,
  reporter: "line",
  projects: [
    // share-gateway.spec.ts points the data folder at a throwaway one, which
    // only works in a worker that has not loaded the Musics path yet; in the
    // shared unit worker an earlier spec had, so it failed depending on order.
    { name: "unit", testMatch: /(?<!\.e2e)\.spec\.ts$/, testIgnore: /share-gateway\.spec\.ts$/ },
    { name: "unit-isolated", testMatch: /share-gateway\.spec\.ts$/ },
    // `.e2e.spec.ts` dosyalari calisan bir dev sunucusuna karsi kosar; asagidaki
    // `webServer` onu kendisi baslatir (zaten acik bir sunucu varsa onu kullanir).
    { name: "e2e", testMatch: /\.e2e\.spec\.ts$/ },
  ],
  webServer: {
    command: "npm run dev",
    url: "http://localhost:3402",
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
