import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";

const sourcePath = path.join(__dirname, "../src/lib/pwa-audio-store.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const compiled = transpileModule(source, {
  compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2020 },
}).outputText;

async function loadStore(page: import("@playwright/test").Page) {
  await page.goto("/icon-192.png");
  await page.evaluate((code) => {
    const module = { exports: {} as Record<string, unknown> };
    new Function("exports", "module", code)(module.exports, module);
    (window as unknown as { __pwaAudioStore: unknown }).__pwaAudioStore = module.exports;
  }, compiled);
  await page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase("turkify_pwa_audio");
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("delete blocked"));
    });
  });
}

test("concurrent case-variant saves never create duplicate logical names", async ({ page, context }) => {
  const otherPage = await context.newPage();
  await loadStore(page);
  await loadStore(otherPage);

  const save = (target: import("@playwright/test").Page, name: string) =>
    target.evaluate(async (fileName) => {
      const store = (window as unknown as {
        __pwaAudioStore: {
          savePwaTrack: (name: string, blob: Blob) => Promise<{ fileName: string }>;
        };
      }).__pwaAudioStore;
      const blob = new Blob([new Uint8Array(8)], { type: "audio/mpeg" });
      const record = await store.savePwaTrack(fileName, blob);
      return record.fileName;
    }, name);

  const saved = await Promise.all([
    save(page, "Song.mp3"),
    save(otherPage, "song.mp3"),
  ]);
  const all = await page.evaluate(async () => {
    const store = (window as unknown as {
      __pwaAudioStore: {
        listPwaTracks: () => Promise<Array<{ fileName: string }>>;
      };
    }).__pwaAudioStore;
    return (await store.listPwaTracks()).map((record) => record.fileName);
  });

  const lower = all.map((name) => name.toLocaleLowerCase("en-US"));
  expect(new Set(lower).size).toBe(all.length);
  expect(saved.map((name) => name.toLocaleLowerCase("en-US")).sort()).toEqual([
    "song (2).mp3",
    "song.mp3",
  ]);
  expect(lower).toContain("song.mp3");
  expect(lower).toContain("song (2).mp3");
  expect(all).toHaveLength(2);
});