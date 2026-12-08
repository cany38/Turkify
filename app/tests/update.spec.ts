import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

import {
  parseInstallEvent,
  parseInstallStream,
  parseUpdateStatus,
  readDesktopMarker,
  UPDATE_START_DELAY_MS,
  updateCheckDelayMs,
  updateErrorDetail,
} from "../src/lib/update";
import { MESSAGES } from "../src/lib/i18n";

/** App klasorunden yukari yuruyup kardes platformlari barindiran koku bulur. */
function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 8; i++) {
    if (
      fs.existsSync(path.join(dir, "turkify android")) ||
      fs.existsSync(path.join(dir, "Turkify windows"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`workspace root not found above ${start}`);
}

const REPO_ROOT = findRepoRoot(__dirname);
const DESKTOP_APPS = [
  path.join("Turkify windows", "app"),
  path.join("Turkify windows", "Turkify Windows Beta", "app"),
  path.join("turkify linux", "app"),
  path.join("turkify mac", "app"),
];
const AVAILABLE_DESKTOP_APPS = DESKTOP_APPS.filter((app) =>
  fs.existsSync(path.join(REPO_ROOT, app, "package.json")),
);

function readFlavor(relativeApp: string): string {
  return fs.readFileSync(
    path.join(REPO_ROOT, relativeApp, "src", "lib", "build-flavor.ts"),
    "utf8",
  );
}

test("status payload is read strictly, including the release notes", () => {
  expect(
    parseUpdateStatus({
      current: "1.0.0",
      available: true,
      version: "1.1.0",
      notes: "Sesi daha net yapan yeni motor.",
      notes_i18n: {
        tr: "Sesi daha net yapan yeni motor.",
        en: "A clearer sound engine.",
        az: "",
      },
      date: "2026-12-01T00:00:00Z",
      supported: true,
    }),
  ).toEqual({
    current: "1.0.0",
    available: true,
    version: "1.1.0",
    notes: "Sesi daha net yapan yeni motor.",
    notesI18n: { tr: "Sesi daha net yapan yeni motor.", en: "A clearer sound engine." },
    date: "2026-12-01T00:00:00Z",
    supported: true,
  });

  const same = parseUpdateStatus({
    current: "1.1.0",
    available: false,
    version: null,
    notes: null,
    date: null,
    supported: true,
  });
  expect(same?.available).toBe(false);
  expect(same?.version).toBeNull();
});

test("a malformed status never becomes a half-filled card", () => {
  expect(parseUpdateStatus(null)).toBeNull();
  expect(parseUpdateStatus([])).toBeNull();
  expect(parseUpdateStatus({})).toBeNull();
  expect(
    parseUpdateStatus({ current: "", available: false, version: null, notes: null, date: null, supported: true }),
  ).toBeNull();
  // Available without a version cannot name what would be installed.
  expect(
    parseUpdateStatus({ current: "1.0.0", available: true, version: null, notes: null, date: null, supported: true }),
  ).toBeNull();
  expect(
    parseUpdateStatus({ current: "1.0.0", available: false, version: null, notes: null, date: null, supported: "yes" }),
  ).toBeNull();
});

test("install progress is read from newline-delimited events", () => {
  const events = parseInstallStream(
    [
      '{"phase":"download","downloaded":25,"total":100}',
      '{"phase":"install"}',
      '{"phase":"done"}',
      "",
    ].join("\n"),
  );
  expect(events.map((event) => event.phase)).toEqual(["download", "install", "done"]);
  expect(events[0].percent).toBe(25);
  expect(events[1].percent).toBeNull();
  expect(events[2].percent).toBe(100);
});

test("an explicit percent wins and an error needs its real message", () => {
  expect(parseInstallEvent({ phase: "download", percent: 42, downloaded: 1, total: 2 })?.percent).toBe(42);
  expect(parseInstallEvent({ phase: "download", downloaded: 0, total: 0 })?.percent).toBeNull();
  expect(parseInstallEvent({ phase: "error", error: "Signature verification failed" })?.error).toBe(
    "Signature verification failed",
  );
  // A silent error event would show an empty alert, so it is refused.
  expect(parseInstallEvent({ phase: "error" })).toBeNull();
  expect(parseInstallEvent({ phase: "later" })).toBeNull();
});

test("the automatic check waits about 2 seconds and the test hook is test-build only", () => {
  expect(UPDATE_START_DELAY_MS).toBe(2_000);
  expect(updateCheckDelayMs("", false)).toBe(2_000);
  expect(updateCheckDelayMs("?update-check-now=1", false)).toBe(2_000);
  expect(updateCheckDelayMs("?update-check-now=1", true)).toBe(0);
  expect(updateCheckDelayMs("?other=1", true)).toBe(2_000);
});

test("the server's own error text is kept instead of a generic fallback", () => {
  expect(updateErrorDetail('{"error":"feed unavailable"}', 500)).toBe("feed unavailable");
  expect(updateErrorDetail("plain failure", 502)).toBe("plain failure");
  expect(updateErrorDetail("<html>bad gateway</html>", 502)).toBe("HTTP 502");
  expect(updateErrorDetail("", 404)).toBe("HTTP 404");
});

test("only the desktop shell is an update host", () => {
  expect(readDesktopMarker({ __TURKIFY_APP__: { shell: "tauri", version: "1.1.0", mode: "prod" } })).toEqual({
    shell: "tauri",
    version: "1.1.0",
    mode: "prod",
  });
  expect(readDesktopMarker({})).toBeNull();
  expect(readDesktopMarker({ __TURKIFY_APP__: { shell: "browser" } })).toBeNull();
  expect(readDesktopMarker(null)).toBeNull();
});

test("all available desktop packages ship version 1.6.1", () => {
  expect(AVAILABLE_DESKTOP_APPS.length).toBeGreaterThanOrEqual(3);
  for (const app of AVAILABLE_DESKTOP_APPS) {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, app, "package.json"), "utf8")) as {
      version?: string;
    };
    expect(pkg.version, `${app} must be 1.6.1`).toBe("1.6.1");
  }
});

test("the updater is on everywhere except the side-by-side Beta", () => {
  expect(readFlavor(DESKTOP_APPS[0])).toContain("UPDATER_ENABLED = true");
  expect(readFlavor(DESKTOP_APPS[2])).toContain("UPDATER_ENABLED = true");
  expect(readFlavor(DESKTOP_APPS[3])).toContain("UPDATER_ENABLED = true");
  if (fs.existsSync(path.join(REPO_ROOT, DESKTOP_APPS[1], "src", "lib", "build-flavor.ts"))) {
    expect(readFlavor(DESKTOP_APPS[1])).toContain("UPDATER_ENABLED = false");
  }
});

test("the update copy exists in Turkish, English and Azerbaijani", () => {
  expect(MESSAGES.tr.updates.title).toBe("Güncellemeler");
  expect(MESSAGES.en.updates.title).toBe("Updates");
  expect(MESSAGES.az.updates.title).toBe("Yeniləmələr");
  for (const locale of ["tr", "en", "az"] as const) {
    expect(MESSAGES[locale].updates.check.length).toBeGreaterThan(0);
    expect(MESSAGES[locale].updates.install.length).toBeGreaterThan(0);
    expect(MESSAGES[locale].updates.noticeDismiss.length).toBeGreaterThan(0);
  }
  expect(MESSAGES.tr.updates.availableTitle({ version: "1.1.0" })).toContain("1.1.0");
});
