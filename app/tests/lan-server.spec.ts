import { expect, test } from "@playwright/test";

import { lanServerBlocker, parseLanServerStatus } from "../src/lib/lan-server";
import {
  isShareableAddress,
  isTrustedPeerAddress,
  lanCookieValue,
  tokensEqual,
} from "../src/lib/share-server";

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

test("only private and tailscale addresses are shareable", () => {
  expect(isShareableAddress("192.168.1.29")).toBe(true);
  expect(isShareableAddress("10.0.0.5")).toBe(true);
  expect(isShareableAddress("172.16.4.2")).toBe(true);
  expect(isShareableAddress("172.31.255.1")).toBe(true);
  expect(isShareableAddress("100.64.0.1")).toBe(true);
  expect(isShareableAddress("100.127.255.255")).toBe(true);

  expect(isShareableAddress("8.8.8.8")).toBe(false);
  expect(isShareableAddress("172.15.0.1")).toBe(false);
  expect(isShareableAddress("172.32.0.1")).toBe(false);
  expect(isShareableAddress("100.128.0.1")).toBe(false);
  expect(isShareableAddress("127.0.0.1")).toBe(false);
  expect(isShareableAddress("169.254.1.2")).toBe(false);
  expect(isShareableAddress("not-an-ip")).toBe(false);
});

test("untrusted peers never reach the token check", () => {
  expect(isTrustedPeerAddress("192.168.1.50")).toBe(true);
  expect(isTrustedPeerAddress("10.1.2.3")).toBe(true);
  expect(isTrustedPeerAddress("100.90.10.5")).toBe(true);
  expect(isTrustedPeerAddress("127.0.0.1")).toBe(true);
  expect(isTrustedPeerAddress("::ffff:192.168.1.50")).toBe(true);

  expect(isTrustedPeerAddress("8.8.8.8")).toBe(false);
  expect(isTrustedPeerAddress("1.2.3.4")).toBe(false);
  expect(isTrustedPeerAddress(null)).toBe(false);
  expect(isTrustedPeerAddress("")).toBe(false);
});

test("the pairing token is read from the cookie jar only", () => {
  expect(lanCookieValue("turkify_lan=abc123; other=1", "turkify_lan")).toBe("abc123");
  expect(lanCookieValue("other=1; turkify_lan=abc123", "turkify_lan")).toBe("abc123");
  expect(lanCookieValue("other=1", "turkify_lan")).toBeNull();
  expect(lanCookieValue(null, "turkify_lan")).toBeNull();
});

test("token comparison does not shortcut on length", () => {
  expect(tokensEqual("abc", "abc")).toBe(true);
  expect(tokensEqual("abc", "abd")).toBe(false);
  expect(tokensEqual("abc", "abcd")).toBe(false);
});
