import { expect, test } from "@playwright/test";
import {
  beginPlaybackResolve,
  isPlaybackResolving,
  resetPlaybackPriority,
  waitForIdlePlayback,
} from "../src/lib/playback-priority";

/**
 * Kodek rozeti yoklamasi ile calma cozumlemesi ayni kaynagi (yt-dlp)
 * kullaniyor. Kapi kapanmazsa rozet yoklamasi sesi bekletir; acilmazsa
 * rozetler bir daha hic dolmaz. Iki uc da bozuk, testler ikisini de tutuyor.
 */

test.beforeEach(() => resetPlaybackPriority());
test.afterEach(() => resetPlaybackPriority());

test("cozumleme yokken bekleme aninda gecer", async () => {
  expect(isPlaybackResolving()).toBe(false);
  let passed = false;
  await waitForIdlePlayback().then(() => {
    passed = true;
  });
  expect(passed).toBe(true);
});

test("cozumleme suresince bekletir, bitince birakir", async () => {
  const release = beginPlaybackResolve();
  expect(isPlaybackResolving()).toBe(true);

  let passed = false;
  const waiting = waitForIdlePlayback().then(() => {
    passed = true;
  });
  // Mikro gorevler islensin: yine de gecmemeli.
  await Promise.resolve();
  expect(passed).toBe(false);

  release();
  await waiting;
  expect(passed).toBe(true);
  expect(isPlaybackResolving()).toBe(false);
});

test("hizli tiklamada ic ice cozumlemeler: hepsi bitmeden acilmaz", async () => {
  const first = beginPlaybackResolve();
  const second = beginPlaybackResolve();
  let passed = false;
  const waiting = waitForIdlePlayback().then(() => {
    passed = true;
  });

  first();
  await Promise.resolve();
  // Biri bitti ama digeri surüyor; kapi hala kapali.
  expect(passed).toBe(false);
  expect(isPlaybackResolving()).toBe(true);

  second();
  await waiting;
  expect(passed).toBe(true);
});

test("ayni birakma iki kez cagrilirsa sayac bozulmaz", async () => {
  const first = beginPlaybackResolve();
  const second = beginPlaybackResolve();
  first();
  first(); // yanlislikla tekrar: ikinci cozumlemeyi dusurmemeli
  expect(isPlaybackResolving()).toBe(true);
  second();
  expect(isPlaybackResolving()).toBe(false);
});

test("zaman asimi kapiyi acar: sizan bir cozumleme rozetleri sonsuza kadar durdurmaz", async () => {
  // Birakilmayan bir cozumleme; gercekte olmamali ama olursa kilitlenmemeli.
  beginPlaybackResolve();
  const started = Date.now();
  await waitForIdlePlayback(120);
  expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  // Sayac hala dolu: kapi yalnizca bu bekleyeni birakti, durum yalan soylemiyor.
  expect(isPlaybackResolving()).toBe(true);
});
