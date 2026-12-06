import { expect, test } from "@playwright/test";

import {
  REMIX_SINGLE_SHOT_MAX_BYTES,
  REMIX_UPLOAD_CHUNK_BYTES,
  chunkPlan,
  remixFileName,
} from "../src/lib/remix-export";

test("kucuk dosya tek parcadir", () => {
  expect(chunkPlan(1024)).toEqual([{ index: 0, start: 0, end: 1024 }]);
});

test("tam bolunen dosya esit parcalara ayrilir", () => {
  const plan = chunkPlan(8 * 1024 * 1024, 4 * 1024 * 1024);
  expect(plan).toEqual([
    { index: 0, start: 0, end: 4 * 1024 * 1024 },
    { index: 1, start: 4 * 1024 * 1024, end: 8 * 1024 * 1024 },
  ]);
});

test("kalanli dosya bitisik ve eksiksiz bolunur", () => {
  const total = 10 * 1024 * 1024 + 17;
  const plan = chunkPlan(total, 4 * 1024 * 1024);
  expect(plan.length).toBe(3);
  expect(plan[0]).toEqual({ index: 0, start: 0, end: 4 * 1024 * 1024 });
  expect(plan[plan.length - 1]?.end).toBe(total);
  for (let i = 1; i < plan.length; i += 1) {
    expect(plan[i]?.start).toBe(plan[i - 1]?.end);
    expect(plan[i]?.index).toBe(i);
  }
});

test("bos ve gecersiz giris parca uretmez", () => {
  expect(chunkPlan(0)).toEqual([]);
  expect(chunkPlan(-5)).toEqual([]);
  expect(chunkPlan(Number.NaN)).toEqual([]);
  expect(chunkPlan(Number.POSITIVE_INFINITY)).toEqual([]);
});

test("pozitif kesirli parca boyutu sifir uzunluklu sonsuz donguye girmez", () => {
  expect(chunkPlan(3, 0.5)).toEqual([
    { index: 0, start: 0, end: 1 },
    { index: 1, start: 1, end: 2 },
    { index: 2, start: 2, end: 3 },
  ]);
});

test("30MB wav 4MB parcalarla 10MiB kesintisine takilmaz", () => {
  const plan = chunkPlan(30 * 1024 * 1024);
  expect(plan.length).toBe(8);
  for (const chunk of plan) {
    expect(chunk.end - chunk.start).toBeLessThanOrEqual(REMIX_UPLOAD_CHUNK_BYTES);
  }
  expect(plan[plan.length - 1]?.end).toBe(30 * 1024 * 1024);
});

test("parca boyutu tek seferlik esigin altinda kalir", () => {
  // Tek istek ~10 MiB'de kesildigi icin esik guvenli tarafta durur.
  expect(REMIX_SINGLE_SHOT_MAX_BYTES).toBeLessThan(10 * 1024 * 1024);
  expect(REMIX_UPLOAD_CHUNK_BYTES).toBeLessThanOrEqual(REMIX_SINGLE_SHOT_MAX_BYTES);
});

test("wav ve mp3 ayni govdeyi paylasir", () => {
  const settings = { speed: 0.8, reverb: 0.2, bass: 0.1 };
  const wav = remixFileName("Parca", "Sanatci", settings, "wav");
  const mp3 = remixFileName("Parca", "Sanatci", settings, "mp3");
  expect(wav.endsWith(".wav")).toBe(true);
  expect(mp3.endsWith(".mp3")).toBe(true);
  expect(mp3.slice(0, mp3.length - 4)).toBe(wav.slice(0, wav.length - 4));
});

test("aac .m4a uzantisi alir, govde aynidir", () => {
  const settings = { speed: 1, reverb: 0, bass: 0 };
  const wav = remixFileName("Parca", "Sanatci", settings, "wav");
  const aac = remixFileName("Parca", "Sanatci", settings, "aac");
  expect(aac.endsWith(".m4a")).toBe(true);
  expect(aac.slice(0, aac.length - 4)).toBe(wav.slice(0, wav.length - 4));
});
