import assert from "node:assert/strict";
import test from "node:test";

import { lanServerBlocker, parseLanServerStatus } from "../src/lib/lan-server.ts";

test("a full status reply becomes the sharing state", () => {
  const status = parseLanServerStatus({
    enabled: true,
    port: 3401,
    address: "192.168.1.29",
    url: "http://192.168.1.29:3401",
    pairingUrl: "http://192.168.1.29:3401/?token=abc",
    uptimeSeconds: 12.7,
  });

  assert.equal(status?.enabled, true);
  assert.equal(status?.port, 3401);
  assert.equal(status?.pairingUrl, "http://192.168.1.29:3401/?token=abc");
  assert.equal(status?.uptimeSeconds, 12);
});

test("a platform without the route reports no status at all", () => {
  // A desktop build answers 404 and the section hides itself; these are the
  // shapes that must never be mistaken for a switched-off server.
  assert.equal(parseLanServerStatus(null), null);
  assert.equal(parseLanServerStatus({ error: "Bu özellik yok." }), null);
  assert.equal(parseLanServerStatus({ enabled: true }), null);
  assert.equal(parseLanServerStatus({ enabled: true, port: 0 }), null);
  assert.equal(parseLanServerStatus({ enabled: true, port: 70000 }), null);
});

test("a phone with no private address cannot be a source", () => {
  const offline = parseLanServerStatus({
    enabled: false,
    port: 3401,
    address: null,
    url: null,
    pairingUrl: null,
    uptimeSeconds: 0,
  });

  assert.equal(lanServerBlocker(offline), "offline");
  assert.equal(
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
    null,
  );
  // Nothing read yet is not the same as "offline"; the UI shows neither.
  assert.equal(lanServerBlocker(null), null);
});
