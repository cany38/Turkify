import { expect, test } from "@playwright/test";

import fs from "node:fs";
import path from "node:path";

import { formatAzOrdinal, MESSAGES, parseLocale } from "../src/lib/i18n";

test("locale parsing accepts only supported languages", () => {
  expect(parseLocale("tr")).toBe("tr");
  expect(parseLocale("en")).toBe("en");
  expect(parseLocale("az")).toBe("az");
  expect(parseLocale("de")).toBeNull();
  expect(parseLocale("")).toBeNull();
  expect(parseLocale(null)).toBeNull();
});

test("English count messages use singular and plural forms", () => {
  const en = MESSAGES.en;

  expect(en.externalSearch.youtubeQuota({ hours: 1 })).toBe(
    "YouTube daily search quota exceeded. Try again in 1 hour.",
  );
  expect(en.externalSearch.youtubeQuota({ hours: 2 })).toContain("2 hours");
  expect(en.wrapped.ageContext({ age: 30, delta: 1 })).toBe(
    "You reached 1 year further back than last year.",
  );
  expect(en.wrapped.ageContext({ age: 30, delta: -1 })).toBe(
    "You opened 1 year newer than last year.",
  );
  expect(en.settings.manualUploadNote({ count: 1 })).toBe(
    "1 manually uploaded song will remain unchanged.",
  );
  expect(en.settings.devicesTransferProgress({ copied: 1, total: 1 })).toBe("1/1 track copied");
  expect(en.settings.devicesTransferDone({ copied: 1 })).toBe(
    "1 track is now on this device.",
  );
  expect(en.settings.devicesTransferFailed({ count: 1 })).toBe(
    "1 track could not be copied.",
  );
  expect(en.playlistPanel.addedBulk({ name: "Mix", count: 1 })).toBe(
    '1 song added to "Mix".',
  );
  expect(en.download.bulkDone({ count: 1 })).toBe("1 track downloaded.");
  expect(en.download.bulkDoneWithErrors({ count: 1, failed: 1 })).toBe(
    "1 track downloaded, 1 track failed.",
  );
  expect(en.download.bulkStopped({ completed: 1, total: 1 })).toBe(
    "Download paused: 1 / 1 track downloaded.",
  );
  expect(en.download.bulkCancelled({ completed: 1 })).toBe(
    "Cancelled: 1 track downloaded, the partial file was deleted.",
  );

  const optionalSettings = en.settings as unknown as {
    transferExportSummary?: (p: { tracks: number; covers: number; size: string }) => string;
    transferExportSkipped?: (p: { count: number }) => string;
  };
  if (optionalSettings.transferExportSummary) {
    expect(optionalSettings.transferExportSummary({ tracks: 1, covers: 1, size: "1 MB" })).toBe(
      "1 song, 1 cover · about 1 MB",
    );
  }
  if (optionalSettings.transferExportSkipped) {
    expect(optionalSettings.transferExportSkipped({ count: 1 })).toBe(
      "1 song is larger than 200 MB and will be left out.",
    );
  }

  const optionalDownload = en.download as unknown as {
    rateWarning?: (p: { count: number }) => string;
  };
  if (optionalDownload.rateWarning) {
    expect(optionalDownload.rateWarning({ count: 1 })).toContain("1 track was downloaded");
  }
});

test("Azerbaijani ordinal suffixes follow the final sound", () => {
  const expected: Record<number, string> = {
    1: "1-ci",
    2: "2-ci",
    3: "3-cü",
    4: "4-cü",
    5: "5-ci",
    6: "6-cı",
    7: "7-ci",
    8: "8-ci",
    9: "9-cu",
    10: "10-cu",
    11: "11-ci",
    12: "12-ci",
    20: "20-ci",
    100: "100-cü",
  };
  for (const [value, text] of Object.entries(expected)) {
    const index = Number(value);
    expect(formatAzOrdinal(index)).toBe(text);
    expect(MESSAGES.az.wrapped.slideAria({ index })).toBe(`${text} kart`);
  }
});

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), "utf8");
}

test("update settings scroll uses the reduced-motion preference", () => {
  const source = readSource("src/components/update-settings.tsx");
  if (!source.includes("scrollIntoView")) return;
  expect(source).toContain('window.matchMedia("(prefers-reduced-motion: reduce)").matches');
  expect(source).toMatch(/behavior:\s*reduceMotion\s*\?\s*"auto"\s*:\s*"smooth"/);
});

test("queue scrollbar resets Chromium to the custom WebKit style", () => {
  const css = readSource("src/app/globals.css");
  if (!css.includes(".queue-scroll")) return;
  expect(css).toMatch(/\.queue-scroll\s*\{[^}]*scrollbar-width:\s*auto/);
  expect(css).toMatch(/\.queue-scroll\s*\{[^}]*scrollbar-color:\s*auto/);
  expect(css).toContain("@supports not selector(::-webkit-scrollbar)");
});