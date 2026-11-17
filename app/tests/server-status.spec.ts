import { expect, test } from "@playwright/test";
import {
  SERVER_PORT,
  buildServerStatus,
  isLoopbackHost,
  serverUrl,
} from "../src/lib/server-status";

test("sunucu adresi Launcher portunu gosterir", () => {
  expect(serverUrl()).toBe("http://localhost:3405");
  expect(SERVER_PORT).toBe(3405);
});

test("durum suresi asagi yuvarlanir, negatif olmaz", () => {
  const status = buildServerStatus({
    startedAt: 1_000,
    now: 61_500,
    version: "0.1.0",
    accessMode: "local",
  });
  expect(status.running).toBe(true);
  expect(status.uptimeSeconds).toBe(60);
  expect(status.url).toBe("http://localhost:3405");
  expect(status.version).toBe("0.1.0");

  const negative = buildServerStatus({ startedAt: 5_000, now: 1_000, version: "x", accessMode: "local" });
  expect(negative.uptimeSeconds).toBe(0);
});

test("durdurma yalnizca bu makineden kabul edilir", () => {
  expect(isLoopbackHost("localhost:3405")).toBe(true);
  expect(isLoopbackHost("127.0.0.1:3405")).toBe(true);
  expect(isLoopbackHost("127.0.0.2:3405")).toBe(true);
  expect(isLoopbackHost("[::1]:3405")).toBe(true);
  expect(isLoopbackHost("uygulama.localhost:3405")).toBe(true);
  expect(isLoopbackHost("192.168.1.5:3405")).toBe(false);
  expect(isLoopbackHost("baskasite.com")).toBe(false);
  expect(isLoopbackHost(null)).toBe(false);
  expect(isLoopbackHost("")).toBe(false);
});
