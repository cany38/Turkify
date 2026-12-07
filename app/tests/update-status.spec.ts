import { expect, test } from "@playwright/test";

import { parseInstallStream, parseUpdateStatus, UPDATE_START_DELAY_MS, updateCheckDelayMs } from "../src/lib/update";

test("the automatic check waits two seconds instead of stalling the start", () => {
  // 15_000 made a cold start look hung; the check must fire while the home
  // screen is still painting, not seconds after the user has moved on.
  expect(UPDATE_START_DELAY_MS).toBe(2_000);
  expect(updateCheckDelayMs("", false)).toBe(2_000);
  expect(updateCheckDelayMs("?update-check-now=1", false)).toBe(2_000);
  expect(updateCheckDelayMs("?other=1", true)).toBe(2_000);
});

test("update status accepts the native reply and hides install data when current", () => {
  expect(parseUpdateStatus({
    current: "1.1.103",
    currentVersionCode: 148,
    available: true,
    supported: true,
    version: "1.1.104",
    versionCode: 149,
    notes: "Back navigation",
    url: "https://example.invalid/Turkify-Android.apk",
    sha256: "a".repeat(64),
    size: 1234,
  })).toEqual({
    current: "1.1.103",
    available: true,
    supported: true,
    version: "1.1.104",
    notes: "Back navigation",
    notesI18n: null,
    date: null,
  });

  expect(parseUpdateStatus({
    current: "1.1.103",
    currentVersionCode: 148,
    available: false,
    supported: true,
  })).toEqual({
    current: "1.1.103",
    available: false,
    supported: true,
    version: null,
    notes: null,
    notesI18n: null,
    date: null,
  });
});

test("localized release notes survive status parsing", () => {
  const status = parseUpdateStatus({
    current: "1.1.103",
    available: true,
    supported: true,
    version: "1.1.104",
    notes: "Fallback",
    notes_i18n: { tr: "Türkçe", en: "English", az: "Azərbaycan" },
  });
  expect(status?.notesI18n).toEqual({ tr: "Türkçe", en: "English", az: "Azərbaycan" });
  expect(status?.notes).toBe("Fallback");
});

test("malformed update replies fail closed instead of enabling install", () => {
  expect(parseUpdateStatus(null)).toBeNull();
  expect(parseUpdateStatus({ current: "1.1.103", available: true, supported: true })).toBeNull();
  expect(parseUpdateStatus({
    current: "1.1.103",
    available: false,
    supported: true,
    version: "1.1.104",
  })).not.toBeNull();
  expect(parseUpdateStatus({ current: "", available: false, supported: true })).toBeNull();
  expect(parseUpdateStatus({ current: "1.1.103", available: false, supported: "yes" })).toBeNull();
});

test("install progress is a real event stream, and a bad line is dropped", () => {
  const body = [
    JSON.stringify({ phase: "download", downloaded: 512, total: 1024 }),
    "not json",
    JSON.stringify({ phase: "done" }),
  ].join("\n");
  expect(parseInstallStream(body)).toEqual([
    { phase: "download", percent: 50, downloaded: 512, total: 1024, error: null },
    { phase: "done", percent: 100, downloaded: null, total: null, error: null },
  ]);
});
