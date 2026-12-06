import { defineConfig } from "@playwright/test";
import path from "node:path";

const testPort = process.env.TURKIFY_TEST_PORT ?? "3402";
const testUrl = `http://localhost:${testPort}`;
const testDataDir = path.resolve(__dirname, ".test-data");
// Keep E2E targets on the server this config starts; never silently reuse an
// unrelated app on a stale port.
process.env.TURKIFY_TEST_URL ??= testUrl;
process.env.TURKIFY_E2E_URL ??= testUrl;
process.env.NEXT_PUBLIC_TURKIFY_ACCESS_GATE_TEST = "1";
process.env.TURKIFY_ACCESS_GATE_URL = `http://localhost:${testPort}/?access-gate-e2e=1`;

export default defineConfig({
  testDir: "tests",
  workers: 1,
  reporter: "line",
  use: { baseURL: testUrl },
  projects: [
    // share-gateway.spec.ts points the data folder at a throwaway one, which
    // only works in a worker that has not loaded the Musics path yet; in the
    // shared unit worker an earlier spec had, so it failed depending on order.
    { name: "unit", testMatch: /(?<!\.e2e)\.spec\.ts$/, testIgnore: [/share-gateway\.spec\.ts$/, /wrapped-ui\.spec\.ts$/] },
    { name: "unit-isolated", testMatch: /share-gateway\.spec\.ts$/ },
    { name: "wrapped", testMatch: /wrapped\.spec\.mjs$/ },
    // `.e2e.spec.ts` dosyalari calisan bir dev sunucusuna karsi kosar; asagidaki
    // `webServer` onu kendisi baslatir. Baska bir uygulamanin portunu sessizce
    // kullanmamak icin mevcut sunucuya baglanilmaz; TURKIFY_TEST_PORT benzersiz
    // secilmeli.
    { name: "e2e", testMatch: /(\.e2e\.spec\.ts|wrapped-ui\.spec\.ts)$/ },
  ],
  webServer: {
    command: `npx next dev --webpack --hostname 127.0.0.1 --port ${testPort}`,
    url: testUrl,
    reuseExistingServer: false,
    timeout: 120_000,
    env: { ...process.env, TURKIFY_DATA_DIR: testDataDir, TURKIFY_LAN_TOKEN: "", TURKIFY_HOST_TOKEN: "" },
  },
});
