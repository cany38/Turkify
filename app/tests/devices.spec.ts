import { expect, test } from "@playwright/test";

import {
  isSameOrigin,
  normalizeDeviceUrl,
  reachabilityFromResponse,
  sanitizeDeviceList,
  sanitizeDeviceName,
} from "../src/lib/devices";

test("a device address is accepted the way a person types it", () => {
  expect(normalizeDeviceUrl("192.168.1.29:3400")).toBe("http://192.168.1.29:3400");
  expect(normalizeDeviceUrl("http://192.168.1.29:3400")).toBe("http://192.168.1.29:3400");
  expect(normalizeDeviceUrl("  192.168.1.29:3400/  ")).toBe("http://192.168.1.29:3400");
  expect(normalizeDeviceUrl("https://pc.tail1234.ts.net")).toBe("https://pc.tail1234.ts.net");
  // A path or query is not part of a device.
  expect(normalizeDeviceUrl("192.168.1.29:3400/settings?x=1")).toBe("http://192.168.1.29:3400");
});

test("anything that is not an http origin is refused", () => {
  expect(normalizeDeviceUrl("javascript:alert(1)")).toBeNull();
  expect(normalizeDeviceUrl("file:///etc/passwd")).toBeNull();
  expect(normalizeDeviceUrl("data:text/html,<script>1</script>")).toBeNull();
  expect(normalizeDeviceUrl("ftp://example.com")).toBeNull();
  // ...but a bare host:port must still work, it only looks like a scheme.
  expect(normalizeDeviceUrl("localhost:3400")).toBe("http://localhost:3400");
  expect(normalizeDeviceUrl("turkify-pc:3400")).toBe("http://turkify-pc:3400");
  expect(normalizeDeviceUrl("")).toBeNull();
  expect(normalizeDeviceUrl("   ")).toBeNull();
  expect(normalizeDeviceUrl(null)).toBeNull();
  expect(normalizeDeviceUrl(42)).toBeNull();
});

test("the same machine never appears twice", () => {
  const list = sanitizeDeviceList([
    { id: "a", name: "Salon PC", url: "192.168.1.29:3400" },
    { id: "b", name: "Ayni makine", url: "http://192.168.1.29:3400/" },
    { id: "c", name: "Laptop", url: "192.168.1.31:3400" },
  ]);
  expect(list).toHaveLength(2);
  expect(list.map((d) => d.name)).toEqual(["Salon PC", "Laptop"]);
});

test("a broken entry is skipped without taking the list down", () => {
  const list = sanitizeDeviceList([
    { name: "no url" },
    "nonsense",
    null,
    { id: "ok", name: "Calisan", url: "10.0.0.5:3400" },
  ]);
  expect(list).toHaveLength(1);
  expect(list[0].url).toBe("http://10.0.0.5:3400");
});

test("a nameless device falls back to its address", () => {
  const list = sanitizeDeviceList([{ url: "10.0.0.5:3400" }]);
  expect(list[0].name).toBe("10.0.0.5:3400");
  expect(sanitizeDeviceName("   ", "yedek")).toBe("yedek");
  expect(sanitizeDeviceName("  Salon   PC  ", "yedek")).toBe("Salon PC");
});

test("the device serving this page is recognised whichever address was dialled", () => {
  expect(isSameOrigin("http://192.168.1.29:3400", "http://192.168.1.29:3400")).toBe(true);
  expect(isSameOrigin("http://192.168.1.29:3400", "http://192.168.1.29:3401")).toBe(false);
  expect(isSameOrigin("http://192.168.1.31:3400", "http://192.168.1.29:3400")).toBe(false);
});

test("a 403 from an unpaired device still means the machine is up", () => {
  // The probe asks "is something listening", not "may I come in".
  expect(reachabilityFromResponse(403)).toBe("online");
  expect(reachabilityFromResponse(200)).toBe("online");
  expect(reachabilityFromResponse(500)).toBe("online");
  expect(reachabilityFromResponse(null)).toBe("offline");
});

test("the machine you are sitting at is recognised through any of its addresses", async () => {
  // Server-side only: it reads the real network interfaces.
  const { isThisMachine } = await import("../src/lib/device-store");

  expect(isThisMachine("http://localhost:3400", 3400)).toBe(true);
  expect(isThisMachine("http://127.0.0.1:3400", 3400)).toBe(true);
  expect(isThisMachine("http://[::1]:3400", 3400)).toBe(true);

  // A different port is a different server, even on this machine.
  expect(isThisMachine("http://localhost:3401", 3400)).toBe(false);
  // Someone else's machine.
  expect(isThisMachine("http://203.0.113.9:3400", 3400)).toBe(false);
  // Junk must not throw.
  expect(isThisMachine("not a url", 3400)).toBe(false);
});

test("pasting the launcher's pairing line adds the device and its key", async () => {
  const { parsePairingUrl } = await import("../src/lib/devices");
  const pasted =
    "http://192.168.1.29:3400/api/server/pair?token=cac2f1e26be52664987a402bf43f89ee26c2f95c3e0c3b98474ee3a7523d054a";
  expect(parsePairingUrl(pasted)).toEqual({
    url: "http://192.168.1.29:3400",
    token: "cac2f1e26be52664987a402bf43f89ee26c2f95c3e0c3b98474ee3a7523d054a",
  });

  // A plain address is still a valid device, just without transfer rights.
  expect(parsePairingUrl("192.168.1.29:3400")).toEqual({ url: "http://192.168.1.29:3400" });
  // Junk in the token position is ignored rather than stored.
  expect(parsePairingUrl("http://192.168.1.29:3400/api/server/pair?token=short")).toEqual({
    url: "http://192.168.1.29:3400",
  });
  expect(parsePairingUrl("javascript:alert(1)")).toBeNull();
});

test("a stored device keeps its key through sanitising", async () => {
  const { sanitizeDeviceList } = await import("../src/lib/devices");
  const list = sanitizeDeviceList([
    { id: "a", name: "PC", url: "192.168.1.29:3400", token: "a".repeat(64) },
    { id: "b", name: "Baska", url: "192.168.1.31:3400", token: "nope" },
  ]);
  expect(list[0].token).toBe("a".repeat(64));
  expect(list[1].token).toBeUndefined();
});

test("saving the list after adding or removing a device keeps the other devices' keys", async () => {
  const { keepStoredTokens } = await import("../src/lib/device-store");
  const stored = [
    { id: "a", name: "PC", url: "http://192.168.1.29:3400", token: "a".repeat(64) },
    { id: "b", name: "Phone", url: "http://192.168.1.40:3401", token: "b".repeat(64) },
  ];
  // What the page sends: it never holds a token, so none rides along.
  const next = [
    { id: "a", name: "PC", url: "http://192.168.1.29:3400" },
    { id: "c", name: "New", url: "http://192.168.1.50:3401", token: "c".repeat(64) },
  ];
  expect(keepStoredTokens(next, stored)).toEqual([
    { id: "a", name: "PC", url: "http://192.168.1.29:3400", token: "a".repeat(64) },
    { id: "c", name: "New", url: "http://192.168.1.50:3401", token: "c".repeat(64) },
  ]);
  // A freshly pasted pairing URL for a known device renews its key.
  const renewed = keepStoredTokens(
    [{ id: "a", name: "PC", url: "http://192.168.1.29:3400", token: "d".repeat(64) }],
    stored,
  );
  expect(renewed[0].token).toBe("d".repeat(64));
});
