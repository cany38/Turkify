import { expect, test } from "@playwright/test";

import { parseUpdateStatus } from "../src/lib/update";

test("iOS status keeps localized release notes when the manifest has them", () => {
  const status = parseUpdateStatus({
    current: "1.5.3",
    currentVersionCode: 155,
    available: true,
    supported: false,
    version: "1.5.7",
    versionCode: 158,
    notes: "Fallback",
    notes_i18n: { tr: "Türkçe not", en: "English notes", az: "Azərbaycan qeydi" },
    date: null,
    url: "https://github.com/cany38/Turkify/releases/latest",
  });
  expect(status?.notesI18n).toEqual({
    tr: "Türkçe not",
    en: "English notes",
    az: "Azərbaycan qeydi",
  });
  expect(status?.notes).toBe("Fallback");
});

test("iOS status without localized notes keeps the plain notes fallback", () => {
  const status = parseUpdateStatus({
    current: "1.5.3",
    currentVersionCode: 155,
    available: false,
    supported: false,
    notes: "Fallback",
  });
  expect(status?.notesI18n).toBeNull();
  expect(status?.notes).toBe("Fallback");
});