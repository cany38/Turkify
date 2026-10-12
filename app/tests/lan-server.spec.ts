import { expect, test } from "@playwright/test";

import { lanServerBlocker, parseLanServerStatus } from "../src/lib/lan-server";

test("a full status reply becomes the sharing state", () => {
  const status = parseLanServerStatus({
    enabled: true,
    port: 3401,
    address: "192.168.1.29",
    url: "http://192.168.1.29:3401",
    pairingUrl: "http://192.168.1.29:3401/?token=abc",
    uptimeSeconds: 12.7,
  });

  expect(status?.enabled).toBe(true);
  expect(status?.port).toBe(3401);
  expect(status?.pairingUrl).toBe("http://192.168.1.29:3401/?token=abc");
  expect(status?.uptimeSeconds).toBe(12);
});

test("a platform without the route reports no status at all", () => {
  // This desktop build is one of those platforms: it has no /api/lan-server,
  // answers 404, and the settings section must hide rather than render a
  // switch. None of these shapes may pass as a switched-off server.
  expect(parseLanServerStatus(null)).toBeNull();
  expect(parseLanServerStatus({ error: "Bu özellik yok." })).toBeNull();
  expect(parseLanServerStatus({ enabled: true })).toBeNull();
  expect(parseLanServerStatus({ enabled: true, port: 0 })).toBeNull();
  expect(parseLanServerStatus({ enabled: true, port: 70000 })).toBeNull();
});

test("a device with no private address cannot be a source", () => {
  const offline = parseLanServerStatus({
    enabled: false,
    port: 3401,
    address: null,
    url: null,
    pairingUrl: null,
    uptimeSeconds: 0,
  });

  expect(lanServerBlocker(offline)).toBe("offline");
  expect(
    lanServerBlocker(
      parseLanServerStatus({
        enabled: false,
        port: 3401,
        address: "192.168.1.29",
        url: null,
        pairingUrl: null,
        uptimeSeconds: 0,
      }),
    ),
  ).toBeNull();
  // Nothing read yet is not the same as "offline"; the UI shows neither.
  expect(lanServerBlocker(null)).toBeNull();
});
