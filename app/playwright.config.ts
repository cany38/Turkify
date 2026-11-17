import { defineConfig } from "@playwright/test";

/**
 * Testler iki gruba ayrilir:
 *
 * - `unit`: saf mantik testleri, tarayici ya da sunucu gerektirmez, saniyeler surer.
 * - `e2e`: `.e2e.spec.ts` uzantililar; calisan bir dev sunucusu ister
 *   (varsayilan `http://localhost:3400`).
 *
 * Ayrim dosya adindan geliyor, boylece yeni yazilan her test kendiliginden
 * dogru gruba dusuyor. Onceden yapilandirma dosyasi yoktu ve script'ler dosya
 * adlarini tek tek sayiyordu; yeni testler hicbir script'e girmedigi icin
 * kimse tarafindan calistirilmiyordu.
 *
 * `workers: 1`: indirme ve dosya sistemi testleri ayni klasoru kullaniyor,
 * paralel kosum birbirlerinin dosyalarini siliyor.
 */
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
    { name: "e2e", testMatch: /\.e2e\.spec\.ts$/ },
  ],
  // `.e2e.spec.ts` dosyalari calisan bir dev sunucusuna karsi kosar; asagidaki
  // `webServer` onu kendisi baslatir (zaten acik bir sunucu varsa onu kullanir).
  webServer: {
    command: "npm run dev",
    url: "http://localhost:3400",
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
