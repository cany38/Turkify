import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { createRuntimeFetch } from "../src/mobile/bootstrap";
import {
  isNewerBuild,
  parseUpdateStatus,
  readIosUpdateHost,
  UPDATE_START_DELAY_MS,
  updateCheckDelayMs,
} from "../src/lib/update";
import { emitUpdate, getUpdateSnapshot } from "../src/lib/update-state";
import { checkForUpdates, openUpdateRelease } from "../src/lib/update-store";

const appDir = path.resolve(__dirname, "..");

const AVAILABLE = {
  current: "1.5.7",
  currentVersionCode: 158,
  available: true,
  version: "1.5.8",
  versionCode: 159,
  notes: "Daha kararlı indirme.",
  notesI18n: null,
  date: "2026-12-07T00:00:00Z",
  url: "https://github.com/cany38/Turkify/releases/latest",
  supported: false,
};

test("build comparison is strict and monotonic", () => {
  expect(isNewerBuild(159, 158)).toBe(true);
  expect(isNewerBuild(158, 158)).toBe(false);
  expect(isNewerBuild(157, 158)).toBe(false);
  expect(isNewerBuild(0, 158)).toBe(false);
  expect(isNewerBuild("159", 158)).toBe(false);
  expect(isNewerBuild(159.5, 158)).toBe(false);
  expect(isNewerBuild(null, 158)).toBe(false);
});

test("the iOS status contract is parsed strictly", () => {
  expect(parseUpdateStatus(AVAILABLE)).toEqual(AVAILABLE);

  const current = parseUpdateStatus({
    current: "1.5.7",
    available: false,
    supported: false,
  });
  expect(current?.available).toBe(false);
  expect(current?.version).toBeNull();
  expect(current?.currentVersionCode).toBeNull();

  expect(parseUpdateStatus(null)).toBeNull();
  expect(parseUpdateStatus({})).toBeNull();
  expect(parseUpdateStatus({ ...AVAILABLE, current: "" })).toBeNull();
  expect(parseUpdateStatus({ ...AVAILABLE, version: null })).toBeNull();
  expect(parseUpdateStatus({ ...AVAILABLE, supported: "yes" })).toBeNull();
  expect(parseUpdateStatus({ ...AVAILABLE, versionCode: 0 })).toBeNull();
  expect(
    parseUpdateStatus({ ...AVAILABLE, url: "https://example.com/Turkify.ipa" }),
  ).toBeNull();
});

test("only the native iOS shell is an update host", () => {
  expect(
    readIosUpdateHost({ Capacitor: { getPlatform: () => "ios" } }),
  ).toBe(true);
  expect(
    readIosUpdateHost({ Capacitor: { getPlatform: () => "web" } }),
  ).toBe(false);
  expect(
    readIosUpdateHost({ Capacitor: { getPlatform: () => "android" } }),
  ).toBe(false);
  expect(readIosUpdateHost({})).toBe(false);
  expect(readIosUpdateHost(null)).toBe(false);
  expect(
    readIosUpdateHost({
      Capacitor: {
        getPlatform: () => {
          throw new Error("unavailable");
        },
      },
    }),
  ).toBe(false);
});

test("the startup check keeps the shipped 15 second delay", () => {
  expect(UPDATE_START_DELAY_MS).toBe(15_000);
  expect(updateCheckDelayMs("?update-check-now=1", false)).toBe(15_000);
  expect(updateCheckDelayMs("?update-check-now=1", true)).toBe(0);
});

test("the update status request travels over the native iOS bridge", async () => {
  const nativeCalls: string[] = [];
  const runtimeFetch = createRuntimeFetch(
    "ios",
    async () => {
      throw new Error("the update check must not leave the native bridge");
    },
    {
      async request(request) {
        nativeCalls.push(`${request.method} ${request.url}`);
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(AVAILABLE),
        };
      },
    },
  );

  const response = await runtimeFetch("/api/update/status");
  expect(response.status).toBe(200);
  expect(nativeCalls).toEqual(["GET /api/update/status"]);
});

test("update state stores a real available answer and opens the release route", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string }> = [];
  emitUpdate({
    host: true,
    routePresent: null,
    status: null,
    checking: false,
    checked: false,
    error: null,
    opening: false,
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    if (url === "/api/update/status") {
      return new Response(JSON.stringify(AVAILABLE), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/update/open" && method === "POST") {
      return new Response(JSON.stringify({ ok: true, opened: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
  }) as typeof fetch;

  try {
    await checkForUpdates();
    let snapshot = getUpdateSnapshot();
    expect(snapshot.checked).toBe(true);
    expect(snapshot.routePresent).toBe(true);
    expect(snapshot.error).toBeNull();
    expect(snapshot.status?.available).toBe(true);
    expect(snapshot.status?.versionCode).toBe(159);

    await openUpdateRelease();
    snapshot = getUpdateSnapshot();
    expect(snapshot.opening).toBe(false);
    expect(snapshot.error).toBeNull();
    expect(calls).toEqual([
      { url: "/api/update/status", method: "GET" },
      { url: "/api/update/open", method: "POST" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a missing route hides the updater and a failed open keeps the reason", async () => {
  const originalFetch = globalThis.fetch;
  emitUpdate({
    host: true,
    routePresent: null,
    status: { ...AVAILABLE },
    checking: false,
    checked: false,
    error: null,
    opening: false,
  });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === "/api/update/status") {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }
    return new Response(JSON.stringify({ error: "Sürüm sayfası açılamadı." }), {
      status: 502,
    });
  }) as typeof fetch;

  try {
    await checkForUpdates();
    expect(getUpdateSnapshot().routePresent).toBe(false);
    expect(getUpdateSnapshot().status).toBeNull();

    emitUpdate({ status: { ...AVAILABLE } });
    await openUpdateRelease();
    expect(getUpdateSnapshot().opening).toBe(false);
    expect(getUpdateSnapshot().error).toBe("Sürüm sayfası açılamadı.");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the native updater is wired to the ios.json contract and current 1.5.7/158", () => {
  const pbx = fs.readFileSync(
    path.join(appDir, "ios/App/App.xcodeproj/project.pbxproj"),
    "utf8",
  );
  expect(pbx).toContain("MARKETING_VERSION = 1.5.7;");
  expect(pbx).toContain("CURRENT_PROJECT_VERSION = 158;");
  expect(pbx).toContain("TurkifyUpdater.swift in Sources");

  const manifest = JSON.parse(
    fs.readFileSync(path.join(appDir, "ios.json"), "utf8"),
  ) as { versionCode: number; versionName: string; url: string };
  expect(manifest.versionCode).toBe(158);
  expect(manifest.versionName).toBe("1.5.7");
  expect(manifest.url.startsWith("https://github.com/cany38/Turkify/releases/")).toBe(true);

  const plugin = fs.readFileSync(
    path.join(appDir, "ios/App/App/Turkify/TurkifyPlugin.swift"),
    "utf8",
  );
  expect(plugin).toContain('case ("/api/update/status", "GET")');
  expect(plugin).toContain('case ("/api/update/open", "POST")');

  const updater = fs.readFileSync(
    path.join(appDir, "ios/App/App/Turkify/TurkifyUpdater.swift"),
    "utf8",
  );
  expect(updater).toContain(
    "https://github.com/cany38/Turkify/releases/latest/download/ios.json",
  );
  expect(updater).toContain('"supported": false');
  expect(updater).toContain("CFBundleVersion");
  expect(updater).toContain("isNewer(build:");
});