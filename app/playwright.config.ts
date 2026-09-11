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
    { name: "unit", testMatch: /(?<!\.e2e)\.spec\.ts$/ },
    { name: "e2e", testMatch: /\.e2e\.spec\.ts$/ },
  ],
});
