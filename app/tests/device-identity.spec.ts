import { expect, test } from "@playwright/test";

import { isSameOrigin, sanitizeDeviceList } from "../src/lib/devices";

test("same-origin compares effective ports, not the default-port-stripped URL.host", () => {
  expect(isSameOrigin("http://pc.local", "http://pc.local:80")).toBe(true);
  expect(isSameOrigin("https://pc.local", "https://pc.local:443")).toBe(true);
  expect(isSameOrigin("http://pc.local", "https://pc.local")).toBe(false);
  expect(isSameOrigin("http://pc.local:80", "https://pc.local:443")).toBe(false);
  expect(isSameOrigin("http://pc.local:3400", "http://pc.local:3400")).toBe(true);
  expect(isSameOrigin("http://pc.local:3400", "http://pc.local:3401")).toBe(false);
});

test("lossy fallback ids are made unique so one row never covers two devices", () => {
  const list = sanitizeDeviceList([
    { name: "dotted", url: "http://pc.local:3400", token: "a".repeat(64) },
    { name: "dashed", url: "http://pc-local:3400", token: "b".repeat(64) },
  ]);
  expect(list).toHaveLength(2);
  expect(list[0].id).not.toBe(list[1].id);
  expect(list.map((device) => device.token)).toEqual(["a".repeat(64), "b".repeat(64)]);
});

test("tokens stay with their own origin when two devices share an id", async () => {
  const { keepStoredTokens } = await import("../src/lib/device-store");
  const stored = [
    { id: "same", name: "A", url: "http://pc.local:3400", token: "a".repeat(64) },
    { id: "same", name: "B", url: "http://pc-local:3400", token: "b".repeat(64) },
  ];
  const next = [
    { id: "same", name: "A", url: "http://pc.local:3400" },
    { id: "same", name: "B", url: "http://pc-local:3400" },
  ];
  expect(keepStoredTokens(next, stored)).toEqual([
    { id: "same", name: "A", url: "http://pc.local:3400", token: "a".repeat(64) },
    { id: "same", name: "B", url: "http://pc-local:3400", token: "b".repeat(64) },
  ]);
});